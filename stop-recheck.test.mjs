import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TaskStore } from "./store.mjs";
import * as windowsJob from "./windows-job.mjs";
import { spawnOwnedPi } from "./worker-process.mjs";

function queue(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-recheck-"));
  const connections = [];
  function open() {
    const store = new TaskStore(directory);
    connections.push(store);
    return store;
  }
  function closeConnections() {
    for (const connection of connections.splice(0)) connection.close();
  }
  t.after(() => {
    closeConnections();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = open();
  function publish(title) {
    const draft = store.createDraft({
      title, objective: title, mode: "read",
      workspace: { cwd: directory, project: directory, root: directory, branch: null, commit: null },
      steps: ["读取材料"], acceptance: ["有摘要"], deliverables: ["摘要"],
    });
    return store.publishDraft(draft.id, draft.revision, { source: "web" });
  }
  const first = publish("第一份材料");
  const a = store.reserve();
  assert.equal(a.id, first.id);
  assert.ok(store.claim(a.id, a.run.id, process.pid));
  const b = publish("第二份材料");
  function hold(task) {
    assert.ok(store.finish(task.id, task.run.id, {
      outcome: "blocked", summary: "工具进程是否已退出仍待确认", stopUnconfirmed: true,
    }));
    assert.equal(store.reserve(), undefined);
  }
  return { store, open, closeConnections, a, b, hold };
}

function proof(method = "windows-job-empty") {
  return { method, checkedAt: Date.now() };
}

// Rejected checks may return a negative result or raise a domain error.
// Neither outcome is sufficient unless the original hold is still effective.
function attempt(store, taskId, runId, evidence) {
  assert.equal(typeof store.confirmStopped, "function");
  try {
    store.confirmStopped(taskId, runId, evidence);
  } catch (error) {
    assert.ok(error instanceof Error);
  }
}

for (const method of ["windows-job-empty", "system-restarted"]) {
  test(method + " releases the held slot durably while A waits and B is reserved once", t => {
    const { store, open, closeConnections, a, b, hold } = queue(t);
    if (method === "windows-job-empty") store.control("pause", a.id);
    hold(a);

    const checker = open();
    checker.confirmStopped(a.id, a.run.id, proof(method));
    closeConnections();
    const nextScheduler = open();
    const stopped = nextScheduler.read().tasks[a.id];
    assert.ok(["paused", "blocked"].includes(stopped.status));
    assert.equal(stopped.run.id, a.run.id);
    assert.ok(!stopped.run.stopUnconfirmed);
    const next = nextScheduler.reserve();
    assert.equal(next?.id, b.id);
    const secondScheduler = open();
    assert.equal(secondScheduler.reserve(), undefined);
    assert.equal(secondScheduler.read().tasks[b.id].run.id, next.run.id);
  });
}

test("a failed check or a check for another run leaves A holding the slot", t => {
  const { store, a, b, hold } = queue(t);
  hold(a);
  for (const evidence of [undefined, null, {}, { method: "user-confirmed", checkedAt: Date.now() },
    { method: "windows-job-empty" }, { method: "windows-job-empty", checkedAt: NaN }]) {
    attempt(store, a.id, a.run.id, evidence);
    assert.equal(store.read().tasks[a.id].run.stopUnconfirmed, true);
    assert.equal(store.reserve(), undefined);
  }
  attempt(store, b.id, a.run.id, proof());
  attempt(store, a.id, "another-run", proof());
  assert.equal(store.read().tasks[a.id].run.stopUnconfirmed, true);
  assert.equal(store.read().tasks[b.id].status, "queued");
  assert.equal(store.reserve(), undefined);
});

test("a valid proof cannot confirm a running task or an ordinary blocked task", t => {
  const { store, a } = queue(t);
  store.processState(a.id, a.run.id, { stopUnconfirmed: true });
  const running = store.read().tasks[a.id];
  attempt(store, a.id, a.run.id, proof());
  assert.deepEqual(store.read().tasks[a.id], running);
  assert.equal(store.reserve(), undefined);

  const other = queue(t);
  other.store.finish(other.a.id, other.a.run.id, { outcome: "blocked", summary: "还需要补充材料" });
  const blocked = other.store.read().tasks[other.a.id];
  attempt(other.store, other.a.id, other.a.run.id, proof());
  assert.deepEqual(other.store.read().tasks[other.a.id], blocked);
});

test("repeated confirmation and delayed proof from a previous run cannot affect a newer hold", t => {
  const { store, open, a, b, hold } = queue(t);
  hold(a);
  const firstProof = proof();
  store.confirmStopped(a.id, a.run.id, firstProof);
  const confirmed = store.read().tasks[a.id];
  const other = open();
  other.confirmStopped(a.id, a.run.id, firstProof);
  assert.deepEqual(other.read().tasks[a.id], confirmed);

  const next = other.reserve();
  assert.equal(next?.id, b.id);
  assert.ok(other.finish(next.id, next.run.id, { outcome: "ready", summary: "材料已核对" }));
  store.control("resume", a.id);
  const retry = store.reserve();
  assert.equal(retry?.id, a.id);
  assert.notEqual(retry.run.id, a.run.id);
  hold(retry);
  other.control("resume", b.id);
  attempt(other, a.id, a.run.id, firstProof);
  const held = store.read().tasks[a.id];
  assert.equal(held.run.id, retry.run.id);
  assert.equal(held.run.stopUnconfirmed, true);
  assert.equal(store.reserve(), undefined);
});

test("Windows boot and session identity is available to a second workbench process",
  { skip: process.platform !== "win32" }, async () => {
    const identity = await windowsJob.runHostIdentity();
    assert.ok(typeof identity?.bootId === "string" && identity.bootId.trim());
    assert.ok((typeof identity.sessionId === "string" && identity.sessionId.trim()) ||
      (Number.isSafeInteger(identity.sessionId) && identity.sessionId >= 0));
    const moduleUrl = new URL("./windows-job.mjs", import.meta.url).href;
    const readIdentity = "const api = await import(process.argv[1]); console.log(JSON.stringify(await api.runHostIdentity()));";
    const other = execFileSync(process.execPath, ["--input-type=module", "-e", readIdentity, moduleUrl],
      { encoding: "utf8", timeout: 25000, windowsHide: true });
    assert.deepEqual(JSON.parse(other), identity);
  });

test("Windows reports a named job active after preload and empty after the owned root exits",
  { skip: process.platform !== "win32", timeout: 30000 }, async () => {
    const jobId = randomUUID();
    const root = spawnOwnedPi(["-e", "console.log('ready'); process.stdin.resume();"], { jobId, cwd: tmpdir(), env: process.env });
    const closed = once(root, "close");
    root.stderr.resume();
    try {
      const [ready] = await Promise.race([once(root.stdout, "data"),
        closed.then(() => { throw new Error("Owned root exited before ready"); })]);
      assert.equal(String(ready).trim(), "ready");
      assert.equal(await windowsJob.windowsJobIsEmpty(jobId), false);
    } finally {
      root.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
    assert.equal(await windowsJob.windowsJobIsEmpty(jobId), true);
  });

test("Windows job recheck follows the lifetime of an attached root and its detached child",
  { skip: process.platform !== "win32", timeout: 60000 }, async t => {
    assert.equal(typeof windowsJob.windowsJobIsEmpty, "function");
    const directory = mkdtempSync(join(tmpdir(), "pi-job-recheck-"));
    const release = join(directory, "finish-child");
    const leafScript = `
      const { existsSync, writeFileSync } = require("node:fs");
      writeFileSync("ready", JSON.stringify({ pid: process.pid, parent: process.ppid }));
      const timer = setInterval(() => {
        if (!existsSync("ticking")) writeFileSync("ticking", "");
        if (existsSync("parent-exited")) writeFileSync("child-ack", "");
        if (existsSync(process.argv[1])) clearInterval(timer);
      }, 25);
      setTimeout(() => process.exit(2), 30000).unref();
    `;
    const rootScript = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], {
        stdio: "ignore", windowsHide: true, detached: true,
      });
      child.unref();
      process.stdin.resume();
    `;
    const jobId = randomUUID();
    let root, closed;
    try {
      root = spawnOwnedPi(["-e", rootScript, leafScript, release], { jobId, cwd: directory, env: process.env });
      const exited = once(root, "exit");
      closed = once(root, "close");
      let errors = "";
      root.stderr.on("data", chunk => { errors += chunk; });
      const readyFile = join(directory, "ready");
      const readyDeadline = Date.now() + 10000;
      while (!existsSync(join(directory, "ticking")) && root.exitCode == null && Date.now() < readyDeadline) await delay(25);
      assert.ok(existsSync(join(directory, "ticking")), "Job fixture failed before ready: " + errors);
      const ready = JSON.parse(readFileSync(readyFile, "utf8"));
      const leafPid = ready.pid;
      assert.equal(ready.parent, root.pid);
      assert.ok(Number.isSafeInteger(leafPid) && leafPid > 0);
      assert.equal(await windowsJob.windowsJobIsEmpty(jobId), false, "the attached root is alive");

      root.stdin.end();
      assert.deepEqual(await exited, [0, null]);
      writeFileSync(join(directory, "parent-exited"), "");
      const ack = join(directory, "child-ack");
      const ackDeadline = Date.now() + 2000;
      while (!existsSync(ack) && Date.now() < ackDeadline) await delay(25);
      if (existsSync(ack)) {
        assert.equal(await windowsJob.windowsJobIsEmpty(jobId), false, "a surviving child still occupies this job");
        t.diagnostic("The descendant acknowledged a request after its root exited.");
      } else {
        assert.throws(() => process.kill(leafPid, 0), error => error.code === "ESRCH");
        t.diagnostic("The descendant exited with its root on this host.");
      }

      writeFileSync(release, "");
      await closed;
      const deadline = Date.now() + 5000;
      while (!(await windowsJob.windowsJobIsEmpty(jobId)) && Date.now() < deadline) await delay(25);
      assert.equal(await windowsJob.windowsJobIsEmpty(jobId), true, "the entire fixture exited");
    } finally {
      writeFileSync(release, "");
      root?.stdin.end();
      await closed;
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
