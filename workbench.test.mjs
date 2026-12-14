import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TaskStore, visibilityVersion } from "./store.mjs";
import { inspectWorkspace, prepareWorkspace } from "./workspace.mjs";
import { taskRecall } from "./task-recall.mjs";
import { readHistory } from "./history.mjs";
import { workerReport } from "./worker.mjs";
import { codeCheck, fixtureResponse } from "./test/fixture-provider.mjs";

const scratch = tmpdir();
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture(t) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pi-workbench-test-"));
  const store = new TaskStore(join(dir, "state"));
  t.after(() => {
    store.close();
    assert.match(relative(scratch, dir), /^pi-workbench-test-[a-z0-9]+$/i);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { dir, store };
}

function repository(parent, name) {
  const dir = join(parent, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "fixture");
  writeFileSync(join(dir, "evidence.md"), "fixture evidence");
  git(dir, "add", "evidence.md");
  git(dir, "-c", "user.name=Workbench Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  return dir;
}

const taskInput = (title, cwd, mode = "read") => ({
  title, workspace: inspectWorkspace(cwd, mode), mode,
  objective: "Complete the assigned task in this project.", acceptance: ["Record the evidence."],
  checks: mode === "write" ? ["npm test"] : [],
});

test("looking up projects is read-only and changing focus does not manufacture progress", t => {
  const {dir,store} = fixture(t);
  const roots = ["one","two","unrelated"].map(name => {
    const cwd = join(dir,name,"docs");
    mkdirSync(cwd,{recursive:true});
    return cwd;
  });
  const projectId = store.projects.save({name:"研究组",goal:"对齐预测时间",directories:roots.slice(0,2)});
  const other = store.projects.save({name:"出版组",goal:"其他目标",directories:[roots[2]]});
  const [a,b,c] = roots.map(cwd => store.createDraft(taskInput("共同标题",cwd)));
  store.update(s => {
    s.tasks[a.id].updatedAt=1234;
    s.tasks[b.id].unresolved=["选哪份数据？"];
  });
  store.control("focus",a.id);
  const snapshot = store.read();
  assert.equal(snapshot.tasks[a.id].updatedAt,1234);
  const recall = taskRecall(store,snapshot,a.id);
  const defaults = recall.find();
  assert.deepEqual(defaults.tasks.map(t=>t.id),[a.id]);
  assert.equal(defaults.scope,"workspace");
  assert.ok(!JSON.stringify(recall.discussion()).includes(roots[2].replaceAll("\\","\\\\")));
  const foreign = recall.discussion("请查看出版组的进度");
  assert.deepEqual(foreign, {focused:null,active:[],lookup:{id:other,name:"出版组"}});
  assert.equal(recall.discussion("对照研究组和出版组").lookup, undefined);
  assert.equal(recall.discussion("整理研究组的资料").focused.id,a.id);
  const linked = recall.find({projectId});
  assert.equal(linked.project.goal,"对齐预测时间");
  assert.deepEqual(linked.tasks.map(t=>t.id),[b.id,a.id]);
  assert.equal(linked.tasks[0].attention,"选哪份数据？");
  assert.equal(recall.find({allProjects:true,query:"共同标题"}).total,3);
  assert.deepEqual(recall.find({allProjects:true,query:"出版组"}).tasks.map(t=>t.id),[c.id]);
  assert.equal(recall.find({projectId:other,query:"docs"}).total,1);
  assert.throws(()=>recall.find({projectId:"unknown"}));
  assert.throws(()=>recall.find({allProjects:true,projectId}));
  assert.deepEqual(store.read(),snapshot);
});

test("desk sections page independently and keep dispatch order separate from review order", t=>{
  const {dir,store}=fixture(t);
  const workspace={cwd:dir,root:dir,project:dir};
  const state={tasks:{},dispatch:{paused:true,version:1}};
  function add(id,status,priority=0,fields={}) {
    state.tasks[id]={id,title:id,status,workspace,priority,createdAt:1,updatedAt:1,...fields};
  }
  for(let i=0;i<23;i++) add("review-"+i,"ready",0,{report:{summary:"独立成果正文",artifacts:[]}});
  add("finished","done",0,{report:{summary:"历史成果正文",reviewStatus:"accepted"}});
  add("working","running",-1);
  add("local","queued",1,{run:{id:"previous-run"},activity:"上轮进度"});
  add("other","queued",3,{workspace:{cwd:"different",project:"different"}});
  const recall=taskRecall(store,state,"local");
  assert.ok(recall.find().tasks.every(task=>task.status==="ready"));
  const local=recall.find({section:"queue"});
  assert.deepEqual(local.tasks.map(t=>[t.id,t.globalPosition]),[["working",undefined],["local",2]]);
  assert.equal(local.nextOffset,null);
  assert.equal(local.total,2);
  assert.deepEqual(local.execution,{running:1,queued:1,globalDispatch:"已暂停",waitingFor:"全局派发已暂停"});
  assert.doesNotMatch(JSON.stringify(local),/different|独立成果正文|previous-run|上轮进度/);
  assert.doesNotMatch(JSON.stringify(recall.discussion()),/previous-run|上轮进度/);
  const all=recall.find({section:"queue",allProjects:true});
  assert.deepEqual(all.tasks.map(t=>t.id),["working","other","local"]);
  assert.equal(all.execution.queued,2);
  const attention=recall.find({section:"attention"});
  assert.equal(attention.total,23);
  assert.equal(attention.nextOffset,20);
  assert.equal(recall.find({section:"attention",offset:20}).tasks.length,3);
  assert.doesNotMatch(JSON.stringify(attention),/独立成果正文/);
  const done=recall.find({section:"done"});
  assert.equal(done.tasks[0].review,"已通过人工审核");
  assert.doesNotMatch(JSON.stringify(done),/历史成果正文/);
  assert.throws(()=>recall.find({section:"unknown"}));
  state.dispatch.paused=false;
  assert.equal(taskRecall(store,state,"local","unavailable").find({section:"queue"}).execution.waitingFor,"等待模型服务恢复");
});

test("recall pages preserve global queue position, review state and hidden boundaries", t => {
  const {dir,store} = fixture(t);
  const workspace = {cwd:dir,root:dir,project:dir,branch:null,commit:null};
  const state = {tasks:{}};
  for (let i = 0; i < 26; i++) {
    const id = "task-" + i;
    state.tasks[id] = {id,title:id,status:"queued",workspace,priority:25-i,updatedAt:i,createdAt:i};
  }
  state.tasks["task-0"].report={next:"过期建议",summary:"旧回报"};
  const held = {...state.tasks["task-1"],status:"blocked",run:{stopUnconfirmed:true}};
  held.workspace = {...workspace, project:"other"};
  state.tasks["task-1"] = held;
  const ready = state.tasks["task-2"];
  ready.status = "ready";
  ready.report = {summary:"等待核对",artifacts:[]};
  const hidden = state.tasks["task-3"];
  hidden.status = "done";
  hidden.hiddenAtVersion = visibilityVersion(hidden);
  const recall = taskRecall(store,state,"task-0");
  const first = recall.find(), second = recall.find({offset:first.nextOffset});
  assert.deepEqual(first.counts,{needsAttention:1,active:23,done:0});
  assert.equal(first.tasks[0].result,"等待核对");
  assert.equal(first.nextOffset,20);
  assert.equal(second.nextOffset,null);
  const ids = new Set([...first.tasks,...second.tasks].map(t=>t.id));
  assert.equal(ids.size,24);
  assert.ok(!ids.has(hidden.id) && !ids.has(held.id));
  assert.equal(recall.discussion().focused.next,undefined);
  assert.doesNotMatch(JSON.stringify(recall.discussion()),/runId/);
  assert.match(recall.discussion().focused.attention,/全局队列第 1 位.*等待停止确认/);
  assert.equal(recall.find({allProjects:true}).tasks[0].stopUnconfirmed,true);
});

test("the web and terminal cannot write to the same workbench conversation simultaneously", (t) => {
  const { store } = fixture(t);
  store.claimFrontend(process.pid, "web");
  assert.throws(() => store.claimFrontend(process.pid, "terminal"), /网页入口正在使用/);
  store.releaseFrontend(process.pid);
  assert.doesNotThrow(() => store.claimFrontend(process.pid, "terminal"));
});

test("SampleCode and paper tasks share an entry and keep focus separate from the single running task", (t) => {
  const { dir, store } = fixture(t);
  const code = store.create(taskInput("SampleCode source optimization", repository(dir, "sample-code"), "write"));
  const running = store.reserve();
  assert.equal(running.id, code.id);
  assert.equal(store.claim(code.id, running.run.id, process.pid), true);
  const paper = store.create(taskInput("SamplePaper paper evidence", repository(dir, "paper")));
  assert.equal(store.read().focus, paper.id);
  assert.equal(store.reserve(), undefined);

  const reopened = new TaskStore(store.directory);
  try {
    assert.equal(reopened.read().focus, paper.id);
    assert.equal(reopened.read().tasks[code.id].status, "running");
    assert.equal(reopened.reserve(), undefined);
    reopened.progress(code.id, running.run.id, { check: "npm test", activity: "Verified tests" });
    reopened.finish(code.id, running.run.id, { outcome: "complete", summary: "Tests passed.", next: "" });
    assert.equal(store.read().tasks[code.id].status, "done");
    assert.equal(reopened.reserve().id, paper.id);
  } finally {
    reopened.close();
  }
});

test("a later change invalidates verification from before that change", (t) => {
  const { dir, store } = fixture(t);
  const task = store.create(taskInput("SampleCode", repository(dir, "sample-code"), "write"));
  const run = store.reserve().run.id;
  store.progress(task.id, run, { check: "npm test" });
  store.progress(task.id, run, { invalidate: true, activity: "Pi tool: edit" });
  store.finish(task.id, run, { outcome: "complete", summary: "Claimed completion after editing." });
  assert.equal(store.read().tasks[task.id].status, "ready");
});

test("interrupted work keeps its workspace and recorded evidence and waits for an explicit resume", (t) => {
  const { dir, store } = fixture(t);
  const task = store.create(taskInput("SampleCode", repository(dir, "sample-code"), "write"));
  const first = store.reserve();
  store.claim(task.id, first.run.id, process.pid);
  store.progress(task.id, first.run.id, { check: "npm test", activity: "Verified tests" });
  store.reconcile(() => false);
  const interrupted = store.read().tasks[task.id];
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.evidence[0].command, "npm test");
  assert.equal(store.reserve(), undefined);
  store.control("resume", task.id);
  const second = store.reserve();
  assert.equal(second.workspace.cwd, task.workspace.cwd);
  assert.notEqual(second.run.id, first.run.id);
  assert.equal(store.finish(task.id, first.run.id, { outcome: "complete" }), false);
  store.finish(task.id, second.run.id, { outcome: "complete", summary: "Claim without fresh evidence." });
  assert.equal(store.read().tasks[task.id].status, "ready");
});

test("a second writer gets a separate worktree and keeps it on resume", (t) => {
  const { dir, store } = fixture(t);
  const cwd = repository(dir, "sample-code");
  const first = store.create(taskInput("Current SampleCode changes", cwd, "write"));
  const second = store.create(taskInput("Independent SampleCode changes", cwd, "write"));
  assert.equal(first.workspace.cwd, realpathSync(cwd));
  assert.notEqual(second.workspace.cwd, first.workspace.cwd);
  assert.equal(prepareWorkspace(second.workspace), realpathSync(second.workspace.cwd));
  assert.equal(prepareWorkspace(second.workspace), realpathSync(second.workspace.cwd));
  assert.equal(git(cwd, "branch", "--show-current"), "fixture");
  assert.equal(git(cwd, "status", "--porcelain"), "");
});

test("pause holds the slot until worker exit and resuming uses current instructions", (t) => {
  const { dir, store } = fixture(t);
  const cwd = repository(dir, "project");
  const task = store.create(taskInput("SampleCode", cwd, "write"));
  const other = store.create(taskInput("Paper review", cwd));
  const first = store.reserve();
  store.claim(task.id, first.run.id, process.pid);
  store.control("note", task.id, "Keep the current evaluation split.");
  store.control("pause", task.id);
  assert.equal(store.read().tasks[task.id].run.stopRequested, true);
  assert.equal(store.reserve(), undefined);
  store.finish(task.id, first.run.id, { outcome: "interrupted" });
  assert.equal(store.read().tasks[task.id].status, "paused");
  store.control("priority", task.id, 10);
  store.control("resume", task.id);
  const next = store.reserve();
  assert.equal(next.id, task.id);
  assert.equal(next.notes[0], "Keep the current evaluation split.");
  assert.equal(store.read().tasks[other.id].status, "queued");
});

test("historical recall quotes the matched project with a source and excludes other projects", async (t) => {
  const { dir } = fixture(t);
  const project = repository(dir, "sample-code");
  const other = repository(dir, "other");
  const sessions = join(dir, "sessions");
  mkdirSync(sessions);
  for (const [cwd, decision] of [[project, "SampleCode acceptance for this project"], [other, "SampleCode unrelated decision"]]) {
    const file = join(sessions, cwd === project ? "right.jsonl" : "wrong.jsonl");
    writeFileSync(file, [
      { type: "session", cwd },
      { type: "message", timestamp: "2026-11-12T00:00:00Z", message: { role: "user", content: "large".repeat(1_100_000) } },
      { type: "message", timestamp: "2026-11-12T00:01:00Z", message: { role: "user", content: decision } },
    ].map(e => JSON.stringify(e)).join("\n") + "\n");
  }
  const hits = await readHistory(sessions, inspectWorkspace(project, "read").project, "SampleCode");
  assert.equal(hits.length, 1);
  assert.match(hits[0].excerpt, /this project/);
  assert.match(hits[0].file, /right\.jsonl$/);
  assert.equal(hits[0].line, 3);
});

test("the executor accepts structured outcomes and exposes incomplete output for review", () => {
  assert.deepEqual(workerReport('{\"outcome\":\"decision\",\"summary\":\"Need an author decision.\",\"next\":\"Choose the claim.\",' +
      '\"checks\":[{\"id\":\"AC-01\",\"status\":\"PASS\",\"evidence\":\"fixture\"}],\"limitations\":[\"历史实验未复跑\"]}'), {
    outcome: "decision", summary: "Need an author decision.", next: "Choose the claim.", artifacts: [],
    reportedChecks: [{ id: "AC-01", status: "PASS", evidence: "fixture" }], limitations: ["历史实验未复跑"],
  });
  // Completion is only a submission for review, and a check the model cannot substantiate is dropped.
  const complete = workerReport('{\"outcome\":\"complete\",\"summary\":\"Verified.\",\"checks\":[{\"id\":\"AC-02\",\"status\":\"MAYBE\"}]}');
  assert.equal(complete.outcome, "ready");
  assert.deepEqual(complete.reportedChecks, []);
  const unparsed = workerReport("Everything passed, trust me.");
  assert.equal(unparsed.outcome, "ready");
  assert.match(unparsed.limitations.join(" "), /未提供可解析的结构化回报/);
});

async function waitFor(check, description, diagnostics = () => "") {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(100);
  }
  assert.fail("Timed out waiting for " + description + "\n" + diagnostics());
}

function openWorkbench(cwd, env) {
  const launcher = fileURLToPath(new URL("./launch.mjs", import.meta.url));
  const child = spawn(process.execPath, [launcher, "--rpc"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-3500); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", line => {
    try { messages.push(JSON.parse(line)); }
    catch { errors = (errors + line).slice(-3500); }
  });
  const diagnostics = () => errors + "\n" + JSON.stringify([...messages.slice(0, 3), ...messages.slice(-4)]).slice(-4500);
  const exit = once(child, "close");
  return {
    child, diagnostics, messages,
    send(command) { child.stdin.write(JSON.stringify(command) + "\n"); },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 10_000);
      try { await exit; }
      finally { clearTimeout(timer); }
    },
  };
}

test("real Pi entry and worker run SampleCode and SamplePaper fixtures through queue, close, reopen and evidence",
  { timeout: 115_000 }, async (t) => {
    const { dir, store } = fixture(t);
    const code = repository(dir, "sample-code");
    const paper = repository(dir, "paper");
    writeFileSync(join(paper, "evidence.md"), "SamplePaper fixture evidence");
    const agent = join(dir, "agent");
    const release = join(dir, "release");
    const providerErrors = [];
    const toolNames = new Set();
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/v1/chat/completions");
        let body = "";
        for await (const chunk of req) body += chunk;
        const request = JSON.parse(body);
        for (const tool of request.tools ?? []) toolNames.add(tool.function.name);
        const stream = await fixtureResponse(request, { code, paper, release });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(stream);
      } catch (error) {
        providerErrors.push(String(error));
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    mkdirSync(agent);
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { "fixture-local": {
      api: "openai-completions", apiKey: "fixture-key", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
      compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens", supportsFinishReason: true },
      models: [{ id: "workbench-test", name: "Workbench test", reasoning: false, input: ["text"],
        contextWindow: 64_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    const env = {
      ...process.env, PI_CODING_AGENT_DIR: agent, PI_WORKBENCH_HOME: store.directory,
      PI_WORKBENCH_MODEL: "fixture-local/workbench-test",
      NO_PROXY: "127.0.0.1",
    };
    const tasks = () => Object.values(store.read().tasks);
    let first;
    let second;
    try {
      first = openWorkbench(code, env);
      first.send({ id: "commands", type: "get_commands" });
      const commands = await waitFor(() => first.messages.find(item => item.id === "commands"), "workbench commands", first.diagnostics);
      assert.ok(commands.data?.commands?.some(item => item.name === "tasks"), first.diagnostics());
      first.send({ id: "code", type: "prompt", message: "Queue the SampleCode source task." });
      const draftCode = await waitFor(() => tasks().find(item => item.status === "draft" && item.title.includes("SampleCode")),
        "the SampleCode draft saved by the foreground", () => first.diagnostics() + "\n" + providerErrors.join("\n"));
      assert.ok([...toolNames].includes("workbench_create"), [...toolNames].join(","));
      assert.ok([...toolNames].every(name => !/publish/i.test(name)),
        "the foreground must not be offered a publish tool: " + [...toolNames].join(","));
      // Discussion is not work: nothing may queue or run until the user publishes the draft.
      assert.ok(!tasks().some(item => ["queued", "running"].includes(item.status)),
        JSON.stringify(tasks().map(item => [item.title, item.status])));
      store.publishDraft(draftCode.id, draftCode.revision, { source: "web" });
      assert.equal(store.read().tasks[draftCode.id].status, "queued");
      const running = await waitFor(() => tasks().find(item => item.status === "running" && item.run.pid),
        "SampleCode worker to claim its run", () => first.diagnostics() + "\n" + providerErrors.join("\n"));
      await waitFor(() => first.messages.some(item => item.type === "agent_settled"), "the first foreground turn", first.diagnostics);
      first.send({ id: "paper", type: "prompt", message: "Queue the SamplePaper paper evidence task." });
      const draftPaper = await waitFor(() => tasks().find(item => item.title.includes("SamplePaper") && item.status === "draft"),
        "the SamplePaper draft", first.diagnostics);
      assert.equal(store.read().focus, draftPaper.id);
      store.publishDraft(draftPaper.id, draftPaper.revision, { source: "web" });
      const queued = store.read().tasks[draftPaper.id];
      assert.equal(queued.status, "queued");
      assert.equal(store.read().focus, queued.id);
      await waitFor(() => first.messages.filter(item => item.type === "agent_settled").length === 2,
        "the second foreground turn", first.diagnostics);
      first.send({ id: "focus-code", type: "prompt", message: "/task-control focus " + running.id });
      await waitFor(() => store.read().focus === running.id, "focus switched without a model request", first.diagnostics);
      await first.close();
      first = undefined;
      assert.equal(store.read().tasks[running.id].run.pid, running.run.pid);
      assert.equal(store.read().tasks[running.id].status, "running");

      second = openWorkbench(paper, env);
      second.send({ id: "transcript", type: "get_messages" });
      const transcript = await waitFor(() => second.messages.find(item => item.id === "transcript"),
        "the prior conversation from a different launch directory", second.diagnostics);
      assert.ok(transcript.data?.messages?.some(item => item.role === "user"
        && JSON.stringify(item.content).includes("Queue the SampleCode source task.")),
        "the existing frontend conversation must survive a different launch directory");
      second.send({ id: "reopen", type: "prompt", message: "/tasks" });
      await waitFor(() => second.messages.some(item => item.id === "reopen" && item.success),
        "the reopened task list", second.diagnostics);
      assert.equal(store.read().focus, running.id);
      second.send({ id: "focus-paper", type: "prompt", message: "/task-control focus " + queued.id });
      await waitFor(() => store.read().focus === queued.id, "focus switched to the paper task", second.diagnostics);
      writeFileSync(release, "");
      const finishedCode = await waitFor(() => {
        const task = store.read().tasks[running.id];
        return task.status !== "running" && task;
      }, "SampleCode verification", second.diagnostics);
      assert.equal(finishedCode.status, "ready", JSON.stringify(finishedCode));
      assert.equal(finishedCode.report.reviewStatus, "pending");
      assert.deepEqual(finishedCode.report.reportedChecks,
        [{ id: "AC-01", status: "PASS", evidence: "SampleCode check passed" }]);
      assert.equal(finishedCode.evidence.at(-1).command, codeCheck);
      assert.equal(readFileSync(join(code, "evidence.md"), "utf8"), "SampleCode fixture optimized");
      // Acceptance is a human judgement with a written conclusion, like the workbench form.
      store.control("accept", running.id, "证据链与检查命令都在本次运行内记录，接受该结果。");
      assert.equal(store.read().tasks[running.id].status, "done");
      const finishedPaper = await waitFor(() => {
        const task = store.read().tasks[queued.id];
        return !["queued", "running"].includes(task.status) && task;
      }, "the paper's author decision", second.diagnostics);
      assert.equal(finishedPaper.status, "decision", JSON.stringify(finishedPaper));
      assert.match(finishedPaper.report.summary, /SamplePaper evidence/);
      assert.equal(store.read().focus, queued.id);
      // Change global focus after the web request has already been accepted.
      store.control("focus", running.id);
      assert.equal(store.bindPromptFocus("继续", running.id), true);
      store.control("focus", queued.id);
      second.send({ id: "bound-continue", type: "prompt", message: "继续" });
      const receipt = await waitFor(() => second.messages.find(item => item.id === "bound-continue"),
        "Pi input handler receipt", second.diagnostics);
      assert.equal(receipt.data?.disposition, "handled");
      assert.equal(store.takePromptFocus("继续"), undefined);
      assert.equal(store.read().tasks[queued.id].status, "decision");
      assert.equal(store.read().tasks[running.id].status, "done");
      assert.deepEqual(providerErrors, []);
    } finally {
      writeFileSync(release, "");
      await first?.close();
      await second?.close();
      if (tasks().some(item => item.status === "running")) {
        await waitFor(() => !tasks().some(item => item.status === "running"), "fixture worker shutdown");
      }
      await new Promise(resolve => server.close(resolve));
    }
  });
