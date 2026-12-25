import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJsonLineReader } from "../rpc-stream.mjs";

const args = process.argv.slice(2);
const scenario = args[args.indexOf("--model") + 1];
const eventFile = join(process.cwd(), "fixture-events.jsonl");
const record = event => appendFileSync(eventFile, JSON.stringify(event) + "\n");
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
const assistant = (outcome = "complete") => emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [
  { type: "text", text: JSON.stringify({ outcome, summary: "已核对中文资料\u2028并提交复核", next: "请验收", artifacts: [],
    checks: [{ id: "AC-01", status: "PASS", evidence: "fixture" }], limitations: [] }) },
] } });
function finish() { assistant(); emit({ type: "agent_settled" }); record({ type: "settled" }); }
createJsonLineReader(process.stdin, command => {
  if (command.type === "get_state") {
    const [provider, id] = scenario.split("/");
    emit({ type:"response", id:command.id, success:true, data:{model:{provider, id: id === "mismatch" ? "other" : id}} });
    return;
  }
  if (command.type === "prompt") {
    writeFileSync(join(process.cwd(), "fixture-input.json"), JSON.stringify({ args, message: command.message }));
    emit({ type: "response", id: command.id, success: true, data: { disposition: "started" } });
    record({ type: "started" });
    if (scenario === "fixture/ready") setTimeout(finish, 20);
    else if (scenario === "fixture/length") {
      emit({ type:"message_end", message:{ role:"assistant", stopReason:"length", content:"partial" } });
      emit({ type:"agent_settled" });
    }
    else if (scenario.startsWith("fixture/skill-read")) {
      const path = args[args.indexOf("--skill") + 1], partial = scenario.endsWith("-partial"), truncated = scenario.endsWith("-truncated");
      const readArgs = { path, ...(partial ? { offset: 1, limit: 1 } : {}) };
      emit({ type: "tool_execution_start", toolCallId: "skill-1", toolName: "read", args: readArgs });
      if (scenario.endsWith("-changed")) appendFileSync(path, "Changed after startup.\n");
      const text = readFileSync(path, "utf8"), firstLines = text.split("\n").slice(0, 2).join("\n");
      const result = { content: [{ type: "text", text: partial ? "---\n\n[5 more lines in file. Use offset=2 to continue.]" : truncated ? firstLines : text }],
        ...(truncated ? { details: { truncation: { truncated: true, content: firstLines, outputLines: 2 } } } : {}) };
      emit({ type: "tool_execution_end", toolCallId: "skill-1", isError: scenario.endsWith("-error"), durationMs: 1, result });
      setTimeout(finish, 20);
    }
    else if (scenario === "fixture/steer") { /* Wait until the test sends a note. */ }
    else {
      emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "source.md" } });
      record({ type: "tool-start" });
      if (scenario === "fixture/root-exit") setTimeout(() => process.exit(1), 20);
    }
  } else if (command.type === "abort") {
    emit({ type: "response", id: command.id, success: true });
    record({ type: "abort-ack" });
    if (scenario === "fixture/pause") {
      setTimeout(() => {
        emit({ type: "tool_execution_end", toolCallId: "tool-1", isError: true, durationMs: 250 });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } });
        emit({ type: "agent_settled", aborted: true }); record({ type: "settled" });
      }, 250);
    }
    // fixture/ignore-abort deliberately acknowledges but never settles.
  } else if (command.type === "steer") {
    emit({ type: "response", id: command.id, success: true, data: { disposition: "queued" } });
    record({ type: "steer-queued" });
    // Deliberately never emit the queued user message: queued does not mean delivered.
    setTimeout(finish, 40);
  }
});
process.stdin.once("end", () => process.exit(0));
