import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TaskStore } from "./store.mjs";
import { openWebWorkbench, publicTask } from "./web.mjs";
import { inspectWorkspace } from "./workspace.mjs";

test("historical fenced results become readable without changing stored evidence or acceptance", () => {
  const raw = '已核对。\n\n```json\n{"outcome":"ready","summary":"三行数值摘要","artifacts":["result.md"]}\n```';
  const report = { summary: raw, artifacts: [], reviewStatus: "accepted", at: 1 };
  const task = { id: "old", status: "done", workspace: { cwd: "/project" }, report, evidence: [] };
  const shown = publicTask(task).report;
  assert.equal(shown.summary, "三行数值摘要"); assert.equal(shown.rawSummary, raw);
  assert.equal(shown.reviewStatus, "accepted"); assert.deepEqual(shown.artifacts, []);
  assert.equal(task.report.summary, raw);
});

test("the browser uses the durable task, streams replies, and requires same-origin writes", async () => {
  const scratch = tmpdir();
  const home = mkdtempSync(join(scratch, "pi-web-test-"));
  const store = new TaskStore(home);
  const task = store.create({
    title: "SampleCode 交接复核", objective: "整理已验证的检查", acceptance: ["列出证据"],
    workspace: inspectWorkspace(process.cwd(), "read"), mode: "read", needsReview: true,
  });
  const run = store.reserve();
  store.finish(task.id, run.run.id, { outcome: "ready", summary: "源码交接材料已整理。", next: "请确认验收范围。" });
  const cli = fileURLToPath(new URL("./test/fixture-rpc.mjs", import.meta.url));
  let app;
  try {
    app = await openWebWorkbench({ home, cli, agentDir: home, model: "fixture/qwen" }, 0);
    const state = () => fetch(app.origin + "/api/state").then(response => response.json());
    const post = (path, body, origin = app.origin) => fetch(app.origin + path, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const page = await fetch(app.origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Pi 工作台/);
    assert.equal((await fetch(app.origin + "/app.js")).status, 200);
    assert.equal((await post("/api/chat", { text: "发起请求" }, "https://other.invalid")).status, 403);

    const deadline = Date.now() + 10_000;
    while ((await state()).connection !== "online" && Date.now() < deadline) await delay(50);
    const initial = await state();
    assert.equal(initial.connection, "online");
    const poll = tag => fetch(app.origin + "/api/state", { headers: { "If-None-Match": tag } });
    const first = await fetch(app.origin + "/api/state");
    const tag = first.headers.get("etag");
    assert.ok(tag);
    await first.json();
    const writes = () => store.db.prepare("SELECT total_changes() AS n").get().n;
    const startWrites = writes();
    store.update(() => {}); // No-op inside a write transaction must not invalidate other clients.
    store.reconcile();
    store.reserve();
    assert.equal(writes(), startWrites);
    const idle = await poll(tag);
    assert.equal(idle.status, 304);
    assert.equal(await idle.text(), "");
    assert.equal(idle.headers.get("etag"), tag);
    store.update(state => { state.tasks[task.id].title = "后台更新"; });
    const changed = await poll(tag);
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).tasks[0].title, "后台更新");
    const nextTag = changed.headers.get("etag");
    assert.notEqual(nextTag, tag);
    assert.equal((await poll(nextTag)).status, 304);
    assert.equal(initial.tasks[0].report.summary, "源码交接材料已整理。");
    assert.equal((await post("/api/chat", { text: "查看当前任务" })).status, 202);
    assert.equal((await post("/api/chat", { text: "重叠请求" })).status, 409);
    while ((await state()).busy && Date.now() < deadline) await delay(50);
    const reply = await poll(nextTag);
    assert.equal(reply.status, 200);
    const finished = await reply.json();
    assert.equal(finished.busy, false);
    assert.ok(finished.messages.some(message => message.text === "查看当前任务"));
    assert.match(finished.messages.at(-1).text, /任务已查看/);
    assert.equal(finished.messages.filter(message => message.text.includes("正在查看")).length, 0);
    assert.equal((await post("/api/tasks/control", { action: "accept", id: task.id, value: "验收记录完整" })).status, 200);
    assert.equal(store.read().tasks[task.id].status, "done");
    const accepted = await poll(reply.headers.get("etag"));
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).tasks[0].accepted.note, "验收记录完整");
    const saved=store.read();
    const change=(action,expectedFocus)=>post("/api/tasks/control",{id:task.id,action,expectedFocus});
    assert.equal((await change("unfocus",null)).status,409);
    assert.deepEqual(store.read(),saved);
    assert.equal((await change("unfocus",task.id)).status,200);
    assert.deepEqual(store.read(),{...saved,focus:null});
    assert.equal((await change("focus",task.id)).status,409);
    assert.equal((await post("/api/chat",{text:"过期消息",expectedFocus:task.id})).status,409);
    assert.equal((await change("focus",null)).status,200);
    assert.deepEqual(store.read(),saved);
  } finally {
    await app?.close();
    store.close();
    assert.match(relative(scratch, home), /^pi-web-test-[a-z0-9]+$/i);
    rmSync(home, { recursive: true, force: true });
  }
});

test('public pending requirement count uses full server notes rather than the eight displayed notes', () => {
  const task = { id: 'many-notes', workflowVersion: 2, status: 'ready', workspace: { cwd: '/project' }, evidence: [],
    notes: Array.from({ length: 12 }, (_, i) => '要求' + i), report: { notesDelivered: 10, summary: '本轮结果' } };
  const shown = publicTask(task); assert.equal(shown.notes.length, 8); assert.equal(shown.pendingNoteCount, 2);
});

test("isolated tasks expose the original project name alongside their execution directory", () => {
  const task = { id: "one", status: "queued", evidence: [], workspace: { root: "/repo/EGERIA", cwd: "/worktrees/internal-id", isolated: true } };
  assert.equal(publicTask(task).workspace.projectName, "EGERIA");
  assert.equal(publicTask(task).workspace.cwd, task.workspace.cwd);
});
