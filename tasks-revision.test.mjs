import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TaskStore, reviewToken } from "./store.mjs";
import { promptFor, workerReport } from "./prompt.mjs";

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "pi-task-revisions-"));
  const project = join(base, "project"); mkdirSync(project);
  const directory = join(base, "workbench"), store = new TaskStore(directory);
  // Windows keeps an open SQLite file inside its delete guard, so every client of this
  // directory must close before the directory goes; a handle the OS has not released yet
  // is retried instead of failing the test that already passed.
  const clients = [store];
  t.after(() => {
    for (const client of clients) client.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const client = new TaskStore(directory); clients.push(client); return client; };
  const workspace = { cwd: project, root: project, project, branch: null, commit: null, isolated: false };
  const input = overrides => ({ title: "核对材料", objective: "阅读指定资料并交回摘要", mode: "read", workspace,
    acceptance: ["摘要标明来源"], checks: [], steps: ["读取资料", "整理摘要"], constraints: ["不改资料"],
    deliverables: ["中文摘要"], unresolved: [], selectedSkills: [], ...overrides });
  const publish = overrides => {
    const draft = store.createDraft(input(overrides));
    return store.publishDraft(draft.id, draft.revision, { source: "web" });
  };
  return { base, directory, store, open, workspace, input, publish };
}

test("ordered steps survive save, publication and worker handoff including repeated measurements", t=>{
  const {store,input}=fixture(t);
  const steps=["测量温度","等待一分钟","测量温度"];
  const draft=store.createDraft(input({steps}));
  const saved=store.updateDraft(draft.id,1,{title:"温度变化"});
  const published=store.publishDraft(saved.id,saved.revision,{source:"web"});
  const spec=JSON.parse(promptFor(published,published.workspace.cwd).split("当前有效任务规格：\n").at(-1));
  assert.deepEqual(spec.steps,steps.map((action,i)=>({id:"S"+(i+1),action})));
});

test("dispatch and resume affect only the chosen task while discussion stays elsewhere or global", t => {
  const {store,input,open}=fixture(t);
  const draft=store.createDraft(input());
  const other=store.createDraft(input({title:"另一个项目"}));
  const viewer=open();
  const published=store.publishDraft(draft.id,draft.revision,{source:"web"});
  assert.equal(viewer.read().focus,other.id);
  assert.equal(published.status,"queued");
  store.control("pause",draft.id);
  assert.equal(viewer.read().focus,other.id);
  viewer.control("unfocus",other.id);
  const resumed=store.control("resume",draft.id);
  assert.equal(resumed.status,"queued");
  assert.equal(viewer.read().focus,null);
  assert.deepEqual(viewer.read().tasks[other.id],other);
  viewer.control("focus",other.id);
  assert.deepEqual(store.control("resume",draft.id),resumed);
  assert.equal(viewer.read().focus,other.id);
});

test("a late draft cannot displace a newer discussion choice", t => {
  const {store,input,open}=fixture(t), viewer=open();
  const first=store.createDraft(input(),{expectedFocus:null});
  assert.equal(store.read().focus,first.id);
  viewer.control("unfocus",first.id);
  const late=store.createDraft(input({title:"迟到的草稿"}),{expectedFocus:first.id});
  assert.equal(store.read().focus,null);
  assert.equal(viewer.read().tasks[late.id].status,"draft");
  viewer.control("focus",first.id);
  store.createDraft(input({title:"来自旧全局轮次"}),{expectedFocus:null});
  assert.equal(viewer.read().focus,first.id);
});

test("task visibility persists independently of review and reopens on a changed task", async t => {
  const { store, open, input } = fixture(t);
  const { visibilityVersion, isTaskHidden } = await import("./store.mjs");
  const draft = store.createDraft(input());
  const version = visibilityVersion(draft), review = reviewToken(draft);
  const hidden = store.setVisibility(draft.id, true, version);
  assert.equal(reviewToken(hidden), review);
  assert.equal(hidden.updatedAt, draft.updatedAt);
  const reopened = open();
  assert.ok(isTaskHidden(reopened.read().tasks[draft.id]));
  assert.equal(reopened.read().focus, draft.id);
  assert.equal(isTaskHidden(store.setVisibility(draft.id, false, version)), false);
  store.setVisibility(draft.id, true, version);
  const changed = store.updateDraft(draft.id, 1, { objective:"新的讨论内容" });
  assert.equal(isTaskHidden(changed), false);
  assert.throws(() => store.setVisibility(draft.id, true, version));
  const queued = store.publishDraft(draft.id, changed.revision, { source:"web" });
  assert.throws(() => store.setVisibility(draft.id, true, visibilityVersion(queued)));
  const running = store.reserve();
  store.finish(draft.id, running.run.id, { outcome:"blocked", stopUnconfirmed:true });
  const held = store.read().tasks[draft.id];
  assert.throws(() => store.setVisibility(draft.id, true, visibilityVersion(held)));
  assert.equal(store.reserve(), undefined);
});

test("incomplete drafts save without execution or invented requirements", t => {
  const { store, input } = fixture(t);
  const draft = store.createDraft(input({ objective: "", acceptance: [], steps: [], deliverables: [], unresolved: ["材料范围待讨论"] }));
  assert.equal(draft.status, "draft"); assert.equal(draft.revision, 1);
  assert.equal(draft.needsReview, true); assert.equal(draft.run, null);
  assert.equal(store.reserve(), undefined);
  assert.throws(() => store.control("resume", draft.id), /草稿/);
  assert.throws(() => store.control("note", draft.id, "追加"), /编辑当前草稿/);
  assert.throws(() => store.publishDraft(draft.id, 1, { source: "web" }));
  assert.equal(store.read().tasks[draft.id].status, "draft");
  assert.throws(() => store.createDraft(input({ title: "只读命令", checks: ["node check.mjs"] })), /只读/);
});

test("publication requires real route context, current revision, complete specification and no unresolved decisions", t => {
  const { store, input } = fixture(t);
  const draft = store.createDraft(input({ unresolved: ["输出位置待确认"] }));
  assert.throws(() => store.publishDraft(draft.id, 1, { authorized: true }), /工作台/);
  assert.throws(() => store.publishDraft(draft.id, 1, { source: "web" }), /讨论/);
  const updated = store.updateDraft(draft.id, 1, { unresolved: [] });
  assert.equal(updated.revision, 2); assert.equal(updated.objective, draft.objective);
  assert.throws(() => store.updateDraft(draft.id, 1, { title: "旧页面覆盖" }), /已经更新/);
  assert.throws(() => store.publishDraft(draft.id, 1, { source: "web" }), /版本/);
  assert.equal(store.read().tasks[draft.id].title, draft.title);
  const first = store.publishDraft(draft.id, 2, { source: "web" });
  const second = store.publishDraft(draft.id, 2, { source: "web" });
  assert.equal(first.id, second.id); assert.equal(first.publication.at, second.publication.at);
  assert.equal(Object.keys(store.read().tasks).length, 1);
  assert.throws(() => store.updateDraft(draft.id, 2, { title: "已发布修改" }), /尚未发布/);
  assert.equal(store.read().version, 1);
});

test("two database clients cannot overwrite a newer draft or reserve duplicate runs", t => {
  const f = fixture(t); const second = f.open();
  const draft = f.store.createDraft(f.input());
  const observed = second.read().tasks[draft.id];
  f.store.updateDraft(draft.id, 1, { steps: ["已讨论的新步骤"] });
  assert.throws(() => second.updateDraft(draft.id, observed.revision, { steps: ["旧页面步骤"] }), /已经更新/);
  f.store.publishDraft(draft.id, 2, { source: "web" });
  const repeated = second.publishDraft(draft.id, 2, { source: "web" });
  assert.equal(repeated.status, "queued");
  const run = second.reserve(); assert.equal(run.run.specRevision, 2);
  assert.equal(f.store.reserve(), undefined);
  assert.equal(Object.keys(f.store.read().tasks).length, 1);
});

test("draft writers do not allocate worktrees; only a publishing conflicting writer is isolated", t => {
  const { store, input, workspace, directory } = fixture(t);
  const write = { mode: "write", workspace: { ...workspace, branch: "main", commit: "abc" } };
  const first = store.createDraft(input({ ...write, title: "第一个草稿" }));
  const second = store.createDraft(input({ ...write, title: "第二个草稿" }));
  assert.equal(first.workspace.isolated, false); assert.equal(second.workspace.isolated, false);
  const published = store.publishDraft(second.id, 1, { source: "web" });
  assert.equal(published.workspace.cwd, workspace.cwd);
  const other = store.publishDraft(first.id, 1, { source: "web" });
  assert.equal(other.workspace.isolated, true);
  assert.equal(other.workspace.cwd, join(directory, "worktrees", first.id));
  assert.equal(other.workspace.branch, "HEAD (detached)");
});

test("a new run archives the old report, binds its specification and ignores late events from an older run", t => {
  const { store, publish } = fixture(t);
  const draft = publish(); const first = store.reserve();
  store.finish(draft.id, first.run.id, { outcome: "blocked", summary: "第一轮失败", next: "核对后再继续" });
  assert.equal(store.read().tasks[draft.id].report.runId, first.run.id);
  store.control("resume", draft.id);
  const second = store.reserve();
  assert.notEqual(first.run.id, second.run.id); assert.equal(second.report, null);
  assert.equal(second.reportHistory[0].summary, "第一轮失败");
  assert.equal(second.resumeCheckpoint.summary, "第一轮失败");
  assert.equal(second.run.specRevision, 1);
  assert.equal(store.finish(draft.id, first.run.id, { outcome: "complete", summary: "过时结果" }), false);
  assert.equal(store.progress(draft.id, first.run.id, { activity: "过时活动" }), false);
  assert.equal(store.read().tasks[draft.id].report, null);
});

test("model completion and successful checks submit for review; explicit acceptance completes the new workflow", t => {
  const { store, publish, workspace } = fixture(t);
  const task = publish({ mode: "write", workspace: { ...workspace, branch: "main", commit: "abc" }, checks: ["node check.mjs"] });
  const run = store.reserve();
  store.progress(task.id, run.run.id, { check: "node check.mjs" });
  store.finish(task.id, run.run.id, { outcome: "complete", summary: "完成指定步骤" });
  const ready = store.read().tasks[task.id];
  assert.equal(ready.status, "ready"); assert.equal(ready.report.reviewStatus, "pending");
  const accepted = store.control("accept", task.id, "我已核对摘要和来源");
  assert.equal(accepted.status, "done"); assert.equal(accepted.report.reviewStatus, "accepted");
});

test("decision results and uncertain process stops cannot be accepted or silently resumed", t => {
  const { store, publish } = fixture(t);
  const first = publish(); const run = store.reserve();
  store.finish(first.id, run.run.id, { outcome: "decision", summary: "需要决定输出位置" });
  assert.throws(() => store.control("accept", first.id, "确认"), /待决定/);
  store.control("resume", first.id); const second = store.reserve();
  store.finish(first.id, second.run.id, { outcome: "blocked", summary: "停止未确认", stopUnconfirmed: true });
  assert.throws(() => store.control("resume", first.id), /尚未确认停止/);
  publish({ title: "等待执行的任务" });
  assert.equal(store.reserve(), undefined);
});

test("worker death with a recorded child retains the execution hold after database reopen", t => {
  const f = fixture(t); const task = f.publish(); const run = f.store.reserve();
  f.store.claim(task.id, run.run.id, 12567);
  f.store.processState(task.id, run.run.id, { piPid: 12568 });
  f.store.reconcile(() => false);
  const blocked = f.store.read().tasks[task.id];
  assert.equal(blocked.status, "blocked"); assert.equal(blocked.run.stopUnconfirmed, true);
  const reopened = f.open();
  assert.equal(reopened.read().tasks[task.id].run.stopUnconfirmed, true);
});

test("recording a second skill preserves the first skill's observed reading time", t => {
  const { store, publish } = fixture(t); const task = publish(); const run = store.reserve();
  const first = { id: "a", name: "a", path: "/a/SKILL.md", at: 100, read: { complete: false, version: "unverified" } };
  const second = { id: "b", name: "b", path: "/b/SKILL.md", at: 200, read: { complete: false, version: "unverified" } };
  store.processState(task.id, run.run.id, { skillsLoaded: [first] });
  store.processState(task.id, run.run.id, { skillsLoaded: [first, second] });
  assert.deepEqual(store.read().tasks[task.id].run.skillsLoaded.map(item => item.at), [100, 200]);
});

test("legacy queued task records continue to reserve without a database migration", t => {
  const { store, input } = fixture(t);
  const task = store.create(input()); assert.equal(task.status, "queued");
  const run = store.reserve(); assert.equal(run.id, task.id);
  store.finish(task.id, run.run.id, { outcome: "ready", summary: "旧任务已提交" });
  assert.equal(store.read().tasks[task.id].status, "ready"); assert.equal(store.read().version, 1);
});

test("the frontend refuses to start while an installation holds its local update lock", t => {
  const { store, directory } = fixture(t);
  const updateDir = join(directory, "updates", "PI-WB-002"); mkdirSync(updateDir, { recursive: true });
  const lock = join(updateDir, "install.lock"); writeFileSync(lock, "installer");
  assert.throws(() => store.claimFrontend(process.pid, "web"), /正在更新工作台/);
  assert.equal(store.db.prepare("SELECT pid FROM frontend WHERE id=1").get(), undefined);
  rmSync(lock); store.claimFrontend(process.pid, "web"); store.releaseFrontend(process.pid);
});

test("worker input pins selected skills for on-demand reading without injecting their bodies", () => {
  const skill = { id: "existing", path: "/skills/existing/SKILL.md", hash: "a".repeat(64), name: "existing", instructions: "ONLY_THIS_SKILL_BODY" };
  const task = { id: "task", revision: 2, title: "执行已讨论规格", objective: "当前目标", workspace: { branch: "main" }, mode: "write",
    steps: ["第一步", "第二步"], constraints: ["指定范围"], deliverables: ["结果.md"], acceptance: ["内容准确"], checks: ["node check.mjs"],
    notes: [], evidence: [], run: { specRevision: 2 }, reportHistory: [{ summary: "STALE_REPORT_BODY" }],
    resumeCheckpoint: { summary: "已完成读取", next: "整理结果", artifacts: [], outcome: "blocked", privateData: "UNNECESSARY_CHECKPOINT_DATA" } };
  const text = promptFor(task, "/project", { skills: [skill] });
  assert.ok(text.includes(skill.path)); assert.ok(text.includes(skill.hash));
  assert.ok(!text.includes(skill.instructions));
  assert.match(text, /AC-01/); assert.match(text, /"S1"/); assert.match(text, /"specRevision": 2/);
  assert.doesNotMatch(text, /STALE_REPORT_BODY|UNNECESSARY_CHECKPOINT_DATA/);
  assert.match(text, /NOT_RUN/); assert.match(text, /不要自行宣布审核通过/);
});

test("a final fenced report after commentary is parsed as a submission rather than raw JSON prose", () => {
  const report = { outcome: "complete", summary: "已读取三行数据并给出摘要", next: "请检查数值", artifacts: [],
    checks: [{ id: "AC-01", status: "PASS", evidence: "sample.txt 第 1-3 行" }], limitations: [] };
  const text = '已核对输入。示例：\n\n```js\nconsole.log("sample");\n```\n\n下面是提交结果。\n\n```json\n' + JSON.stringify(report, null, 2) + '\n```';
  const parsed = workerReport(text);
  assert.equal(parsed.summary, report.summary); assert.equal(parsed.outcome, "ready");
  assert.equal(parsed.reportedChecks[0].id, "AC-01"); assert.deepEqual(parsed.limitations, []);
  assert.ok(workerReport('```json\n{"summary":"missing outcome"}\n```').limitations.length);
});

test("report parsing never lets model complete mean user accepted", () => {
  const parsed = workerReport('```json\n{"outcome":"complete","summary":"已完成","checks":[{"id":"AC-01","status":"PASS","evidence":"结果.md"},{"id":"bad","status":"MAYBE"}]}\n```');
  assert.equal(parsed.outcome, "ready"); assert.equal(parsed.reportedChecks.length, 1);
  assert.equal(parsed.reportedChecks[0].status, "PASS");
  const fallback = workerReport("普通回答");
  assert.equal(fallback.outcome, "ready"); assert.ok(fallback.limitations.length);
});

test('review version is checked atomically against new evidence and pending requirements', t => {
  const f = fixture(t), other = f.open(), task = f.publish(), firstRun = f.store.reserve();
  f.store.finish(task.id, firstRun.run.id, { outcome: 'complete', summary: '旧报告', artifacts: [] });
  const old = reviewToken(other.read().tasks[task.id]);
  f.store.control('focus', task.id);
  assert.equal(reviewToken(f.store.read().tasks[task.id]), old, 'focus changes do not expire a review');
  f.store.control('resume', task.id); const secondRun = f.store.reserve();
  f.store.finish(task.id, secondRun.run.id, { outcome: 'complete', summary: '新报告', artifacts: [] });
  assert.throws(() => other.control('accept', task.id, '通过', { expectedReview: old, clientActionId: 'review-old-accept' }), /已经更新/);
  assert.throws(() => other.control('note', task.id, '旧报告的修改要求', { expectedReview: old, clientActionId: 'review-old-note' }), /已经更新/);
  assert.equal(f.store.read().tasks[task.id].status, 'ready'); assert.equal(f.store.read().tasks[task.id].notes.length, 0);
  const current = reviewToken(other.read().tasks[task.id]);
  f.store.control('note', task.id, '新要求');
  assert.throws(() => other.control('accept', task.id, '通过', { expectedReview: current }), /已经更新/);
  const afterNote = reviewToken(other.read().tasks[task.id]);
  assert.throws(() => other.control('accept', task.id, '通过', { expectedReview: afterNote }), /补充指令/);
  assert.equal(f.store.read().tasks[task.id].status, 'ready');
});

test('task action receipts survive another client and deduplicate acknowledgement-loss retries', t => {
  const f = fixture(t), task = f.publish(), run = f.store.reserve();
  f.store.finish(task.id, run.run.id, { outcome: 'complete', summary: '待审报告' });
  const token = reviewToken(f.store.read().tasks[task.id]);
  const options = { expectedReview: token, clientActionId: 'review-note-retry-0001' };
  f.store.control('note', task.id, '人工审核：需要修改。\n- 缺少验证或证据', options);
  const other = f.open(); const repeated = other.control('note', task.id, '人工审核：需要修改。\n- 缺少验证或证据', options);
  assert.equal(repeated.notes.length, 1); assert.equal(repeated.status, 'ready');
  assert.throws(() => other.control('note', task.id, '不同内容', options), /同一操作编号/);
  assert.equal(f.store.read().tasks[task.id].notes.length, 1);
  const ordinary = { clientActionId: 'plain-note-retry-0001' };
  f.store.control('note', task.id, '一般补充', ordinary);
  for (let index = 0; index < 70; index++) f.store.control('note', task.id, '后续要求' + index, { clientActionId: 'later-note-' + String(index).padStart(8, '0') });
  other.control('note', task.id, '一般补充', ordinary);
  assert.equal(f.store.read().tasks[task.id].notes.filter(note => note === '一般补充').length, 1, 'old receipts are not evicted into unsafe duplicate writes');
});

test('review guards preserve stop holds and explicit acceptance, with compatible legacy callers', t => {
  const f = fixture(t), task = f.publish(), run = f.store.reserve();
  f.store.finish(task.id, run.run.id, { outcome: 'complete', summary: '待审报告' });
  const token = reviewToken(f.store.read().tasks[task.id]);
  f.store.update(state => { state.tasks[task.id].run.stopUnconfirmed = true; });
  assert.throws(() => f.store.control('note', task.id, '需要修改', { expectedReview: token }), /尚未确认停止/);
  assert.throws(() => f.store.control('accept', task.id, '通过', { expectedReview: token }), /尚未确认停止/);
  assert.equal(f.store.reserve(), undefined);
  f.store.update(state => { state.tasks[task.id].run.stopUnconfirmed = false; });
  const latest = reviewToken(f.store.read().tasks[task.id]);
  const options = { expectedReview: latest, clientActionId: 'review-accept-0001' };
  assert.throws(() => f.store.control('accept', task.id, '人工审核：通过并结项。', options), /记录仍然通过的理由/);
  const reason = '已独立核对原始资料并确认验收条件。';
  assert.equal(f.store.control('accept', task.id, reason, options).status, 'done');
  assert.equal(f.store.control('accept', task.id, reason, options).status, 'done');
  assert.equal(f.store.read().tasks[task.id].accepted.note, reason);
  assert.throws(() => f.store.control('focus', task.id, null, { expectedReview: latest }), /审核版本无效/);
});

test("the review names precisely which final verification receipts are missing", t => {
  const { publish, store } = fixture(t);
  const checks = ["node first.mjs", "node second.mjs"];
  const draft = publish({ mode: "write", checks });
  const { run } = store.reserve();
  store.progress(draft.id, run.id, { check: checks[0] });
  store.progress(draft.id, run.id, { invalidate: true });
  store.progress(draft.id, run.id, { check: checks[0] + " && echo OK" });
  store.progress(draft.id, run.id, { check: checks[1] });
  store.finish(draft.id, run.id, { outcome: "ready", reportedChecks: [{ id: "AC-01", status: "PASS" }] });
  const result = store.read().tasks[draft.id];
  assert.equal(result.status, "ready");
  assert.deepEqual(result.report.limitations, ["缺少本轮最后一次改动后按原命令成功执行的回执：" + checks[0]]);
});

test("a later failed check revokes success and is archived with its run", t => {
  const { publish, store } = fixture(t);
  const check = "node check.mjs", task = publish({mode:"write", checks:[check]});
  const {run} = store.reserve();
  store.progress(task.id, run.id, {check});
  store.progress(task.id, run.id, {check, passed:false});
  store.finish(task.id, run.id, {outcome:"ready"});
  const result = store.read().tasks[task.id];
  assert.equal(result.report.limitations.length, 1);
  assert.deepEqual(result.evidence.map(e => [e.passed, Boolean(e.superseded)]), [[true,true],[false,false]]);
  store.control("resume", task.id);
  const next = store.reserve();
  assert.equal(next.reportHistory.at(-1).runId, run.id);
  assert.equal(next.evidence.findLast(item => item.runId === run.id).passed, false);
});
