const { execFileSync } = require("node:child_process");

// This is the first NODE_OPTIONS preload. Restore the original environment so
// tool subprocesses inherit job membership without running this hook again.
const job = process.env.PI_JOB_ID;
if (job) {
  const helper = process.env.PI_JOB_HELPER;
  if (process.env.PI_JOB_NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = process.env.PI_JOB_NODE_OPTIONS;
  delete process.env.PI_JOB_NODE_OPTIONS;
  delete process.env.PI_JOB_ID;
  delete process.env.PI_JOB_HELPER;
  execFileSync(helper, ["attach", job, String(process.pid)], { windowsHide: true, timeout: 10_000, stdio: "pipe" });
}
