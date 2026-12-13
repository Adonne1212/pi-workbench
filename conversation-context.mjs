import { userText } from "./rpc-stream.mjs";

// Pi calls this again after each tool. Keep the current turn even before the
// web process has recorded its message id. Never mutate the session branch.
export function selectConversation(messages, scope, binding, tasks, discussionOf) {
  function belongs(message) {
    if (scope !== "global" && scope !== "task") return false;
    if (scope === "task" && (!binding || tasks[binding.id]?.workspace.project !== binding.project)) return false;
    const owner = discussionOf({id:"user:" + message.timestamp, text:userText(message)});
    if (scope === "global") return owner.kind === "global" || owner.kind === "legacy";
    return owner.kind === "task" && owner.taskId === binding.id;
  }
  const latest = messages.findLastIndex(message => message.role === "user");
  let include = false;
  const selected = [];
  messages.forEach((message, index) => {
    if (scope === "terminal") include = true;
    else if (message.role === "user") {
      include = index === latest || belongs(message);
    } else if (message.role !== "assistant" && message.role !== "toolResult") {
      // A compaction or branch summary has no single task owner.
      include = false;
    }
    if (!include) return;
    selected.push(withoutOldRecall(message, index < latest));
  });
  return selected;
}

// Keep the tool-call pair valid without repeatedly sending archived excerpts.
function withoutOldRecall(message, prior) {
  if (!prior || message.role !== "toolResult" || message.toolName !== "workbench_discussion") return message;
  return {...message, content:[{type:"text", text:"历史片段已省略，需要时请重新查询。"}]};
}
