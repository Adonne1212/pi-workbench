import { processAlive } from "./store.mjs";
import { runHostIdentity, windowsJobIsEmpty } from "./windows-job.mjs";

export function recheckStopped(store, id, runId) {
  const task = store.read().tasks[id], run = task?.run;
  if (!run || run.id !== runId) throw Error("运行记录已变化，请刷新后重试。");
  if (run.stopConfirmation) return task;
  if (task.status !== "blocked" || !run.stopUnconfirmed) throw Error("本轮没有待核对的停止记录。");
  const host = runHostIdentity();
  if (!host) throw Error("暂时无法核对操作系统启动记录，执行槽继续保留。");
  const witness = run.host || run.holdWitness;
  if (witness && witness.bootId !== host.bootId)
    return store.confirmStopped(id, runId, { method: "system-restarted", checkedAt: Date.now() });
  if (!witness) {
    // Legacy runs have no boot identity. Record a witness now; wall-clock times cannot prove a reboot.
    store.update(state => {
      const current = state.tasks[id]?.run;
      if (current?.id === runId && current.stopUnconfirmed) current.holdWitness ??= host;
    });
  }
  if (process.platform === "win32" && run.jobAttached && run.host?.sessionId === host.sessionId) {
    if ((run.pid && processAlive(run.pid)) || !windowsJobIsEmpty(runId))
      throw Error("本轮工作进程仍可能在运行。稍后可重新核对，其他任务继续排队。");
    return store.confirmStopped(id, runId, { method: "windows-job-empty", checkedAt: Date.now() });
  }
  throw Error("缺少同一次系统启动和登录会话的进程组证据。请保存其他工作，重启计算机后再次核对。");
}
