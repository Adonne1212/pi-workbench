import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { windowsJobLaunch } from "./windows-job.mjs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const execFileAsync = promisify(execFile);

function waitForExit(child, timeoutMs) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = value => {
      clearTimeout(timer);
      child.off("close", exited);
      resolve(value);
    };
    const exited = () => finish(true);
    const timer = setTimeout(() => finish(child.exitCode != null || child.signalCode != null), timeoutMs);
    child.once("close", exited);
  });
}

/** Only processes created by this controller can be terminated through it. */
export function createPiProcessController({
  platform = process.platform,
  spawnProcess = spawn,
  runCommand = execFileAsync,
  prepareWindows = windowsJobLaunch,
  killProcess = process.kill.bind(process),
} = {}) {
  const owned = new WeakMap();
  const terminations = new WeakMap();
  const groupAlive = pid => {
    try { killProcess(-pid, 0); return true; }
    catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  return {
    spawn(args, { cwd, env = process.env, jobId } = {}) {
      const job = platform === "win32" ? jobId || randomUUID() : null;
      const launch = job ? prepareWindows(args, env, job) : { args, env };
      const child = spawnProcess(process.execPath, launch.args, {
        cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        detached: platform !== "win32",
      });
      owned.set(child, { pid: child.pid, job, helper: launch.helper });
      return child;
    },
    terminate(child) {
      if (!owned.has(child)) return Promise.resolve({ confirmed: false, reason: "NOT_OWNED_PROCESS" });
      if (terminations.has(child)) return terminations.get(child);
      const operation = (async () => {
        const { pid, job, helper } = owned.get(child);
        if (!Number.isInteger(pid) || pid <= 0) return { confirmed: true, method: "not-started" };
        if (pid === process.pid || child.pid !== pid) return { confirmed: false, reason: "PROCESS_ID_MISMATCH" };
        try {
          if (platform === "win32") {
            if (child.exitCode != null || child.signalCode != null) {
              return { confirmed: false, reason: "ROOT_EXITED_TREE_UNCONFIRMED" };
            }
            let helperFailure;
            try {
              // The helper checks kernel job accounting before and after termination.
              // No system-wide enumeration or PID-based tree termination is needed.
              await runCommand(helper, ["stop", job], {
                windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
              });
            } catch (error) {
              // Stop the owned root if necessary, but its exit cannot prove that
              // descendants stopped after a failed tree operation.
              if (error.code === 3 || error.killed) helperFailure = "WINDOWS_JOB_TIMEOUT";
              else helperFailure = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
                ? error.code : "TREE_TERMINATION_FAILED";
              if (child.exitCode == null && child.signalCode == null) {
                try { child.kill(); } catch { /* the handle may already be closed */ }
              }
            }
            const exited = await waitForExit(child, 1500);
            if (helperFailure) return { confirmed: false, reason: helperFailure, rootExited: exited };
            return exited ? { confirmed: true, method: "owned-windows-tree" }
              : { confirmed: false, reason: "OWNED_PROCESS_EXIT_UNCONFIRMED" };
          }
          if (!groupAlive(pid)) return { confirmed: true, method: "owned-posix-group" };
          killProcess(-pid, "SIGTERM");
          await waitForExit(child, 1000);
          if (groupAlive(pid)) {
            killProcess(-pid, "SIGKILL");
            await waitForExit(child, 1000);
            for (let attempt = 0; attempt < 5 && groupAlive(pid); attempt++) await delay(100);
          }
          return groupAlive(pid)
            ? { confirmed: false, reason: "PROCESS_GROUP_STILL_PRESENT" }
            : { confirmed: true, method: "owned-posix-group" };
        } catch (error) {
          if (platform !== "win32" && error.code === "ESRCH") return { confirmed: true, method: "owned-posix-group" };
          return { confirmed: false, reason: /^[A-Z0-9_]+$/.test(String(error.code)) ? String(error.code) : "TREE_TERMINATION_FAILED" };
        }
      })();
      terminations.set(child, operation);
      return operation;
    },
  };
}

const controller = createPiProcessController();
export const spawnOwnedPi = (args, options) => controller.spawn(args, options);
export const terminateOwnedPi = child => controller.terminate(child);
