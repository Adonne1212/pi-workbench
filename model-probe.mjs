import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonLineReader, modelEvent } from "./rpc-stream.mjs";
import { modelKey } from "./models.mjs";

// A one-shot Pi, never the live conversation. No project directory, tools,
// user extensions, task material or saved transcript. Never return provider output.
export async function probeModel({ cli, agentDir }, key, signal, timeout = 45_000) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-probe-"));
  try {
    const child = spawn(process.execPath, [
      cli, "--offline", "--mode", "rpc", "--no-session", "--no-extensions", "--no-mcp",
      "--no-tools", "--no-context-files", "--no-skills", "--no-prompt-templates",
      "--extension", fileURLToPath(new URL("./probe-context.ts", import.meta.url)),
      "--thinking", "off", "--model", key,
    ], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, windowsHide: true, stdio: ["pipe","pipe","ignore"] });
    return await new Promise(resolve => {
      let sent = false, result;
      function finish(ok, message) {
        if (result) return;
        result = { ok, message };
        child.stdin.end();
        if (child.exitCode === null) child.kill();
      }
      const cancel = () => finish(false, "测试已取消。");
      const timer = setTimeout(() => finish(false, "测试超时。请检查模型服务或网络。"), timeout);
      const fail = () => finish(false, "Pi 未能完成测试，请检查本机配置。");
      const send = type => child.stdin.write(JSON.stringify(type) + "\n");
      const reader = createJsonLineReader(child.stdout, event => {
        if (result) return;
        if (event.type === "response") {
          if (!event.success) return fail();
          if (event.id === "state" && !sent) {
            if (modelKey(event.data?.model) !== key) return finish(false, "模型不匹配，未发送测试。");
            send({ type:"get_commands", id:"context" });
          } else if (event.id === "context" && !sent) {
            if (!event.data?.commands?.some(c => c.name === "workbench-probe-context"))
              return finish(false, "无法确认测试环境，未发送测试。");
            sent = true;
            send({ type: "prompt", id: "test", message: "Reply with PI_OK." });
          }
        } else if (sent && event.type === "message_end" && event.message?.role === "assistant") {
          const outcome = modelEvent(event);
          if (outcome?.status === "failed") return finish(false, outcome.reason + "。");
          const { content, stopReason } = event.message;
          const text = Array.isArray(content) ? content.filter(c => c.type === "text").map(c => c.text).join("") : content;
          if (stopReason === "stop" && text?.trim() === "PI_OK") finish(true, "已收到预期回复。");
          else finish(false, "已连接，但回复未通过校验。");
        }
      }, fail);
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.once("close", () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        reader.close();
        resolve(result ?? { ok: false, message: "测试进程提前退出，请检查 Pi 和模型配置。" });
      });
      signal.addEventListener("abort", cancel, { once:true });
      if (signal.aborted) cancel();
      else send({ type:"get_state", id:"state" });
    });
  } finally {
    rmSync(cwd, { recursive:true, force:true, maxRetries:3 });
  }
}
