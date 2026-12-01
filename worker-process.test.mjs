import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPiProcessController } from "./worker-process.mjs";

function fakeChild(pid = 31245) {
  const child = new EventEmitter();
  Object.assign(child, { pid, exitCode: null, signalCode: null });
  return child;
}

// Keep simulated Windows contracts executable on every host.
function fixtureController(options) {
  return createPiProcessController({
    prepareWindows: (args, env, job) => ({ helper: "fixture-helper", args, env: { ...env, PI_JOB_ID: job } }),
    ...options,
  });
}

test("termination refuses arbitrary child objects and cannot select unrelated PIDs", async () => {
  const calls = [];
  const controller = fixtureController({ platform: "win32", runCommand: (...args) => { calls.push(args); } });
  const result = await controller.terminate(fakeChild());
  assert.equal(result.confirmed, false); assert.equal(result.reason, "NOT_OWNED_PROCESS");
  assert.equal(calls.length, 0);
});

test("Windows termination targets the private job once and waits for the owned root to exit", async () => {
  const child = fakeChild(), calls = [], spawned = [];
  const controller = fixtureController({ platform: "win32",
    spawnProcess: (...args) => { spawned.push(args); return child; },
    runCommand: async (...args) => { calls.push(args); child.exitCode = 1; },
  });
  assert.equal(controller.spawn(["fixture.mjs"], { cwd: "/project" }), child);
  const [first, second] = await Promise.all([controller.terminate(child), controller.terminate(child)]);
  assert.equal(first.confirmed, true); assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "fixture-helper");
  assert.match(spawned[0][2].env.PI_JOB_ID, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0][1], ["stop", spawned[0][2].env.PI_JOB_ID]);
  assert.equal(spawned[0][0], process.execPath); assert.equal(spawned[0][2].detached, false);
});

test("a mutated PID and command failures remain unconfirmed rather than freeing the slot", async () => {
  const child = fakeChild(), calls = [];
  const controller = fixtureController({ platform: "win32", spawnProcess: () => child,
    runCommand: async (...args) => { calls.push(args); throw Object.assign(new Error("private details"), { code: "EPERM" }); },
  });
  controller.spawn([]); child.pid++;
  assert.equal((await controller.terminate(child)).reason, "PROCESS_ID_MISMATCH"); assert.equal(calls.length, 0);
  const other = fakeChild(31246);
  const failed = fixtureController({ platform: "win32", spawnProcess: () => other,
    runCommand: async () => { throw Object.assign(new Error("private details"), { code: "EPERM" }); },
  });
  failed.spawn([]);
  const result = await failed.terminate(other);
  assert.deepEqual(result, { confirmed: false, reason: "EPERM", rootExited: false });
  assert.doesNotMatch(JSON.stringify(result), /private details/);
});

test("Windows preserves the hold when the owned root has already exited", async () => {
  const child = fakeChild(), calls = [];
  const controller = fixtureController({ platform: "win32", spawnProcess: () => child,
    runCommand: async (...args) => { calls.push(args); },
  });
  controller.spawn([]); child.exitCode = 0;
  assert.deepEqual(await controller.terminate(child), { confirmed: false, reason: "ROOT_EXITED_TREE_UNCONFIRMED" });
  assert.equal(calls.length, 0);
});

test("Windows keeps tree termination unconfirmed when the helper fails after the root exits", async () => {
  const child = fakeChild();
  const controller = fixtureController({ platform: "win32", spawnProcess: () => child,
    runCommand: async () => {
      child.exitCode = 1;
      throw Object.assign(new Error("Job helper failed"), { killed: true, signal: "SIGTERM" });
    } });
  controller.spawn([]);
  assert.deepEqual(await controller.terminate(child), { confirmed: false, reason: "WINDOWS_JOB_TIMEOUT", rootExited: true });
});

test("a timed out Windows tree helper cannot confirm surviving descendants by killing only the root", async () => {
  const child = fakeChild(); const descendantAlive = true;
  child.kill = () => { child.exitCode = 1; return true; };
  const controller = fixtureController({ platform: "win32", spawnProcess: () => child,
    runCommand: async (_command, _args, options) => {
      assert.equal(options.timeout, 10_000);
      throw Object.assign(new Error("helper timeout"), { code: "ETIMEDOUT" });
    } });
  controller.spawn([]);
  assert.deepEqual(await controller.terminate(child), { confirmed: false, reason: "ETIMEDOUT", rootExited: true });
  assert.equal(descendantAlive, true);
});

test("a real owned POSIX child is terminated without targeting the test runner", { skip: process.platform === "win32" }, async () => {
  const controller = createPiProcessController();
  const child = controller.spawn(["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"]);
  child.stderr.resume(); await once(child.stdout, "data");
  const result = await controller.terminate(child);
  assert.equal(result.confirmed, true);
  assert.equal(result.method, "owned-posix-group");
  assert.ok(child.signalCode || child.exitCode !== null);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
});

test("a real owned Windows child tree is terminated without targeting the test runner", { skip: process.platform !== "win32" }, async () => {
  const controller = createPiProcessController();
  const child = controller.spawn(["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"]);
  child.stderr.resume(); await once(child.stdout, "data");
  const result = await controller.terminate(child);
  assert.deepEqual(result, { confirmed: true, method: "owned-windows-tree" });
  assert.ok(child.signalCode || child.exitCode !== null);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
});

test("a real owned Windows tree takes the grandchild with it, not only the root",
  { skip: process.platform !== "win32", timeout: 180_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-worker-tree-test-"));
    const alive = pid => {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
      const pidFile = join(dir, "pids.json");
      const script = `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
        fs.writeFileSync(process.argv[1], JSON.stringify({ root: process.pid, grandchild: grandchild.pid }));
        setInterval(() => {}, 1000);
      `;
      const controller = createPiProcessController();
      const child = controller.spawn(["-e", script, pidFile], { cwd: dir });
      child.stderr.resume();
      let seen = null;
      for (let attempt = 0; attempt < 160 && !seen; attempt += 1) {
        try { seen = JSON.parse(readFileSync(pidFile, "utf8")); } catch { await sleep(250); }
      }
      assert.ok(seen, "the owned root never reported its own process tree");
      assert.equal(seen.root, child.pid, "the handle must name the reported root");
      assert.ok(alive(seen.grandchild), "the grandchild must exist before termination");

      const result = await controller.terminate(child);
      assert.equal(result.confirmed, true, `termination must be confirmed, got ${JSON.stringify(result)}`);
      assert.equal(result.method, "owned-windows-tree");

      for (let attempt = 0; attempt < 120 && (alive(seen.root) || alive(seen.grandchild)); attempt += 1) await sleep(500);
      assert.equal(alive(seen.root), false, "the owned root survived tree termination");
      assert.equal(alive(seen.grandchild), false, "the grandchild survived tree termination");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

test("Windows stops an owned descendant even after its intermediate parent exits", { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
  const controller = createPiProcessController();
  // The middle process reports its child's PID, then exits before the stop request.
  const middle = `
    const { spawn } = require("node:child_process");
    const leaf = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", detached: true });
    console.log(leaf.pid);
    leaf.unref();
  `;
  const root = `
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["-e", process.argv[1]], { encoding: "utf8" });
    process.stdout.write(output);
    setTimeout(() => {}, 120000);
  `;
  const child = controller.spawn(["-e", root, middle]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [output] = await once(child.stdout, "data");
  const leaf = Number(String(output).trim());
  assert.ok(Number.isSafeInteger(leaf) && leaf > 0);
  assert.doesNotThrow(() => process.kill(leaf, 0));
  // A surviving fixture expires by itself; never send a signal to a potentially reused PID.
  const result = await controller.terminate(child);
  assert.equal(result.confirmed, true, JSON.stringify(result));
  assert.throws(() => process.kill(leaf, 0), error => error.code === "ESRCH");
});


test("Windows stopping one job leaves another job and its original Node options intact",
  { skip: process.platform !== "win32", timeout: 25_000 }, async t => {
    const controller = createPiProcessController();
    const opts = "--no-warnings";
    const script = "console.log(JSON.stringify([process.env.NODE_OPTIONS, process.env.PI_JOB_ID ?? null])); setTimeout(() => {}, 30000)";
    const env = { ...process.env, NODE_OPTIONS: opts };
    const children = Array.from({ length: 2 }, () => controller.spawn(["-e", script], { env }));
    t.after(() => { for (const child of children) if (child.exitCode == null && child.signalCode == null) child.kill(); });
    const outputs = await Promise.all(children.map(child => once(child.stdout, "data")));
    for (const [output] of outputs) assert.deepEqual(JSON.parse(output), [opts, null]);
    const [first, second] = children;
    assert.equal((await controller.terminate(first)).confirmed, true);
    assert.doesNotThrow(() => process.kill(second.pid, 0));
    assert.equal((await controller.terminate(second)).confirmed, true);
  });
