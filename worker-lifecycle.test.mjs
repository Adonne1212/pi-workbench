import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TaskStore } from "./store.mjs";
import { executePi } from "./worker.mjs";
import { listExistingSkills } from "./skills.mjs";

function setup(t, model) {
  const base = mkdtempSync(join(tmpdir(), "pi-worker-lifecycle-"));
  const project = join(base, "project"), agentDir = join(base, "agent"); mkdirSync(project); mkdirSync(agentDir);
  const store = new TaskStore(join(base, "workbench"));
  const env = { PI_WORKBENCH_PI_CLI: fileURLToPath(new URL("./test/fixture-worker-lifecycle.mjs", import.meta.url)),
    PI_WORKBENCH_MODEL: model, PI_WORKBENCH_AGENT_DIR: agentDir };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const create = (selectedSkills = []) => {
    const task = store.createDraft({ title: "本地生命周期测试", objective: "核对指定资料", mode: "read",
      workspace: { cwd: project, root: project, project, branch: null, commit: null },
      steps: ["读取资料"], acceptance: ["有摘要"], deliverables: ["摘要"], selectedSkills });
    store.publishDraft(task.id, task.revision, { source: "web" });
    const run = store.reserve(); store.claim(run.id, run.run.id, process.pid); return run;
  };
  const events = () => existsSync(join(project, "fixture-events.jsonl"))
    ? readFileSync(join(project, "fixture-events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    store.close();
    // The owned child keeps this temporary directory as its working directory until the OS
    // releases it after termination, so the removal is retried rather than failed.
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { base, project, agentDir, store, create, events };
}

test("a worker checks its provider and model before the task can leave the workbench", async t => {
  const f = setup(t, "fixture/mismatch"), task = f.create();
  await assert.rejects(executePi(f.store, task, f.project), /模型与已选模型不一致/);
  assert.equal(existsSync(join(f.project, "fixture-input.json")), false);
  assert.equal(f.store.read().tasks[task.id].run.model, undefined);
});

test("a truncated response blocks review and gives a useful next step", async t => {
  const f = setup(t, "fixture/length"), task = f.create();
  const report = await executePi(f.store, task, f.project);
  assert.equal(report.outcome, "blocked");
  assert.match(report.summary, /长度上限/);
  assert.match(report.next, /输出上限/);
});

async function waitFor(test, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!test() && Date.now() < deadline) await delay(10);
  assert.ok(test(), "condition did not become true before deadline");
}

test("abort acknowledgement keeps the task running until actual tool and agent completion", async t => {
  const f = setup(t, "fixture/pause"), task = f.create();
  let completed = false;
  const run = executePi(f.store, task, f.project, { pollMs: 10, pauseTimeoutMs: 1500, exitTimeoutMs: 300, startupTimeoutMs: 2000 })
    .then(value => { completed = true; return value; });
  await waitFor(() => f.events().some(event => event.type === "tool-start"));
  f.store.control("pause", task.id);
  await waitFor(() => f.events().some(event => event.type === "abort-ack"));
  await delay(70);
  assert.equal(completed, false);
  assert.equal(f.store.read().tasks[task.id].status, "running");
  assert.equal(f.store.reserve(), undefined);
  const report = await run;
  assert.ok(f.events().some(event => event.type === "settled"));
  assert.equal(report.outcome, "interrupted"); assert.notEqual(report.stopUnconfirmed, true);
  f.store.finish(task.id, task.run.id, report);
  assert.equal(f.store.read().tasks[task.id].status, "paused");
});

test("an acknowledged abort without settlement times out and terminates the owned child", async t => {
  const f = setup(t, "fixture/ignore-abort"), task = f.create();
  const run = executePi(f.store, task, f.project, { pollMs: 10, pauseTimeoutMs: 70, exitTimeoutMs: 300, startupTimeoutMs: 2000 });
  await waitFor(() => f.events().some(event => event.type === "tool-start"));
  const pid = f.store.read().tasks[task.id].run.piPid;
  assert.ok(Number.isInteger(pid)); f.store.control("pause", task.id);
  const report = await run;
  assert.equal(report.outcome, "interrupted");
  assert.notEqual(report.stopUnconfirmed, true);
  assert.throws(() => process.kill(pid, 0), error => error.code === "ESRCH");
  f.store.finish(task.id, task.run.id, report);
  assert.equal(f.store.read().tasks[task.id].status, "paused");
});

test("an unconfirmed Windows tree stop persists the hold and prevents the next queued task from running",
  { skip: process.platform !== "win32" }, async t => {
    const f = setup(t, "fixture/root-exit"), task = f.create();
    const report = await executePi(f.store, task, f.project, { pollMs: 10, startupTimeoutMs: 2000 });
    assert.equal(report.outcome, "blocked"); assert.equal(report.stopUnconfirmed, true);
    assert.match(report.summary, /根进程已退出.*子孙工具进程停止未确认/);
    f.store.finish(task.id, task.run.id, report);
    const next = f.store.createDraft({ title: "下一项等待任务", objective: "等待前一项停止确认", mode: "read", workspace: task.workspace,
      steps: ["读取材料"], acceptance: ["有摘要"], deliverables: ["摘要"] });
    f.store.publishDraft(next.id, next.revision, { source: "web" });
    assert.equal(f.store.read().tasks[task.id].run.stopUnconfirmed, true);
    assert.equal(f.store.reserve(), undefined);
    assert.throws(() => f.store.control("resume", task.id), /尚未确认停止/);
  });

test("steer queued does not count as delivered; a late note blocks acceptance", async t => {
  const f = setup(t, "fixture/steer"), task = f.create();
  const run = executePi(f.store, task, f.project, { pollMs: 10, exitTimeoutMs: 300, startupTimeoutMs: 2000 });
  await waitFor(() => f.events().some(event => event.type === "started"));
  f.store.control("note", task.id, "还需要核对来源页码");
  const report = await run;
  assert.equal(report.notesQueued, 1); assert.equal(report.notesDelivered, 0);
  assert.equal(report.outcome, "ready");
  f.store.finish(task.id, task.run.id, report);
  assert.equal(f.store.read().tasks[task.id].status, "ready");
  assert.throws(() => f.store.control("accept", task.id, "确认"), /补充指令/);
});

test("selected instructions are read on demand and stored run metadata excludes the body", async t => {
  const f = setup(t, "fixture/skill-read");
  const skillDir = join(f.agentDir, "skills", "sample"); mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sample\ndescription: existing method\n---\nONE_PRIVATE_SKILL_BODY\n");
  const [skill] = listExistingSkills({ agentDir: f.agentDir }).skills;
  const task = f.create([{ id: skill.id, path: skill.path, hash: skill.hash, name: skill.name }]);
  const report = await executePi(f.store, task, f.project, { pollMs: 10, exitTimeoutMs: 300, startupTimeoutMs: 2000 });
  assert.equal(report.outcome, "ready"); assert.match(report.summary, /中文资料\u2028/);
  const input = JSON.parse(readFileSync(join(f.project, "fixture-input.json"), "utf8"));
  assert.ok(input.args.includes("--no-skills"));
  assert.equal(input.args[input.args.indexOf("--skill") + 1], skill.path);
  assert.equal(input.message.includes("ONE_PRIVATE_SKILL_BODY"), false);
  const loaded = f.store.read().tasks[task.id].run.skillsLoaded;
  assert.equal(loaded.length, 1); assert.equal(loaded[0].transport, "read"); assert.equal(loaded[0].hash, skill.hash);
  assert.equal(loaded[0].read.complete, true); assert.equal(loaded[0].read.version, "verified");
  assert.doesNotMatch(JSON.stringify(loaded), /ONE_PRIVATE_SKILL_BODY|instructions|description/);
  assert.deepEqual(Object.keys(loaded[0]).sort(), ["at", "hash", "id", "name", "path", "read", "selectedHash", "transport"]);
});

test("partial, truncated and changed skill reads never inherit the selected version as verified", async t => {
  for (const scenario of ["partial", "truncated", "changed"]) await t.test(scenario, async t => {
    const f = setup(t, "fixture/skill-read-" + scenario);
    const skillDir = join(f.agentDir, "skills", "sample"); mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sample\ndescription: method\n---\nOriginal body\n");
    const [skill] = listExistingSkills({ agentDir: f.agentDir }).skills;
    const task = f.create([skill]);
    await executePi(f.store, task, f.project, { pollMs: 10, exitTimeoutMs: 300, startupTimeoutMs: 2000 });
    const [read] = f.store.read().tasks[task.id].run.skillsLoaded;
    assert.equal(read.hash, null); assert.equal(read.selectedHash, skill.hash);
    assert.equal(read.read.complete, false); assert.equal(read.read.version, "unverified");
    if (scenario === "partial") { assert.equal(read.read.toLine, 1); assert.equal(read.read.limit, 1); }
    if (scenario === "truncated") assert.equal(read.read.truncated, true);
  });
});

test("prompt acknowledgement and a failed skill read do not claim the skill was loaded", async t => {
  const f = setup(t, "fixture/skill-read-error");
  const skillDir = join(f.agentDir, "skills", "sample"); mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sample\ndescription: existing method\n---\nMethod\n");
  const [skill] = listExistingSkills({ agentDir: f.agentDir }).skills;
  const task = f.create([skill]);
  await executePi(f.store, task, f.project, { pollMs: 10, exitTimeoutMs: 300, startupTimeoutMs: 2000 });
  assert.deepEqual(f.store.read().tasks[task.id].run.skillsLoaded ?? [], []);
});

test("changed selected instructions fail before any Pi child is started", async t => {
  const f = setup(t, "fixture/ready");
  const skillDir = join(f.agentDir, "skills", "sample"); mkdirSync(skillDir, { recursive: true });
  const file = join(skillDir, "SKILL.md");
  writeFileSync(file, "---\nname: sample\ndescription: existing method\n---\nOriginal\n");
  const [skill] = listExistingSkills({ agentDir: f.agentDir }).skills;
  const task = f.create([{ id: skill.id, path: skill.path, hash: skill.hash, name: skill.name }]);
  writeFileSync(file, readFileSync(file, "utf8") + "Changed\n");
  await assert.rejects(executePi(f.store, task, f.project), /变化/);
  assert.equal(f.events().length, 0); assert.equal(f.store.read().tasks[task.id].run.piPid, undefined);
});
