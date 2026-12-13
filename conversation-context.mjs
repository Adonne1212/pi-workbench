import { userText } from "./rpc-stream.mjs";

// Pi calls this again after each tool. Keep the current turn even before the
// web process has recorded its message id. Never mutate the session branch.
export function selectConversation(messages, workspace, projectOf) {
  const latest = messages.findLastIndex(message => message.role === "user");
  let include = false;
  return messages.filter((message, index) => {
    if (message.role === "user") {
      include = index === latest || projectOf({
        id: "user:" + message.timestamp, text: userText(message),
      }) === workspace;
    } else if (message.role !== "assistant" && message.role !== "toolResult") {
      // A compaction or branch summary has no single workspace owner.
      include = false;
    }
    return include;
  });
}
