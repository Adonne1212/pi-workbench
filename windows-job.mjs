import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("./tools/PiProcessJob.cs", import.meta.url));
const preload = fileURLToPath(new URL("./tools/windows-job-preload.cjs", import.meta.url));
let executable;

function jobHelper() {
  if (executable) return executable;
  const dir = mkdtempSync(join(tmpdir(), "pi-job-helper-"));
  const output = join(dir, "PiProcessJob.exe");
  try {
    // Use the compiler shipped with Windows .NET Framework. Build once per controller process.
    const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
    execFileSync(compiler, ["/nologo", "/target:exe", "/platform:anycpu", "/out:" + output, source],
      { windowsHide: true, timeout: 15_000, stdio: "pipe" });
  } catch (cause) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error("无法启动 Windows 进程保护，请核对系统 .NET Framework 4.x 编译器。", { cause });
  }
  process.once("exit", () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the executable. */ }
  });
  executable = output;
  return output;
}

export function windowsJobLaunch(args, env, job) {
  const helper = jobHelper();
  const original = env.NODE_OPTIONS;
  const options = "--require " + JSON.stringify(preload.replaceAll("\\", "/"));
  const childEnv = { ...env, NODE_OPTIONS: original ? options + " " + original : options,
    PI_JOB_HELPER: helper, PI_JOB_ID: job };
  if (original === undefined) delete childEnv.PI_JOB_NODE_OPTIONS;
  else childEnv.PI_JOB_NODE_OPTIONS = original;
  return { helper, args, env: childEnv };
}

let hostIdentity;
export function runHostIdentity() {
  if (hostIdentity) return hostIdentity;
  try {
    const value = process.platform === "win32"
      ? execFileSync(jobHelper(), ["identity"], { windowsHide: true, timeout: 5000, encoding: "utf8" }).trim()
      : readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const [bootId, sessionId] = value.split(" ");
    if (!/^[a-f0-9-]{36}$/i.test(bootId) || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(bootId)) return null;
    return hostIdentity = { bootId, sessionId: sessionId ?? null };
  } catch { return null; }
}

// Query only after attachment, in the same Windows session and boot. Other errors propagate.
export function windowsJobIsEmpty(id) {
  const result = execFileSync(jobHelper(), ["empty", id], { windowsHide: true, timeout: 5000, encoding: "utf8" });
  return result.trim() === "empty";
}
