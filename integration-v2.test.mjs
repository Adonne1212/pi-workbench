import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { workerReport } from "./prompt.mjs";
import { TaskStore } from "./store.mjs";
import { openWebWorkbench } from "./web.mjs";

import { createServer } from "node:http";
import { modelHealth } from "./model-health.mjs";

async function setup(baseUrl) {
  const base = mkdtempSync(join(tmpdir(), "pi-wb-v2-http-"));
  const home = join(base, "workbench"), agentDir = join(base, "agent"), directory = join(base, "project");
  mkdirSync(directory, { recursive: true }); mkdirSync(agentDir);
  const store = new TaskStore(home);
  if (baseUrl) writeFileSync(join(agentDir,"models.json"), JSON.stringify({providers:{"strata-local":{baseUrl}}}));
  const runtime = { home, agentDir, model: baseUrl ? "strata-local/example" : "fixture/model", cli: fileURLToPath(new URL("./test/fixture-rpc-v2.mjs", import.meta.url)) };
  let app = await openWebWorkbench(runtime, 0);
  const state = () => fetch(app.origin + "/api/state").then(r => r.json());
  const post = (path, body, origin = app.origin) => fetch(app.origin + path, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  async function online() {
    const deadline = Date.now() + 5000;
    while ((await state()).connection !== "online" && Date.now() < deadline) await delay(20);
    assert.equal((await state()).connection, "online");
  }
  await online();
  return { base, home, agentDir, directory, store, get app() { return app; }, state, post,
    restart: async () => {
      assert.equal((await app.close()).frontendStopped, true);
      app = await openWebWorkbench(runtime, 0);
      await online();
    },
    close: async () => { await app.close(); store.close(); rmSync(base, { recursive: true, force: true }); } };
}

test("live notes and pauses are bound to the focused run, with safe acknowledgement replay", async t => {
  const f = await setup();
  t.after(() => f.close());
  const task = f.store.create({...fields(f.directory), workspace:{cwd:f.directory,root:f.directory,project:f.directory}});
  const {run} = f.store.reserve();
  f.store.control("focus",task.id);
  const note = {id:task.id,action:"note",value:"只核对表格",expectedRun:run.id,clientActionId:"first-note"};
  const send = data => f.post("/api/tasks/control",data);
  assert.equal((await send({...note,expectedRun:"stale"})).status,409);
  assert.equal((await send(note)).status,200);
  f.store.control("unfocus",task.id);
  assert.equal((await send(note)).status,200);
  assert.equal((await send({...note,clientActionId:"other-note"})).status,409);
  assert.equal((await send({id:task.id,action:"pause",expectedRun:run.id})).status,409);
  f.store.control("focus",task.id);
  assert.equal((await send({id:task.id,action:"pause",expectedRun:run.id})).status,200);
  assert.equal((await send({...note,clientActionId:"other-note"})).status,409);
  assert.equal((await send(note)).status,200);
  assert.deepEqual(f.store.read().tasks[task.id].notes,[note.value]);
});

test("model switches use the Pi catalog, omit private fields and reject stale or cross-origin actions", async t => {
  const f = await setup();
  t.after(() => f.close());
  const catalog = () => fetch(f.app.origin + "/api/models").then(r => r.json());
  const data = await catalog();
  assert.deepEqual(data.keys, ["fixture/model", "fixture/second/path"]);
  assert.doesNotMatch(JSON.stringify(data), /never-public/);
  const next = { key: data.keys[1], expectedModel: data.current };
  const choose = "/api/models/select";
  assert.equal((await f.post(choose, next, "https://example.org")).status, 403);
  assert.equal((await f.post(choose, { ...next, key:"other/unconfigured" })).status, 409);
  assert.equal((await f.post("/api/models/test", { key:"other/unconfigured" })).status, 409);
  assert.equal((await f.post(choose, next)).status, 200);
  assert.equal((await f.state()).modelKey, next.key);
  assert.equal((await f.state()).modelResponse.status, "unknown");
  assert.equal(f.store.read().webModel, next.key);
  assert.equal(readFileSync(join(f.home, "model.txt"), "utf8").trim(), next.key);
  assert.equal((await f.post(choose, next)).status, 409);
  assert.equal((await f.post("/api/chat", { text:"private", expectedModel:data.current })).status, 409);
  assert.equal((await f.state()).messages.length, 0);
  const task = f.store.create({ ...fields(f.directory), workspace:{cwd:f.directory, root:f.directory, project:f.directory} });
  assert.equal((await f.post(choose, { key:data.current, expectedModel:next.key })).status, 409);
  assert.equal(f.store.reserve(undefined, data.current), undefined);
  assert.equal(f.store.read().tasks[task.id].status, "queued");
});

const fields = directory => ({ title: "核对项目", objective: "阅读材料并交回摘要", directory, mode: "read", acceptance: ["有来源"],
  checks: [], steps: ["阅读指定材料", "交回结果"], constraints: ["不改源文件"], deliverables: ["聊天摘要"], unresolved: [], selectedSkills: [] });

test("a queued task stays bound to its published model if the default changes at restart", async t => {
  const f = await setup();
  t.after(() => f.close());
  const draft = await (await f.post("/api/drafts/create", fields(f.directory))).json();
  const list = await fetch(f.app.origin + "/api/models").then(r => r.json());
  const selected = list.keys.find(k => k !== list.current);
  assert.ok(selected);
  assert.equal((await f.post("/api/models/select", {key:selected, expectedModel:list.current})).status,200);
  assert.equal((await f.post("/api/drafts/publish", {id:draft.id, expectedRevision:1, expectedModel:selected})).status,200);
  await f.restart(); // the fixture starts with its original configured model
  const state = await f.state();
  assert.equal(state.modelKey, list.current);
  assert.equal(state.tasks[0].queuedModel, selected);
  assert.equal(f.store.reserve(undefined, list.current), undefined);
  assert.equal((await f.post("/api/models/select", {key:list.current, expectedModel:list.current})).status,409);
  assert.equal((await f.post("/api/models/select", {key:selected, expectedModel:list.current})).status,200);
  assert.equal(f.store.reserve(undefined, selected).id, draft.id);
});

test("retaining empty or mismatched documents does not clear review warnings, even after the live file changes",async()=>{
  const f=await setup();
  try {
    const names=["说明.docx","记录.pdf","空表.xlsx","分享.pptx"];
    const files=["网页错误","%PDF-1.7\ntruncated","","PK\u0003\u0004truncated"];
    names.forEach((name,i)=>writeFileSync(join(f.directory,name),files[i]));
    const spec={...fields(f.directory),deliverables:names};
    const draft=await (await f.post("/api/drafts/create",spec)).json();
    f.store.publishDraft(draft.id,1,{source:"web"});
    const run=f.store.reserve();
    const finish=(r,artifacts)=>f.store.finish(draft.id,r.run.id,{outcome:"ready",summary:"已提交",artifacts,
      reportedChecks:[{id:"AC-01",status:"PASS"}]});
    finish(run,names);
    const current=async()=>(await f.state()).tasks.find(t=>t.id===draft.id);
    const task=await current();
    assert.deepEqual(task.report.artifactStates,names.map(()=>"saved"));
    assert.match(task.report.artifactWarnings[0],/Word/);
    assert.match(task.report.artifactWarnings[1],/PDF/);
    assert.match(task.report.artifactWarnings[2],/空文件/);
    assert.match(task.report.artifactWarnings[3],/PowerPoint/);
    const accept={id:draft.id,action:"accept",expectedReview:task.reviewToken,value:"人工审核：通过并结项。"};
    assert.equal((await f.post("/api/tasks/control",accept)).status,409);
    writeFileSync(join(f.directory,names[1]),"new file");
    f.store.control("resume",draft.id);
    const next=f.store.reserve();
    finish(next,[]);
    const latest=await current();
    assert.equal(latest.report.artifactWarnings,undefined);
    assert.deepEqual(latest.reportHistory.at(-1).artifactWarnings,task.report.artifactWarnings);
    const url=f.app.origin+"/api/tasks/"+draft.id+"/artifacts/1";
    const query="?v="+run.run.id;
    const opened=await fetch(url+"/open"+query);
    assert.match(opened.headers.get("content-type"),/text\/html/);
    assert.match(await opened.text(),/PDF.*下载原文件/s);
    assert.equal(await (await fetch(url+query)).text(),files[1]);
  } finally { await f.close(); }
});

test("global pause is atomic with claiming a worker, survives restart and rejects stale release", async()=>{
  const f=await setup();
  try {
    const publish=async title=>{
      const draft=await (await f.post("/api/drafts/create",{...fields(f.directory),title})).json();
      assert.equal((await f.post("/api/drafts/publish",{id:draft.id,expectedRevision:1})).status,200);
      return draft.id;
    };
    const current=await publish("正在执行");
    const run=f.store.reserve().run.id;
    const first=await publish("旧任务");
    const pause={paused:true,expectedVersion:0};
    assert.equal((await f.post("/api/dispatch",pause,"http://outside.invalid")).status,403);
    assert.equal((await f.post("/api/dispatch",pause)).status,200);
    assert.equal(f.store.read().tasks[current].status,"running");
    f.store.finish(current,run,{outcome:"ready",summary:"完成"});
    const release={paused:false,expectedVersion:1,expectedQueue:[first]};
    await f.restart();
    assert.deepEqual((await f.state()).dispatch,{paused:true,version:1});
    const second=await publish("新增任务");
    assert.equal(f.store.reserve(),undefined);
    assert.equal((await f.post("/api/dispatch",release)).status,409);
    f.store.control("priority",second,5);
    assert.equal((await f.post("/api/dispatch",{...release,expectedQueue:[first,second]})).status,409);
    assert.equal((await f.post("/api/dispatch",{...release,expectedQueue:[second,first]})).status,200);
    assert.equal((await f.post("/api/dispatch",pause)).status,409);
    const other=new TaskStore(f.home);
    try {
      assert.equal(f.store.reserve(()=>{other.setDispatchPaused(true,2);return true;}),undefined);
      assert.equal((await f.post("/api/dispatch",{...release,expectedQueue:[second,first]})).status,409);
      assert.equal(f.store.read().tasks[second].status,"queued");
      other.setDispatchPaused(false,3,[second,first]);
      assert.equal(f.store.reserve().id,second);
    } finally {other.close();}
  } finally {await f.close();}
});

test("health checks stay local, coalesce requests and age out successful results", async()=>{
  const agentDir=mkdtempSync(join(tmpdir(),"pi-probes-"));
  let calls=0,time=0;
  const check=(baseUrl,model="strata-local/test")=>{
    writeFileSync(join(agentDir,"models.json"),JSON.stringify({providers:{"strata-local":{baseUrl}}}));
    return modelHealth({agentDir,model},async(url,options)=>{
      calls++;
      assert.equal(url,"http://127.0.0.1:18080/health");
      assert.equal(options.redirect,"error");
      if(calls===2) throw new Error("reset");
      return Response.json({status:calls===1 ? "ok" : "loading"});
    },()=>time);
  };
  try {
    const base="http://127.0.0.1:18080/v1";
    assert.equal(check(base,"another/model"),null);
    for(const url of ["https://example.org/v1",base+"?key=secret","http://user@127.0.0.1/v1",base+"/other"])
      assert.equal(check(url),null);
    const health=check(base);
    assert.equal(health.snapshot(),"checking");
    assert.equal(await health.refresh(),true);
    assert.equal(calls,1);
    assert.equal(health.canDispatch(),true);
    time=3100;
    assert.equal(health.canDispatch(),false);
    assert.equal(await health.refresh(),false);
    assert.equal(health.snapshot(),"unavailable");
    time+=10001;
    health.snapshot();
    assert.equal(await health.refresh(),false);
    assert.equal(calls,3);
    calls=0;
    assert.equal(await health.refresh(),true);
    time+=31000;
    assert.equal(health.snapshot(),"checking");
    assert.equal(await health.refresh(),false);
    assert.equal(health.snapshot(),"unavailable");
    time=0;
    assert.equal(health.snapshot(),"checking");
    assert.equal(health.canDispatch(),false);
    assert.equal(await health.refresh(),false);
  } finally {rmSync(agentDir,{recursive:true,force:true});}
});

test("Strata outage guards new work before mutation, preserves receipts and holds queued work until recovery",async()=>{
  let ok=false, probes=0;
  const server=createServer((req,res)=>{
    assert.equal(req.url,"/health"); assert.equal(req.method,"GET"); assert.equal(req.headers.authorization,undefined);
    probes++;
    res.writeHead(ok ? 200 : 503);
    res.end(JSON.stringify({status:ok ? "ok" : "loading"}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const f=await setup("http://127.0.0.1:"+server.address().port+"/v1");
  try {
    const draft=await (await f.post("/api/drafts/create",fields(f.directory))).json();
    const id=draft.id, publish={id,expectedRevision:draft.revision};
    const chat={text:"保留草稿",clientMessageId:"model-check-1",expectedFocus:id};
    async function blocked(path,body){
      const response=await f.post(path,body);
      assert.equal(response.status,409);
      assert.equal((await response.json()).code,"MODEL_UNAVAILABLE");
    }
    const before=await f.state();
    await blocked("/api/chat",chat);
    await blocked("/api/chat/edit",{...chat,messageId:"user:1"});
    await blocked("/api/chat/compact",{});
    await blocked("/api/drafts/publish",publish);
    const after=await f.state();
    assert.equal(after.modelHealth,"unavailable"); assert.equal(after.connection,"online");
    assert.equal(after.branch,before.branch); assert.deepEqual(after.messages,before.messages);
    assert.equal(f.store.read().tasks[id].status,"draft");
    ok=true;
    assert.equal((await f.post("/api/chat",chat)).status,202);
    assert.equal((await f.post("/api/drafts/publish",publish)).status,200);
    assert.equal((await f.state()).modelHealth,"reachable");
    ok=false;
    const count=probes;
    assert.equal((await f.post("/api/chat",chat)).status,202);
    assert.equal((await f.post("/api/drafts/publish",publish)).status,200);
    assert.equal(probes,count);
    const health=modelHealth({agentDir:f.agentDir,model:"strata-local/example"});
    assert.equal(f.store.reserve(health.canDispatch),undefined);
    assert.equal(await health.refresh(),false);
    assert.equal(f.store.reserve(health.canDispatch),undefined);
    assert.equal(f.store.read().tasks[id].status,"queued");
    assert.equal(probes,count+1);
    ok=true; assert.equal(await health.refresh(),true);
    const run=f.store.reserve(health.canDispatch);
    f.store.finish(id,run.run.id,{outcome:"ready",summary:"已提交"});
    ok=false;
    await blocked("/api/tasks/control",{id,action:"resume"});
    assert.equal((await f.post("/api/tasks/control",{id,action:"accept",value:"人工核对通过"})).status,200);
    assert.equal(f.store.read().tasks[id].status,"done");
  } finally {server.close(); await f.close();}
});

test("long report text survives restart and another run without becoming a file or expanding state",async()=>{
  const f=await setup();
  try {
    const draft=await (await f.post("/api/drafts/create",fields(f.directory))).json();
    const id=draft.id;
    f.store.publishDraft(id,1,{source:"web"});
    const run=f.store.reserve().run.id;
    const text="# 整理结果\n\n"+"读".repeat(3991)+"🌱".repeat(10)+"\n\n<script>尾部原文</script>";
    f.store.finish(id,run,workerReport(JSON.stringify({outcome:"ready",summary:text})));
    await f.restart();
    const state=await f.state(),task=state.tasks.find(t=>t.id===id);
    const search=async query=>{
      const response=await f.post("/api/search",{branch:state.branch,project:"",query});
      assert.equal(response.status,200);
      return (await response.json()).reports;
    };
    const first=await search("尾部原文");
    assert.deepEqual(first.map(h=>[h.runId,h.historical]),[[run,false]]);
    assert.ok(first[0].excerpt.length<200);
    assert.ok(task.report.fullText);
    assert.deepEqual(task.report.artifacts,[]);
    assert.equal(task.status,"ready");
    assert.ok(!JSON.stringify(state).includes("尾部原文"));
    assert.ok(task.report.summary.isWellFormed());
    const path=(id,run)=>f.app.origin+"/api/tasks/"+id+"/reports/"+run;
    const page=await fetch(path(id,run)+"/open");
    assert.equal(page.status,200);
    const html=await page.text();
    assert.match(html,/&lt;script&gt;尾部原文&lt;\/script&gt;/);
    assert.ok(!html.includes("<script>尾部原文"));
    assert.equal((await fetch(path("unknown",run))).status,404);
    assert.equal((await fetch(path(id,"unknown"))).status,404);
    f.store.control("resume",id);
    const next=f.store.reserve().run.id;
    const second="第二次".repeat(2000)+"尾部原文";
    f.store.finish(id,next,workerReport(second));
    const latest=(await f.state()).tasks.find(t=>t.id===id);
    assert.deepEqual((await search("尾部原文")).map(h=>[h.runId,h.historical]),[[next,false],[run,true]]);
    assert.match(await (await fetch(path(id,run)+"/open")).text(),/历史运行/);
    assert.deepEqual((await search("第二次")).map(h=>[h.runId,h.historical]),[[next,false]]);
    assert.equal(latest.reportHistory[0].runId,run);
    assert.ok(latest.reportHistory[0].fullText);
    assert.ok(latest.report.limitations.length);
    assert.equal(await (await fetch(path(id,run))).text(),text);
    assert.equal(await (await fetch(path(id,next))).text(),second);
    f.store.control("resume",id);
    const short=f.store.reserve().run.id;
    f.store.finish(id,short,{outcome:"ready",summary:"短结果"});
    assert.equal((await search("短结果"))[0].runId,short);
    assert.equal(await (await fetch(path(id,short))).text(),"短结果");
  } finally {await f.close();}
});

test("UTF-8 transport accepts full Chinese drafts and messages while retaining route limits", async () => {
  const f=await setup();
  try {
    const lines = n => Array.from({length:12},(_,i)=>String(i).padStart(2,"0")+"核".repeat(n-2));
    const draft={...fields(f.directory),steps:lines(1600),constraints:lines(1200),acceptance:lines(1000)};
    const created=await f.post("/api/drafts/create",draft);
    assert.equal(created.status,200);
    const task=await created.json();
    assert.deepEqual(task.steps,draft.steps);
    const saved=await f.post("/api/drafts/update",{id:task.id,expectedRevision:1,patch:{...draft,title:"新标题"}});
    assert.equal(saved.status,200);
    assert.deepEqual((await saved.json()).constraints,draft.constraints);
    assert.equal((await f.post("/api/chat",{text:"字".repeat(24001)})).status,400);
    assert.equal((await f.post("/api/search",{query:"字".repeat(24000)})).status,413);
    const text="字".repeat(23996)+"保留尾部";
    assert.equal((await f.post("/api/chat",{text})).status,202);
    const deadline=Date.now()+5000;
    while (Date.now()<deadline && !(await f.state()).messages.some(m=>m.role==="user")) await delay(20);
    assert.equal((await f.state()).messages.find(m=>m.role==="user")?.text,text);
    assert.equal(f.store.read().tasks[task.id].status,"draft");
  } finally { await f.close(); }
});

test("HTTP draft cannot execute before explicit revision-checked publication; retries publish only one task", async () => {
  const f = await setup();
  try {
    assert.equal((await f.post("/api/drafts/create", fields(f.directory), "https://other.invalid")).status, 403);
    let response = await f.post("/api/drafts/create", { ...fields(f.directory), expectedFocus:null, unresolved: ["先确认范围"] });
    assert.equal(response.status, 200); let draft = await response.json();
    assert.equal(draft.status, "draft"); assert.equal(f.store.reserve(), undefined);
    assert.equal((await f.post("/api/tasks/control", { id: draft.id, action: "resume" })).status, 409);
    assert.equal((await f.post("/api/drafts/publish", { id: draft.id, expectedRevision: 1 })).status, 409);
    response = await f.post("/api/drafts/update", { id: draft.id, expectedRevision: 1, patch: { unresolved: [] } });
    draft = await response.json(); assert.equal(draft.revision, 2);
    assert.equal((await f.post("/api/drafts/update", { id: draft.id, expectedRevision: 1, patch: { objective: "过时内容" } })).status, 409);
    assert.equal((await f.post("/api/drafts/publish", { id: draft.id, expectedRevision: 1 })).status, 409);
    const published = await Promise.all([1, 2].map(() => f.post("/api/drafts/publish", { id: draft.id, expectedRevision: 2 })));
    assert.deepEqual(published.map(r => r.status), [200, 200]);
    assert.equal(Object.keys(f.store.read().tasks).length, 1);
    const run = f.store.reserve(); assert.equal(run.run.specRevision, 2); assert.equal(f.store.reserve(), undefined);
    f.store.finish(draft.id, run.run.id, { outcome: "complete", summary: "提交复核", artifacts: [] });
    assert.equal(f.store.read().tasks[draft.id].status, "ready");
  } finally { await f.close(); }
});

test("delta-only RPC renders live text and Unicode separators; duplicate chat IDs do not start another turn; abort waits for settled", async () => {
  const f = await setup();
  try {
    const body = { text: "测试增量消息", clientMessageId: "delta-test-0001" };
    assert.equal((await f.post("/api/chat", body)).status, 202);
    assert.equal((await f.post("/api/chat", body)).status, 202);
    assert.equal((await f.post("/api/chat", { ...body, text: "不同内容" })).status, 409);
    const live = await f.state(); assert.equal(live.busy, true);
    assert.ok(live.messages.some(m => m.text === "已读\u2028中文"));
    const deadline = Date.now() + 5000;
    while ((await f.state()).busy && Date.now() < deadline) await delay(20);
    const done = await f.state(); assert.equal(done.busy, false);
    assert.equal(done.messages.filter(m => m.role === "user").length, 1);
    assert.equal(done.messages.at(-1).text, "结果\u2029已核对，轮次 1");
    assert.equal((await f.post("/api/chat", body)).status, 202);
    assert.equal((await f.state()).busy, false);
    await f.post("/api/chat", { text: "开始第二轮", clientMessageId: "delta-test-0002" });
    const aborted = await f.post("/api/chat/abort", {}); assert.equal(aborted.status, 200);
    assert.equal((await aborted.json()).waitingForSettled, true);
    assert.equal((await f.post("/api/chat", { text: "尚未停止" })).status, 409);
    while ((await f.state()).busy && Date.now() < deadline) await delay(20);
    assert.equal((await f.state()).busy, false);
  } finally { await f.close(); }
});

test("existing skills are metadata-only and hash-pinned; changed selected instructions stop publication, not unrelated tasks", async () => {
  const f = await setup();
  try {
    const skillDir = join(f.agentDir, "skills", "sample"); mkdirSync(skillDir, { recursive: true });
    const file = join(skillDir, "SKILL.md");
    const source = "---\nname: sample\ndescription: >-\n  既有说明\n  分行描述\n---\nPRIVATE_INSTRUCTION_BODY\n";
    writeFileSync(file, source);
    const catalog = await fetch(f.app.origin + "/api/skills").then(r => r.json());
    assert.equal(catalog.skills.length, 1); assert.equal(catalog.skills[0].description, "既有说明 分行描述");
    assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_INSTRUCTION_BODY/);
    const { id, path, hash, name } = catalog.skills[0];
    const response = await f.post("/api/drafts/create", { ...fields(f.directory), selectedSkills: [{ id, path, hash, name }] });
    assert.equal(response.status, 200); const draft = await response.json();
    writeFileSync(file, source + "\nchanged");
    assert.equal((await f.post("/api/drafts/publish", { id: draft.id, expectedRevision: draft.revision })).status, 409);
    assert.equal(f.store.read().tasks[draft.id].status, "draft");
    const other = await f.post("/api/drafts/create", { ...fields(f.directory), title: "无需技能的另一个任务" });
    assert.equal(other.status, 200);
    assert.equal((await f.state()).voice.available, false);
    assert.equal((await f.post("/api/voice/start", {}, "https://other.invalid")).status, 403);
  } finally { await f.close(); }
});

test("downloads resolve reported real artifacts only; old reports are not presented as current after resume", async () => {
  const f = await setup();
  try {
    writeFileSync(join(f.directory, "结果.md"), "# 真实交付\n");
    writeFileSync(join(f.base, "outside.txt"), "outside");
    writeFileSync(join(f.directory, ".env"), "PRIVATE=example");
    let response = await f.post("/api/drafts/create", fields(f.directory)); const draft = await response.json();
    await f.post("/api/drafts/publish", { id: draft.id, expectedRevision: 1 }); const run = f.store.reserve();
    f.store.finish(draft.id, run.run.id, { outcome: "ready", summary: "有待复核的报告", artifacts: ["结果.md", "../outside.txt", ".env", "missing.md"] });
    const download = index => fetch(f.app.origin + `/api/tasks/${draft.id}/artifacts/${index}`);
    response = await download(0); assert.equal(response.status, 200); assert.match(response.headers.get("content-disposition"), /^attachment/); assert.equal(await response.text(), "# 真实交付\n");
    assert.equal((await download(1)).status, 403); assert.equal((await download(2)).status, 403); assert.equal((await download(3)).status, 404);
    await f.post("/api/tasks/control", { id: draft.id, action: "resume" }); const secondRun = f.store.reserve();
    const current = (await f.state()).tasks[0]; assert.equal(current.report, null);
    assert.equal(current.reportHistory[0].runId, run.run.id); assert.notEqual(secondRun.run.id, run.run.id);
    assert.equal((await download(0)).status, 404);
  } finally { await f.close(); }
});

test('HTTP review token prevents stale acceptance and makes a retried revision request idempotent', async () => {
  const f = await setup();
  try {
    const draft = await (await f.post('/api/drafts/create', fields(f.directory))).json();
    await f.post('/api/drafts/publish', { id: draft.id, expectedRevision: draft.revision });
    const firstRun = f.store.reserve(); f.store.finish(draft.id, firstRun.run.id, { outcome: 'complete', summary: '第一次报告' });
    const old = (await f.state()).tasks.find(task => task.id === draft.id);
    assert.match(old.reviewToken, /^[0-9a-f]{64}$/);
    f.store.control('note', draft.id, '人工审核：需要修改。');
    assert.equal(f.store.read().tasks[draft.id].report.reviewStatus, 'pending');
    f.store.control('resume', draft.id); const nextRun = f.store.reserve();
    f.store.finish(draft.id, nextRun.run.id, { outcome: 'complete', summary: '第二次报告' });
    const stale = await f.post('/api/tasks/control', { id: draft.id, action: 'accept', value: '通过', expectedReview: old.reviewToken, clientActionId: 'http-stale-review' });
    assert.equal(stale.status, 409); assert.match((await stale.json()).error, /已经更新/);
    const next = (await f.state()).tasks.find(task => task.id === draft.id);
    const revision = { id: draft.id, action: 'note', value: '人工审核：需要修改。\n- 缺少验证或证据', expectedReview: next.reviewToken, clientActionId: 'http-review-note' };
    const responses = await Promise.all([f.post('/api/tasks/control', revision), f.post('/api/tasks/control', revision)]);
    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    const saved = f.store.read().tasks[draft.id]; assert.equal(saved.notes.length, 2); assert.equal(saved.status, 'ready');
    const publicRecord = (await f.state()).tasks.find(task => task.id === draft.id);
    assert.notEqual(publicRecord.reviewToken, next.reviewToken); assert.equal(publicRecord.controlReceipts, undefined); assert.equal(publicRecord.pendingNoteCount, 1);
    assert.equal(publicRecord.report.reviewStatus, 'changes_requested');
    assert.throws(() => f.store.control('accept', draft.id, '通过'), /补充指令/);
    f.store.control('resume', draft.id);
    const rerun = f.store.reserve();
    f.store.finish(draft.id, rerun.run.id, { outcome:'ready', summary:'修订报告' });
    const revised = (await f.state()).tasks.find(task => task.id === draft.id);
    assert.equal(revised.reportHistory.at(-1).reviewStatus, 'changes_requested');
    assert.equal(revised.report.reviewStatus, 'pending');
    f.store.control('accept', draft.id, '已核对', {expectedReview:revised.reviewToken});
    const accepted = f.store.read().tasks[draft.id];
    assert.equal(accepted.report.reviewStatus, 'accepted');
    assert.equal(accepted.report.outcome, 'ready');
    assert.equal((await f.post('/api/tasks/control', { ...revision, value: '改动的内容' })).status, 409);
  } finally { await f.close(); }
});

test('a web prompt checks the observed focus, pins it for native Pi and replays only matching receipts', async () => {
  const f = await setup();
  try {
    const draft = async title => {
      const response = await f.post('/api/drafts/create', { ...fields(f.directory), title });
      assert.equal(response.status, 200);
      return response.json();
    };
    const a = await draft('任务 A'), b = await draft('任务 B');
    const body = { text: '继续', clientMessageId: 'focus-chat-0001', expectedFocus: a.id };
    const stale = await f.post('/api/chat', body);
    assert.equal(stale.status, 409); assert.equal((await stale.json()).code, 'FOCUS_CHANGED');
    assert.equal((await f.state()).messages.filter(m => m.role === 'user').length, 0);
    await f.post('/api/tasks/control', { action: 'focus', id: a.id });
    assert.equal((await f.post('/api/chat', body)).status, 202);
    await f.post('/api/tasks/control', { action: 'focus', id: b.id });
    assert.equal(f.store.takePromptFocus('other text'), undefined);
    assert.equal(f.store.takePromptFocus('继续'), a.id);
    assert.equal(f.store.takePromptFocus('继续'), undefined);
    assert.equal((await f.post('/api/chat', body)).status, 202);
    assert.equal((await f.post('/api/chat', { ...body, expectedFocus: b.id })).status, 409);
    assert.equal((await f.state()).messages.filter(m => m.role === 'user').length, 1);
  } finally { await f.close(); }
});

for (const retry of ["same request", "different text", "different focus"]) {
  test("ordinary chat ID survives web service restart: " + retry, async () => {
    const f = await setup();
    try {
      const task = async title => {
        const response = await f.post("/api/drafts/create", { ...fields(f.directory), title });
        assert.equal(response.status, 200);
        return (await response.json()).id;
      };
      const b = await task("任务 B"), a = await task("任务 A");
      const original = { text: "读回原来的讨论", expectedFocus: a, clientMessageId: "ordinary-restart-001" };
      const response = await f.post("/api/chat", original);
      assert.equal(response.status, 202);
      const receipt = await response.json();
      async function settledMessages() {
        const deadline = Date.now() + 5000;
        let state = await f.state();
        while (state.busy && Date.now() < deadline) {
          await delay(20);
          state = await f.state();
        }
        assert.equal(state.busy, false);
        return state.messages;
      }
      const messages = await settledMessages();
      assert.deepEqual(messages.map(m => m.role), ["user", "assistant"]);
      await f.restart();
      assert.deepEqual(await settledMessages(), messages);

      const body = { ...original };
      if (retry === "different text") body.text = "覆盖同一个编号";
      if (retry === "different focus") {
        assert.equal((await f.post("/api/tasks/control", { action: "focus", id: b })).status, 200);
        body.expectedFocus = b;
      }
      const replay = await f.post("/api/chat", body);
      assert.equal(replay.status, retry === "same request" ? 202 : 409);
      if (retry === "same request") assert.deepEqual(await replay.json(), receipt);
      assert.deepEqual(await settledMessages(), messages, "A repeated ID must keep the original Pi turn as the only turn");
    } finally { await f.close(); }
  });
}

test("stop recheck trusts the server boot witness and cannot release a different run", async t => {
  const { runHostIdentity } = await import("./windows-job.mjs");
  const host = runHostIdentity();
  if (!host) return t.skip("system boot identity unavailable");
  const f = await setup();
  try {
    const create = async title => {
      const draft = await (await f.post("/api/drafts/create", { ...fields(f.directory), title })).json();
      return (await f.post("/api/drafts/publish", { id: draft.id, expectedRevision: draft.revision })).json();
    };
    const a = await create("停止待核对"), b = await create("排在后面");
    const { run } = f.store.reserve();
    assert.equal(f.store.finish(a.id, run.id, { outcome: "blocked", stopUnconfirmed: true, summary: "待确认" }), true);
    const recheck = body => f.post("/api/tasks/recheck-stop", { id:a.id, runId:run.id, ...body });
    assert.equal((await recheck({ proof:{method:"system-restarted",checkedAt:Date.now()} })).status,409);
    assert.deepEqual(f.store.read().tasks[a.id].run.holdWitness,host);
    assert.equal((await recheck({})).status,409);
    assert.equal(f.store.reserve(),undefined);
    // The isolated fixture records an earlier boot. Only the OS probe supplies the current identity.
    f.store.update(state => { state.tasks[a.id].run.holdWitness = { ...host, bootId:"e9185515-51cd-4ef1-94b3-fc46de213638" }; });
    assert.equal((await recheck({ runId:"another-run" })).status,409);
    const confirmed = await recheck({});
    assert.equal(confirmed.status,200);
    assert.equal((await confirmed.json()).run.stopConfirmation.method,"system-restarted");
    assert.equal((await recheck({})).status,200);
    assert.equal(f.store.reserve().id,b.id);
    assert.equal(f.store.reserve(),undefined);
  } finally { await f.close(); }
});

test("editing the goal preserves the registered commit until an explicit workspace decision", async () => {
  const f = await setup();
  try {
    const { git, prepareWorkspace, inspectWorkspace } = await import("./workspace.mjs");
    const run = (...args) => git(f.directory, ...args);
    run("init","-q","-b","base");
    const commit = () => run("-c","user.name=Test","-c","user.email=test@example.invalid","commit","--allow-empty","-qm","test");
    commit();
    const spec = {...fields(f.directory), mode:"write"};
    const draft = await (await f.post("/api/drafts/create", spec)).json();
    const registered = inspectWorkspace(f.directory, "write");
    commit();
    assert.throws(() => prepareWorkspace(registered,{pinCommit:true}), {code:"WORKSPACE_CHANGED"});
    run("switch","-qc","newbranch");
    const patch = {...spec, objective:"更新目标"};
    const updated = await (await f.post("/api/drafts/update",{id:draft.id,expectedRevision:1,patch})).json();
    assert.equal(updated.workspace.branch, "base");
    const request = {id:draft.id,expectedRevision:2};
    const conflict = await f.post("/api/drafts/publish",request);
    assert.equal(conflict.status,409);
    const {binding} = await conflict.json();
    commit();
    assert.equal((await f.post("/api/drafts/rebind",{...request,binding})).status,409);
    const fresh = await (await f.post("/api/drafts/publish",request)).json();
    const rebound = await (await f.post("/api/drafts/rebind",{...request,binding:fresh.binding})).json();
    assert.equal(rebound.workspace.branch,"newbranch");
    assert.equal(rebound.status,"draft");
    assert.equal((await f.post("/api/drafts/publish",{id:draft.id,expectedRevision:rebound.revision})).status,200);
  } finally { await f.close(); }
});

test("first dispatch detects a dirty transition and retries still require confirmation", async () => {
  const f = await setup();
  try {
    const {git,prepareWorkspace} = await import("./workspace.mjs");
    git(f.directory,"init","-q");
    git(f.directory,"-c","user.name=Test","-c","user.email=t@example.invalid","commit","--allow-empty","-qm","base");
    const draft = await (await f.post("/api/drafts/create",{...fields(f.directory), mode:"write"})).json();
    await f.post("/api/drafts/publish",{id:draft.id,expectedRevision:1});
    const task = f.store.reserve();
    writeFileSync(join(f.directory,"user.txt"),"local");
    assert.throws(()=>prepareWorkspace(task.workspace,{pinCommit:task.requireInitialCheck}),/登记时干净，执行前有未提交改动/);
    f.store.finish(task.id,task.run.id,{outcome:"blocked",blockReason:"workspace_changed",summary:"工作区状态变化：登记时干净，执行前有未提交改动。"});
    assert.throws(()=>f.store.control("resume",task.id),/续做位置/);
    const state = await f.state(); assert.match(state.tasks[0].report.summary,/未提交改动/);
    rmSync(join(f.directory,"user.txt")); f.store.control("resume",task.id);
    const next = f.store.reserve(); assert.equal(next.requireInitialCheck,true);
    prepareWorkspace(next.workspace,{pinCommit:next.requireInitialCheck});
    f.store.processState(next.id,next.run.id,{launching:true});
    assert.equal(f.store.read().tasks[next.id].requireInitialCheck,false);
  } finally { await f.close(); }
});

test("one project joins multiple task roots without changing focus, authorization or history on stale edits", async () => {
  const f = await setup();
  try {
    const other = join(f.base, "other"); mkdirSync(other);
    for (const directory of [f.directory,other]) await f.post("/api/drafts/create",fields(directory));
    const before = await f.state();
    const spec = {name:"论文与代码",goal:"验证预测目标",directories:[f.directory,other]};
    const response = await f.post("/api/projects/save",spec);
    assert.equal(response.status,200);
    const {id} = await response.json();
    await f.restart();
    const state = await f.state();
    assert.equal(state.focus,before.focus);
    assert.equal(state.tasks.length,2);
    assert.deepEqual(state.tasks.map(({projectId,...task})=>task),before.tasks.map(({projectId,...task})=>task));
    assert.ok(state.tasks.every(task=>task.projectId===id));
    assert.equal((await f.post("/api/projects/save",{...spec,name:"冲突"})).status,409);
    const edit = {id,revision:1,...spec,name:"研究组",directories:[other]};
    assert.equal((await f.post("/api/projects/save",edit)).status,200);
    assert.equal((await f.post("/api/projects/save",edit)).status,409);
    const updated = await f.state();
    assert.equal(updated.projects[0].revision,2);
    assert.equal(updated.tasks.filter(task=>task.projectId===id).length,1);
    assert.equal(f.store.projects.forWorkspace(f.store.read().tasks[updated.tasks.find(task=>task.projectId === id).id].workspace.project).name,"研究组");
  } finally { await f.close(); }
});

test("project decisions preserve evidence across revisions, retries, retirement and restart", async () => {
  const f = await setup();
  try {
    const save = body => f.post("/api/projects/decisions",body);
    const draft = await (await f.post("/api/drafts/create",fields(f.directory))).json();
    const {id:project} = await (await f.post("/api/projects/save",{name:"研究",directories:[f.directory]})).json();
    const input = {project,projectRevision:1,request:"first",taskId:draft.id,statement:"使用原始数据",reason:"保留证据"};
    const first = await (await save(input)).json();
    assert.equal(first.revision,1);
    assert.deepEqual(await (await save(input)).json(),first);
    assert.equal((await save({...input,statement:"冲突"})).status,409);
    const corrected = {...input,...first,request:"edit",statement:"使用副本",reason:"保护原件"};
    assert.equal((await save(corrected)).status,200);
    assert.equal((await save({...corrected, request:"stale"})).status,409);
    await f.restart();
    assert.deepEqual(f.store.decisions.context(project).map(row=>row.statement),["使用副本"]);
    const latest = {...corrected,revision:2,request:"retire",reason:"实验结束",retired:true};
    assert.equal((await save(latest)).status,200);
    assert.deepEqual(f.store.decisions.context(project),[]);
    assert.equal((await save({...latest,revision:3,request:"invalid"})).status,409);
    const history = await fetch(f.app.origin+"/api/projects/decisions?project="+project).then(r=>r.json());
    assert.deepEqual(history.map(row=>row.revision),[3,2,1]);
    assert.equal(history[2].source.title,draft.title);
    assert.equal((await save({...input,request:"wrong",taskId:"unknown"})).status,409);
    assert.equal((await f.state()).projects[0].decisionVersion,3);
  } finally { await f.close(); }
});
