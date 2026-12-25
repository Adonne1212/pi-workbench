import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskStore } from "./store.mjs";
import { prepareWorkspace } from "./workspace.mjs";
import { createJsonLineReader, modelFailure } from "./rpc-stream.mjs";
import { modelKey } from "./models.mjs";
import { verifySelectedSkills, skillReadEvidence } from "./skills.mjs";
import { compactionUpdate } from "./compaction.mjs";
import { promptFor, workerReport } from "./prompt.mjs";
import { runHostIdentity } from "./windows-job.mjs";
import { spawnOwnedPi, terminateOwnedPi } from "./worker-process.mjs";

export { promptFor, workerReport } from "./prompt.mjs";

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  return Array.isArray(message?.content)
    ? message.content.filter(item => item?.type === "text").map(item => item.text ?? "").join("\n") : "";
}

export async function executePi(store, task, cwd, {
  startupTimeoutMs = 60_000, pauseTimeoutMs = 30_000, exitTimeoutMs = 12_000, pollMs = 1200,
} = {}) {
  const sessionDir = join(store.directory, "sessions", task.id);
  mkdirSync(sessionDir, { recursive: true });
  const cli = process.env.PI_WORKBENCH_PI_CLI;
  const model = process.env.PI_WORKBENCH_MODEL;
  const agentDir = process.env.PI_WORKBENCH_AGENT_DIR;
  if (!cli || !model || !agentDir) throw new Error("请通过工作台启动器启动，以加载已确认的模型和目录配置。");
  const skills = await verifySelectedSkills(task.selectedSkills ?? [], { agentDir });
  const tools = ["read", "grep", "find", "ls"];
  if (task.mode === "write") tools.push("bash", "edit", "write");
  if (task.sources?.length) tools.push("workbench_source");
  const args = [
    cli, "--mode", "rpc", "--offline", "--no-approve", "--no-extensions", "--no-mcp",
    "--no-skills", "--no-prompt-templates", "--session-dir", sessionDir, "--continue", "--model", model,
    "--tools", tools.join(","),
  ];
  for (const skill of skills) args.push("--skill", skill.path);
  const compaction = join(agentDir, "extensions", "strata-compaction.ts");
  if (existsSync(compaction)) args.push("--extension", compaction);
  const runId = task.run.id;
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  if (task.sources?.length) {
    args.push("--extension", fileURLToPath(new URL("./worker-sources.ts", import.meta.url)));
    Object.assign(env, { PI_WORKBENCH_HOME: store.directory, PI_WORKBENCH_TASK_ID: task.id, PI_WORKBENCH_RUN_ID: runId });
  }
  if (!store.processState(task.id, runId, { launching: true, host: runHostIdentity(), notesDelivered:0, notesQueued:0 }))
    throw new Error("该运行已改变，请重新核对任务状态。");
  const child = spawnOwnedPi(args, { cwd, env, jobId: runId });
  store.processState(task.id, runId, { piPid: child.pid });

  return new Promise((resolveRun, rejectRun) => {
    const commands = new Map();
    const skillReads = new Map(), skillsLoaded = new Map();
    const activeTools = new Set();
    const queuedUpdates = new Map();
    let report, lastAssistant, pendingUpdate, startupFailure, stdoutError, compaction;
    let startupTimer, shutdownTimer, pauseTimer, updateTimer, poll, lines;
    let notesDelivered = 0, notesQueued = 0;
    let updateFailed = false, paused = false, submitted = false, settled = false, completed = false;
    let awaitingModel = true;
    let closed = false, exitCode = null, forcing = false, terminationResult;

    const write = command => {
      if (completed || !child.stdin.writable || child.stdin.destroyed) return false;
      child.stdin.write(JSON.stringify(command) + "\n");
      return true;
    };
    const markUnconfirmed = () => store.processState(task.id, runId, {
      stopUnconfirmed: true, activity: "工具进程未确认停止，执行槽保持锁定。",
    });
    const complete = () => {
      if (completed || (forcing && !terminationResult) || (!closed && !terminationResult)) return;
      completed = true;
      clearInterval(poll);
      for (const timer of [startupTimer, shutdownTimer, pauseTimer, updateTimer]) clearTimeout(timer);
      lines?.close();
      if (!closed) {
        // A failed stop is persisted before detaching streams. No new task may reserve the slot.
        child.unref();
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      }
      if (terminationResult && !terminationResult.confirmed) {
        const rootExited = terminationResult.rootExited || terminationResult.reason === "ROOT_EXITED_TREE_UNCONFIRMED";
        resolveRun({ outcome: "blocked", summary: rootExited
          ? "Pi 根进程已退出，但子孙工具进程停止未确认，执行槽保持锁定。"
          : "请求已中止，但未能确认本次 Pi 工具进程全部停止。",
          next: "核对本次进程状态；执行槽保持锁定，不能自动继续。", stopUnconfirmed: true,
          limitations: ["进程终止未确认：" + terminationResult.reason], notesDelivered, notesQueued });
      } else if (stdoutError || startupFailure) {
        rejectRun(stdoutError ?? new Error(startupFailure));
      } else if (report) {
        resolveRun({ ...report, notesDelivered, notesQueued });
      } else {
        resolveRun({ outcome: "interrupted", summary: "Pi 执行器在返回结果之前退出（退出码 " + exitCode + "）。",
          next: "查看本次执行会话和实际文件后再继续。", notesDelivered, notesQueued });
      }
    };
    const forceStop = reason => {
      if (completed || forcing) return;
      forcing = true;
      store.processState(task.id, runId, { activity: "正在停止本次 Pi 进程及其工具；确认后才释放执行槽。" });
      terminateOwnedPi(child).then(result => {
        terminationResult = result;
        if (!result.confirmed) markUnconfirmed();
        report ??= { outcome: paused ? "interrupted" : "blocked", summary: reason,
          next: "查看保存的执行进度，核对工作目录后再继续。" };
        complete();
      }).catch(error => {
        terminationResult = { confirmed: false, reason: "TERMINATION_FAILED" };
        stdoutError ??= error;
        try { markUnconfirmed(); } finally { complete(); }
      });
    };
    const close = () => {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      shutdownTimer ??= setTimeout(() => forceStop("Pi 已结束回答，但进程未在限定时间内退出。"), exitTimeoutMs);
    };
    const beginPause = () => {
      if (paused) return;
      paused = true;
      store.processState(task.id, runId, { activity: "正在暂停，等待当前工具实际停止。" });
      if (!write({ id: "pause", type: "abort" })) {
        forceStop("无法发送暂停请求，正在停止本次进程。");
        return;
      }
      pauseTimer = setTimeout(() => forceStop("暂停等待超时，已请求停止本次 Pi 进程及其工具。"), pauseTimeoutMs);
    };
    child.stderr.resume();
    child.stdin.on("error", error => {
      if (error.code === "EPIPE" || completed) return;
      stdoutError = error;
      forceStop("执行器的输入通道发生错误。");
    });
    child.once("error", error => { startupFailure = error.message; });

    poll = setInterval(() => {
      if (completed || report || startupFailure || forcing) return;
      try {
        const current = store.read().tasks[task.id];
        if (!current || current.run?.id !== runId || current.run.stopRequested) {
          beginPause();
        } else if (submitted && !pendingUpdate && !updateFailed && current.notes.length > notesQueued) {
          const message = "User updates to this task (" + (notesQueued + 1) + "–" + current.notes.length + "):\n" + current.notes.slice(notesQueued).join("\n");
          pendingUpdate = { count: current.notes.length, message };
          queuedUpdates.set(message, pendingUpdate.count);
          if (!write({ id: "update", type: "steer", message })) {
            updateFailed = true;
            pendingUpdate = undefined;
            return;
          }
          updateTimer = setTimeout(() => {
            updateFailed = true;
            pendingUpdate = undefined;
            store.processState(task.id, runId, { activity: "补充指令未收到确认，请在结果中核对后再继续。" });
          }, 20_000);
        }
      } catch (error) {
        stdoutError = error;
        forceStop("读取任务状态失败。");
      }
    }, pollMs);

    lines = createJsonLineReader(child.stdout, event => {
      if (completed) return;
      const progress = compactionUpdate(compaction, event);
      if (progress) { compaction = progress; store.processState(task.id,runId,{activity:progress.message}); }
      if (event.type === "response") {
        if (event.id === "model" && awaitingModel) {
          awaitingModel = false;
          if (paused || forcing || completed) return;
          if (!event.success || modelKey(event.data?.model) !== model) {
            startupFailure = "执行器的模型与已选模型不一致，未发送任务。请核对模型配置。";
            forceStop(startupFailure);
            return;
          }
          store.processState(task.id, runId, { model });
          if (!write({ id: "prompt", type: "prompt", message: promptFor(task, cwd, { skills }) })) {
            startupFailure = "无法将本次任务发送给 Pi。";
            forceStop(startupFailure);
          }
        } else if (event.id === "prompt") {
          clearTimeout(startupTimer);
          if (process.platform === "win32") store.processState(task.id, runId, { jobAttached: true });
          if (event.success && event.data?.disposition === "started") {
            submitted = true;
            notesDelivered = notesQueued = task.notes.length;
            store.processState(task.id, runId, { notesDelivered, notesQueued });
            store.progress(task.id, runId, { activity: "正在按已确认的步骤执行。" });
          } else {
            startupFailure = "Pi 没有接受本次任务输入。";
            close();
          }
        } else if (event.id === "pause") {
          // Abort acknowledgement is not tool completion. Only settled/exit releases the run.
          if (!event.success) forceStop("Pi 未能接受暂停请求。");
        } else if (event.id === "update" && pendingUpdate) {
          clearTimeout(updateTimer);
          if (event.success && event.data?.disposition === "queued") {
            notesQueued = pendingUpdate.count;
            store.processState(task.id, runId, { notesQueued });
            store.progress(task.id, runId, { invalidate: true });
          } else updateFailed = true;
          pendingUpdate = undefined;
        }
      } else if (event.type === "tool_execution_start") {
        if (settled) throw new Error("Pi 在结束事件之后仍启动工具；本次运行需停止并检查。");
        activeTools.add(event.toolCallId);
        if (event.toolName === "read" && typeof event.args?.path === "string") {
          const file = resolve(cwd, event.args.path);
          const skill = skills.find(item => resolve(item.path) === file);
          if (skill) skillReads.set(event.toolCallId, { skill, args: event.args });
        }
        const command = event.toolName === "bash" && event.args?.command;
        if (command && task.checks.includes(command)) commands.set(event.toolCallId, command);
        const names = { bash: "正在执行命令", read: "正在读取资料", edit: "正在修改文件", write: "正在写入文件",
          grep: "正在检索内容", find: "正在查找文件", ls: "正在查看目录" };
        store.progress(task.id, runId, {
          activity: names[event.toolName] ?? "正在执行任务步骤",
          ...(commands.has(event.toolCallId) && { check: command, callId: event.toolCallId, starting: true }),
          invalidate: task.mode === "write" && (["edit", "write"].includes(event.toolName) ||
            (event.toolName === "bash" && !commands.has(event.toolCallId))),
        });
      } else if (event.type === "tool_execution_end") {
        activeTools.delete(event.toolCallId);
        const read = skillReads.get(event.toolCallId);
        if (read && event.isError === false) {
          skillsLoaded.set(read.skill.id, { ...skillReadEvidence(read.skill, read.args, event.result), at: Date.now() });
          store.processState(task.id, runId, { skillsLoaded: [...skillsLoaded.values()] });
        }
        skillReads.delete(event.toolCallId);
        const check = commands.get(event.toolCallId);
        if (check) {
          const passed = event.isError === false && Number.isFinite(event.durationMs);
          store.progress(task.id, runId, { activity: (passed ? "检查通过：" : "检查未通过：") + check, check, passed, callId: event.toolCallId });
        }
        commands.delete(event.toolCallId);
      } else if (event.type === "message_end") {
        if (event.message?.role === "assistant") lastAssistant = event.message;
        else if (event.message?.role === "user") {
          const count = queuedUpdates.get(messageText(event.message));
          if (Number.isInteger(count)) {
            notesDelivered = Math.max(notesDelivered, count);
            queuedUpdates.delete(messageText(event.message));
            store.processState(task.id, runId, { notesDelivered });
          }
        }
      } else if (event.type === "agent_settled") {
        if (activeTools.size) throw new Error("Pi 已报告结束，但工具结束事件不完整；需停止本次进程并检查。");
        settled = true;
        clearTimeout(pauseTimer);
        if (paused || event.aborted || lastAssistant?.stopReason === "aborted") {
          report = { outcome: "interrupted", summary: "本次执行已暂停，当前工具已返回。",
            next: "核对保存的进度和实际文件后继续。" };
        } else if (lastAssistant?.stopReason !== "stop") {
          report = { outcome:"blocked", summary:(modelFailure(lastAssistant) ?? "Pi 未返回最终回答") + "。",
            next:lastAssistant?.stopReason === "length"
              ? "可补充更精简的要求，或核对模型的上下文和输出上限后继续执行。"
              : "核对模型授权、连接和本次执行记录后再继续。" };
        } else report = workerReport(messageText(lastAssistant));
        if (compaction?.phase === "failed" || compaction?.phase === "cancelled") {
          report.limitations = [...(report.limitations || []), compaction.message];
          if (report.outcome === "blocked") report.next = compaction.message + "。可在核对模型连接后继续本任务。";
        }
        close();
      }
    }, error => {
      if (completed) return;
      stdoutError = error;
      forceStop("Pi 事件流无法解析或处理。");
    });
    child.once("exit", code => {
      exitCode = code;
      if (!settled || activeTools.size) forceStop("Pi 进程提前退出，正在核对并停止本次进程组。");
    });
    child.once("close", code => {
      closed = true;
      exitCode = code;
      complete();
    });
    startupTimer = setTimeout(() => {
      startupFailure = "Pi 未在限定时间内确认接收任务。";
      forceStop(startupFailure);
    }, startupTimeoutMs);
    if (!write({ id: "model", type: "get_state" })) {
      startupFailure = "无法核对执行器模型。";
      forceStop(startupFailure);
    }
  });
}

async function main() {
  const [directory, id, runId] = process.argv.slice(2);
  const store = new TaskStore(directory);
  try {
    if (!store.claim(id, runId, process.pid)) return;
    const task = store.read().tasks[id];
    if (task.run.stopRequested) {
      store.finish(id, runId, { outcome: "interrupted", summary: "任务在启动前已暂停。" });
      return;
    }
    try {
      const cwd = prepareWorkspace(task.workspace, { pinCommit: task.mode === "write" && (task.requireInitialCheck ?? !task.resumeCheckpoint) });
      store.finish(id, runId, await executePi(store, task, cwd));
    } catch (error) {
      store.finish(id, runId, { outcome: "blocked", summary: String(error.message).slice(0, 1000), blockReason: error.code === "WORKSPACE_CHANGED" ? "workspace_changed" : undefined,
        next: "核对具体阻碍和已有进度，再决定是否继续。" });
    }
  } finally {
    store.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
