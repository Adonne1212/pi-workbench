import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startWorkbench, workbenchRuntime } from "./runtime.mjs";
import { createJsonLineReader } from "./rpc-stream.mjs";

const expectedCommands = ["tasks", "task", "task-control"];
const scopeLimitations = ["仅核对真实 Pi 的 RPC 与工作台扩展装载；未发送 prompt，未调用模型、录音或真实任务队列。",
  "未验证模型执行质量、语音识别质量或真实项目改动。"];

/** No CLI parameters or user-selected paths. Injectable bindings exist only for offline protocol tests. */
export async function runLocalSmoke({
  platform = process.platform, getRuntime = workbenchRuntime, start = startWorkbench,
  timeoutMs = 10_000, exitTimeoutMs = 2000,
} = {}) {
  const result = { status: "NOT_RUN", commandsSeen: [], checks: [], limitations: [...scopeLimitations] };
  const check = (id, status, detail) => result.checks.push({ id, status, ...(detail ? { detail } : {}) });
  if (platform !== "win32") {
    check("platform", "NOT_RUN", "WINDOWS_REQUIRED");
    return result;
  }
  let runtime;
  try { runtime = getRuntime(); }
  catch {
    check("installed_pi", "NOT_RUN", "PI_RUNTIME_UNAVAILABLE");
    return result;
  }

  const temporaryRoot = mkdtempSync(join(tmpdir(), "pi-workbench-smoke-"));
  const home = join(temporaryRoot, "workbench");
  let child, closed = false, childCode = null, childSignal = null, reader;
  const closeWaiters = new Set();
  function waitClosed(ms) {
    if (closed) return Promise.resolve(true);
    return new Promise(resolveWait => {
      const finish = value => { clearTimeout(timer); closeWaiters.delete(finish); resolveWait(value); };
      const timer = setTimeout(() => finish(closed), ms);
      closeWaiters.add(finish);
    });
  }

  try {
    // The actual user's runtime is used only for installed code/config; its task database is never opened.
    child = start({ ...runtime, home }, { rpc: true, stdio: ["pipe", "pipe", "pipe"] });
    child.once("close", (code, signal) => {
      closed = true; childCode = code; childSignal = signal;
      for (const waiter of [...closeWaiters]) waiter(true);
    });
    child.stderr.resume();
    check("isolated_home", "PASS");
    await new Promise((resolveCheck, rejectCheck) => {
      let stateOK = false, commandsOK = false, finished = false;
      const finish = error => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        child.off("error", childError); child.off("close", earlyClose);
        child.stdin.off("error", inputError);
        if (error) rejectCheck(error); else resolveCheck();
      };
      const childError = () => finish(new Error("PI_START_FAILED"));
      const earlyClose = () => finish(new Error("PI_EXITED_BEFORE_CHECK"));
      const inputError = () => finish(new Error("RPC_INPUT_FAILED"));
      const timer = setTimeout(() => finish(new Error("RPC_CHECK_TIMEOUT")), timeoutMs);
      child.once("error", childError); child.once("close", earlyClose); child.stdin.once("error", inputError);
      reader = createJsonLineReader(child.stdout, event => {
        if (finished || event.type !== "response") return;
        if (event.id === "smoke-state") {
          if (!event.success || !event.data || typeof event.data !== "object") return finish(new Error("GET_STATE_FAILED"));
          stateOK = true; check("rpc_state", "PASS");
        } else if (event.id === "smoke-commands") {
          if (!event.success || !Array.isArray(event.data?.commands)) return finish(new Error("GET_COMMANDS_FAILED"));
          result.commandsSeen = expectedCommands.flatMap(name => {
            const match = event.data.commands.find(command => command?.name === name && command.source === "extension");
            return match ? [{ name, source: "extension" }] : [];
          });
          if (result.commandsSeen.length !== expectedCommands.length) return finish(new Error("WORKBENCH_COMMANDS_MISSING"));
          commandsOK = true; check("extension_commands", "PASS");
        }
        if (stateOK && commandsOK) finish();
      }, () => finish(new Error("RPC_PROTOCOL_FAILED")));
      child.stdin.write(JSON.stringify({ id: "smoke-state", type: "get_state" }) + "\n");
      child.stdin.write(JSON.stringify({ id: "smoke-commands", type: "get_commands" }) + "\n");
    });
    result.status = "PASS";
  } catch (error) {
    result.status = "FAIL";
    const code = /^[A-Z_]+$/.test(String(error?.message)) ? error.message : "SMOKE_CHECK_FAILED";
    check("rpc_check", "FAIL", code);
  } finally {
    reader?.close();
    if (child) {
      // No prompt was sent and the isolated queue is empty. Only this captured foreground child is stopped.
      child.on("error", () => {}); child.stdin.on("error", () => {});
      if (!closed && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      let exited = await waitClosed(exitTimeoutMs);
      let forced = false;
      if (!exited) {
        forced = true;
        try { child.kill("SIGTERM"); } catch { /* A failed kill is reported by the bounded exit wait. */ }
        exited = await waitClosed(1000);
      }
      if (exited && !forced && childCode === 0 && childSignal == null) check("foreground_exit", "PASS");
      else {
        result.status = "FAIL";
        check("foreground_exit", "FAIL", exited ? "UNCLEAN_SHUTDOWN" : "CHILD_EXIT_UNCONFIRMED");
      }
      if (!exited) {
        child.unref(); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      }
    }
    if (!child || closed) {
      try { rmSync(temporaryRoot, { recursive: true, force: true }); check("temporary_cleanup", "PASS"); }
      catch { result.status = "FAIL"; check("temporary_cleanup", "FAIL", "CLEANUP_FAILED"); }
    } else {
      check("temporary_cleanup", "NOT_RUN", "CHILD_EXIT_UNCONFIRMED");
      result.limitations.push("测试子进程尚未确认退出，临时测试目录保留；没有读取或写入真实任务队列。");
    }
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let result;
  if (process.argv.length !== 2) result = { status: "FAIL", commandsSeen: [], checks: [{ id: "arguments", status: "FAIL", detail: "NO_ARGUMENTS_ALLOWED" }], limitations: scopeLimitations };
  else {
    try { result = await runLocalSmoke(); }
    catch { result = { status: "FAIL", commandsSeen: [], checks: [{ id: "smoke", status: "FAIL", detail: "SMOKE_CHECK_FAILED" }], limitations: scopeLimitations }; }
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.status === "PASS" ? 0 : result.status === "NOT_RUN" ? 2 : 1;
}
