import { createJsonLineReader } from "../rpc-stream.mjs";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let timer, turn = 0;
const [provider, id] = (process.env.PI_WORKBENCH_MODEL || "fixture/model").split("/");
let model = { provider, id };
const models = [model, { provider:"fixture", id:"second/path", headers:{private:"never-public"}, baseUrl:"never-public" }];
const directory = process.argv[process.argv.indexOf("--session-dir") + 1];
let sessionFile, entries;
function fork(prefix) {
  sessionFile = join(directory, randomUUID() + ".jsonl");
  entries = [...prefix];
  writeFileSync(sessionFile, [{ type: "session" }, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n");
}
function load(file) {
  sessionFile = file;
  entries = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)).slice(1);
}
function record(message) {
  const entry = { type: "message", id: randomUUID(), parentId: entries.at(-1)?.id ?? null, message };
  entries.push(entry);
  appendFileSync(sessionFile, JSON.stringify(entry) + "\n");
  send({ type: "message_end", message });
}
if (process.argv.includes("--session")) load(process.argv[process.argv.indexOf("--session") + 1]);
else fork([]);
createJsonLineReader(process.stdin, command => {
  const response = data => send({ type: "response", id: command.id, command: command.type, success: true, data });
  if (command.type === "get_state") response({ model, isStreaming: false, sessionFile });
  else if (command.type === "get_available_models") response({ models });
  else if (command.type === "set_model") {
    model = models.find(m => m.provider === command.provider && m.id === command.modelId);
    response(model);
  }
  else if (command.type === "get_messages") response({ messages: entries.map(entry => entry.message) });
  else if (command.type === "get_commands") response({ commands: [{name:"tasks"}] });
  else if (command.type === "fork") {
    const index = entries.findIndex(entry => entry.id === command.entryId);
    if (index < 0) return response({ cancelled: true });
    fork(entries.slice(0, index)); response({ cancelled: false });
  } else if (command.type === "switch_session") {
    load(command.sessionPath); response({ cancelled: false });
  }
  else if (command.type === "prompt") {
    turn++; response({ disposition: "started" }); send({ type: "agent_start" });
    const at = Date.now() + turn;
    record({ role: "user", content: command.message, timestamp: at });
    send({ type: "message_start", message: { role: "assistant", content: [], timestamp: at + 1 } });
    const delta = data => send({ type: "message_update", assistantMessageEvent: data });
    delta({ type: "text_start", contentIndex: 0 });
    delta({ type: "text_delta", contentIndex: 0, delta: "已读\u2028中文" });
    timer = setTimeout(() => {
      delta({ type: "text_delta", contentIndex: 0, delta: "，继续。" });
      record({ role: "assistant", content: [{ type: "text", text: "结果\u2029已核对，轮次 " + turn }], timestamp: at + 1 });
      send({ type: "agent_settled" });
    }, 500);
  } else if (command.type === "abort") {
    clearTimeout(timer); response({});
    timer = setTimeout(() => send({ type: "agent_settled" }), 120);
  }
});
process.stdin.on("end", () => { clearTimeout(timer); });
