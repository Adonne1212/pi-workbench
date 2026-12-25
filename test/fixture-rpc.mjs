import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = record => process.stdout.write(JSON.stringify(record) + "\n");
let timer;
lines.on("line", line => {
  const request = JSON.parse(line);
  const reply = data => emit({ id: request.id, type: "response", command: request.type, success: true, data });
  const model = { provider:"fixture", id:"qwen" };
  if (request.type === "get_state") reply({ model });
  else if (request.type === "get_available_models") reply({ models:[model] });
  else if (request.type === "get_messages") reply({ messages: [{
    role: "assistant", timestamp: Date.now() - 2000,
    content: [{ type: "text", text: "我会把可验收的结果和需要你决定的问题放在对话里。" }],
  }] });
  else if (request.type === "prompt") {
    reply({ disposition: "started" });
    emit({ type: "agent_start" });
    emit({ type: "message_end", message: {
      role: "user", timestamp: Date.now(), content: [{ type: "text", text: request.message }],
    } });
    const assistant = { role: "assistant", timestamp: Date.now() + 1, content: [{ type: "text", text: "正在查看任务。" }] };
    emit({ type: "message_update", message: assistant });
    timer = setTimeout(() => {
      assistant.content[0].text = "**任务已查看。**\n\n- 报告和验证证据已整理到任务详情。";
      emit({ type: "message_end", message: assistant });
      emit({ type: "agent_settled" });
    }, 350);
  } else if (request.type === "abort") {
    clearTimeout(timer);
    emit({ type: "agent_settled", aborted: true });
    reply({});
  }
});
lines.on("close", () => clearTimeout(timer));
