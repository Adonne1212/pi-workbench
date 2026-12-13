import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openWebWorkbench } from "./web.mjs";
import { workbenchRuntime } from "./runtime.mjs";
import { selectSources } from "./paper-sources.mjs";
import { samplePdf } from "./test/sample-pdf.mjs";

test("only active successful tool receipts or already attached sources can be selected", () => {
  const source = { id: "existing" };
  const tool = { role: "toolResult", toolName: "workbench_read", details: { paperSource: source } };
  for (const message of [{ ...tool, isError: true }, { ...tool, role: "assistant" }, { ...tool, toolName: "other" }])
    assert.throws(() => selectSources(["existing"], [{ message }]), /重新查阅/);
  assert.throws(() => selectSources(["not-in-this-branch"], [{ message: tool }]), /当前对话版本/);
  assert.deepEqual(selectSources(["existing"], [{ message: tool }]), [source]);
  assert.deepEqual(selectSources([], [], [source]), []);
  assert.throws(() => selectSources(["existing","existing"], [], [source]), /不同/);
});

test("a real Pi discussion and worker carry a frozen passage across projects and restart",
  { timeout: 80000 }, async t => {
    if (spawnSync("pdftotext", ["-v"], { windowsHide: true }).error?.code === "ENOENT") {
      t.skip("pdftotext is required for the PDF integration"); return;
    }
    const installed = workbenchRuntime();
    const base = mkdtempSync(join(tmpdir(), "pi-paper-flow-"));
    const code = join(base, "code"), library = join(base, "papers"), agent = join(base, "agent");
    for (const path of [code, library, agent]) mkdirSync(path);
    const paper = join(library, "method.pdf"), sourceFile = join(code, "predict.mjs");
    const line = "Use the next response";
    writeFileSync(paper, samplePdf(line));
    writeFileSync(sourceFile, "export const target = t => t;\n");
    const git = (...args) => execFileSync("git", args, { cwd: code, stdio: "pipe" });
    git("init", "-q"); git("add", "predict.mjs");
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    const check = "node -e \"import('./predict.mjs').then(m=>{if(m.target(2)!==3)process.exit(1)})\"";
    let id, workerRead = false; const errors = [];
    const historyMarker = "project-owned-marker-912";
    let historyDirectory, historyHits, linkedProject = false;
    let expectedDecision = false, recallRequest, recallResult;
    const repeatCheck = "node check-once.cjs";
    writeFileSync(join(code,"check-once.cjs"), "const fs=require('node:fs'); if(fs.existsSync('.checked')) process.exit(1); fs.writeFileSync('.checked','1');");
    let repeats = 0;
    const tool = (name, args) => ({ tool_calls: [{ index: 0, id: "call_" + name, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
    function answer(request) {
      const last = request.messages.at(-1);
      if (JSON.stringify(last).includes("global-discussion-710")) {
        const payload = JSON.stringify(request.messages);
        // The original request created this task from global discussion. Its
        // complete turn belongs here, but later task-only exchanges do not.
        assert.ok(payload.includes("请用选定论文的第二页整理一个代码任务草稿"));
        for (const marker of [historyMarker,"DECISION_FIXTURE_204","收到项目记录","进度已查阅"])
          assert.ok(!payload.includes(marker), "unexpected marker "+marker+" in "+request.messages.filter(m=>JSON.stringify(m).includes(marker)).map(m=>m.role).join(","));
        return {content:"全局讨论已收到"};
      }
      const previous = request.messages.findLast(m => m.role === "assistant" && m.tool_calls)?.tool_calls[0].function.name;
      if (request.tools?.some(item => item.function.name === "workbench_create")) {
        if (recallRequest) {
          if (Object.keys(recallRequest).length === 0) {
            const payload = JSON.stringify(request.messages);
            assert.ok(!payload.includes("DECISION_FIXTURE_204"));
            assert.ok(!payload.includes("Align prediction target"));
            assert.ok(!payload.includes("进度已查阅"));
          }
          if (last.role !== "tool") return tool("workbench_tasks", recallRequest);
          assert.equal(previous,"workbench_tasks");
          recallResult = JSON.parse(last.content);
          return {content:"进度已查阅"};
        }
        if (historyDirectory) {
          const system = JSON.stringify(request.messages.filter(m => ["system","developer"].includes(m.role)));
          assert.equal(system.includes("DECISION_FIXTURE_204"),expectedDecision);
          assert.ok(!request.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(historyMarker)));
          assert.ok(!JSON.stringify(request.messages).includes("收到项目记录"));
          if (last.role !== "tool") return tool("workbench_history", {directory:historyDirectory, query:historyMarker, linkedProject});
          historyHits = JSON.parse(last.content).hits;
          return {content:"检索已结束"};
        }
        if (last.role === "user" && JSON.stringify(last.content).includes(historyMarker)) return {content:"收到项目记录"};
        if (last.role !== "tool") return tool("workbench_read", { directory: library, path: "method.pdf", page: 2 });
        if (previous === "workbench_read") {
          const read = JSON.parse(last.content);
          assert.ok(read.content.includes(line)); id = read.sourceId;
          return tool("workbench_create", { directory: code, title: "Align prediction target", access: "write",
            objective: "Apply the selected target alignment.", steps: ["Check the excerpt and correct predict.mjs."],
            deliverables: ["predict.mjs"], acceptance: ["The target of step two is step three."], checks: [check, repeatCheck], sourceIds: [id] });
        }
        assert.equal(JSON.parse(last.content).status, "draft");
        return { content: "草稿已就绪" };
      }
      if (last.role !== "tool") {
        assert.ok(request.tools.some(item => item.function.name === "workbench_source"), "missing worker source tool");
        assert.ok(!JSON.stringify(last.content).includes(line), "excerpt duplicated in worker prompt");
        return tool("workbench_source", { id });
      }
      if (previous === "workbench_source") {
        const read = JSON.parse(last.content);
        assert.equal(read.page, 2); assert.ok(read.content.includes(line)); workerRead = true;
        return tool("edit", { path: "predict.mjs", edits: [{ oldText: "t => t;", newText: "t => t + 1;" }] });
      }
      if (previous === "edit") return tool("bash", { command: check });
      if (previous === "bash" && repeats++ < 2) return tool("bash", {command:repeatCheck});
      return { content: JSON.stringify({ outcome: "ready", summary: "Changed predict.mjs using method.pdf p. 2",
        artifacts: ["predict.mjs"], checks: [{id:"AC-01",status:"PASS",evidence:"numeric target check"}] }) };
    }
    let rejectModel = false, retryCalls = null;
    const server = createServer(async (req, res) => {
      try {
        let raw = ""; for await (const chunk of req) raw += chunk;
        if (rejectModel) {
          res.writeHead(401, {"Content-Type":"application/json"});
          return res.end(JSON.stringify({error:{message:"Unauthorized secret-diagnostic-example"}}));
        }
        const request = JSON.parse(raw), delta = retryCalls !== null ? {content:"已恢复对话"} : answer(request);
        if (retryCalls !== null) retryCalls++;
        const event = (part, reason) => JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: request.model,
          choices: [{ index: 0, delta: part, finish_reason: reason }] });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end([event(delta, null), event({}, delta.tool_calls ? "tool_calls" : "stop"), "[DONE]"].map(s => "data: " + s + "\n\n").join(""));
      } catch (error) { errors.push(error.message); res.writeHead(500); res.end(); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const originalAgent = process.env.PI_CODING_AGENT_DIR, originalProxy = process.env.NO_PROXY;
    let app;
    try {
      process.env.PI_CODING_AGENT_DIR = agent; process.env.NO_PROXY = "127.0.0.1";
      writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "paper", retry: { enabled: false } }));
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
        api: "openai-completions", apiKey: "fixture", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
        compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
        models: [{ id: "paper", name: "Paper fixture", reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 2048 }],
      } } }));
      const runtime = { ...installed, home: join(base,"home"), agentDir: agent, model: "" };
      const post = (path, body) => fetch(app.origin + path, { method: "POST", headers: { Origin: app.origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      async function waitFor(predicate) {
        const end = Date.now() + 28000;
        let state;
        while (Date.now() < end) {
          if (errors.length) assert.fail(errors.join("\n"));
          state = await fetch(app.origin + "/api/state").then(r => r.json());
          if (predicate(state)) return state;
          await delay(100);
        }
        assert.fail("Unexpected workflow state: " + JSON.stringify(state?.tasks.map(t => [t.status, t.report?.summary])));
      }
      app = await openWebWorkbench(runtime, 0);
      await waitFor(s => s.connection === "online");
      assert.equal((await post("/api/chat", { text: "请用选定论文的第二页整理一个代码任务草稿。", clientMessageId: "source-paper-test" })).status, 202);
      let draft = (await waitFor(s => !s.busy && s.tasks[0]?.status === "draft")).tasks[0];
      assert.deepEqual(draft.sources.map(s => s.id), [id]);
      assert.equal((await post("/api/chat",{text:historyMarker,expectedFocus:draft.id,clientMessageId:"record-history-marker"})).status,202);
      assert.equal((await waitFor(s => !s.busy && s.messages.some(message => message.text === "收到项目记录"))).modelResponse.status, "responded");
      const search = async (query,project="") => {
        const {branch} = await waitFor(s=>!s.busy);
        const res = await post("/api/search",{query,project,branch});
        assert.equal(res.status,200);
        return res.json();
      };
      assert.equal((await search("收到项目记录")).messages[0].taskId,draft.id);
      const originalChecks = draft.checks;
      async function moveDraft(directory, mode, checks) {
        const res = await post("/api/drafts/update",{id:draft.id,expectedRevision:draft.revision,patch:{directory,mode,checks}});
        assert.equal(res.status,200);
        draft = await res.json();
      }
      const originalBranch = await waitFor(s=>!s.busy);
      const sourceTurn = originalBranch.messages.find(m=>m.text===historyMarker);
      await moveDraft(library, "read", []);
      const movedEdit = await post("/api/chat/edit",{messageId:sourceTurn.id,text:"不能转入新目录",clientMessageId:"moved-ownership-check"});
      assert.equal(movedEdit.status,409);
      const movedState = await waitFor(s=>!s.busy);
      assert.equal(movedState.branch,originalBranch.branch);
      assert.deepEqual(sourceTurn.discussion,{kind:"task",taskId:draft.id});
      assert.deepEqual(movedState.messages.find(m=>m.id===sourceTurn.id).discussion,{kind:"changed"});
      const movedRecall = await post("/api/search",{branch:movedState.branch,taskId:draft.id,project:"",query:historyMarker});
      assert.deepEqual((await movedRecall.json()).messages,[]);
      for (const target of [code, library]) {
        historyDirectory = target; historyHits = undefined;
        assert.equal((await post("/api/chat",{text:"核对登记的项目记录"})).status,202);
        await waitFor(s => !s.busy && Array.isArray(historyHits));
        assert.equal(historyHits.some(hit => hit.excerpt.includes(historyMarker)), target === code);
      }
      const group = await post("/api/projects/save", {name:"研究项目",goal:"验证预测目标",directories:[library,code]});
      assert.equal(group.status,200);
      const projectId = (await group.json()).id;
      const previousReply = (await search("收到项目记录",projectId)).messages[0];
      assert.equal(previousReply.project,"研究项目");
      assert.equal(previousReply.taskId,null,"a moved draft is not a current task link for the old workspace");
      assert.equal((await search("align prediction",projectId)).tasks[0].taskId,draft.id);
      const decision = {project:projectId,projectRevision:1,statement:"DECISION_FIXTURE_204",reason:"test",request:"record"};
      const created = await (await post("/api/projects/decisions",decision)).json();
      const beforeRecall = await waitFor(s => !s.busy);
      for (const request of [{allProjects:true,query:"研究项目"},{projectId}]) {
        recallRequest = request;
        recallResult = undefined;
        assert.equal((await post("/api/chat",{text:"查看研究项目的已有工作，不要执行。"})).status,202);
        const after = await waitFor(s => !s.busy && Boolean(recallResult));
        assert.equal(after.focus,beforeRecall.focus);
        assert.deepEqual(after.tasks,beforeRecall.tasks);
        assert.equal(recallResult.tasks[0].projectName,"研究项目");
        assert.equal(recallResult.tasks[0].id,draft.id);
        assert.equal(recallResult.tasks[0].status,"draft");
        if (request.projectId) {
          assert.equal(recallResult.project.goal,"验证预测目标");
          assert.equal(recallResult.project.decisions[0].statement,decision.statement);
        } else assert.equal(recallResult.projects[0].id,projectId);
      }
      const unrelated = join(base, "other-project");
      mkdirSync(unrelated);
      const saved = await post("/api/projects/save",{name:"文稿编校",goal:"核对插图",directories:[unrelated]});
      assert.equal(saved.status,200);
      recallRequest = {};
      recallResult = undefined;
      assert.equal((await post("/api/chat",{text:"回顾文稿编校，不切换任务。"})).status,202);
      const afterForeign = await waitFor(s => !s.busy && Boolean(recallResult));
      assert.equal(afterForeign.focus,beforeRecall.focus);
      assert.deepEqual(afterForeign.tasks,beforeRecall.tasks);
      assert.equal(recallResult.project.goal,"核对插图");
      assert.equal(recallResult.total,0);
      const changeFocus = (action,expectedFocus)=>post("/api/tasks/control",{id:draft.id,action,expectedFocus});
      assert.equal((await changeFocus("unfocus",draft.id)).status,200);
      assert.equal((await post("/api/chat",{text:"global-discussion-710",expectedFocus:null})).status,202);
      const globalTurn = await waitFor(s=>!s.busy && s.messages.at(-1)?.text==="全局讨论已收到");
      assert.equal(globalTurn.focus,null);
      assert.deepEqual(globalTurn.tasks,afterForeign.tasks);
      assert.equal((await changeFocus("focus",null)).status,200);
      recallRequest = undefined;
      for (linkedProject of [false,true]) {
        expectedDecision = !linkedProject;
        if (linkedProject) assert.equal((await post("/api/projects/decisions",{...decision,...created,request:"retire",retired:true})).status,200);
        assert.equal((await search("decision_fixture_204",projectId)).decisions.length,expectedDecision ? 1 : 0);
        historyDirectory = library; historyHits = undefined;
        assert.equal((await post("/api/chat",{text:linkedProject ? "查询整个项目记录" : "只查询当前目录"})).status,202);
        await waitFor(s => !s.busy && Array.isArray(historyHits));
        assert.equal(historyHits.some(hit => hit.excerpt.includes(historyMarker)),linkedProject);
      }
      historyDirectory = undefined;
      await moveDraft(code, "write", originalChecks);
      const getSource = kind => fetch(app.origin + "/api/tasks/" + draft.id + "/sources/" + id + "/" + kind);
      assert.equal((await getSource("pdf")).status, 200);
      assert.equal((await post("/api/drafts/update", {id:draft.id,expectedRevision:draft.revision,patch:{sourceIds:["unknown"]}})).status, 409);
      assert.ok((await app.close()).frontendStopped); app = null;
      writeFileSync(paper, samplePdf("This page was replaced"));
      app = await openWebWorkbench(runtime, 0); await waitFor(s => s.connection === "online");
      assert.equal((await getSource("pdf")).status, 409);
      assert.ok((await (await getSource("excerpt")).text()).includes(line));
      assert.equal((await post("/api/drafts/publish", { id: draft.id, expectedRevision: draft.revision })).status, 200);
      const task = (await waitFor(s => ["ready","blocked","decision"].includes(s.tasks[0]?.status))).tasks[0];
      assert.equal(task.status, "ready", JSON.stringify(task.report)); assert.ok(workerRead);
      assert.deepEqual(task.report.sourceReads, [id]); assert.equal(task.evidence.some(x => x.command === check && x.passed), true);
      assert.deepEqual(task.evidence.filter(x => x.command === repeatCheck).map(x => x.passed), [false]);
      assert.ok(task.report.limitations.some(line => line.includes(repeatCheck)));
      assert.match(readFileSync(sourceFile,"utf8"), /t => t \+ 1/);
      assert.ok(!task.accepted);
      assert.equal((await post("/api/tasks/control", { action:"accept", id:task.id, value:"已核对修改和预测结果。" })).status,200);
      const shortcut = {text:"继续", expectedFocus:task.id, clientMessageId:"resume-completed-task"};
      const response = await (await post("/api/chat", shortcut)).json();
      assert.equal(response.handled, true);
      assert.match(response.feedback, /已结项/);
      assert.deepEqual(await (await post("/api/chat", shortcut)).json(), response);
      assert.equal((await waitFor(s=>!s.busy)).modelResponse.status, "unknown", "restart and local shortcut are not provider evidence");
      rejectModel = true;
      assert.equal((await post("/api/chat",{text:"请说明当前项目的研究目标",expectedFocus:task.id,clientMessageId:"simulate-model-error"})).status,202);
      const failed = await waitFor(s=>!s.busy && s.modelResponse.status==="failed");
      assert.equal(failed.connection, "online");
      assert.equal(failed.modelResponse.reason, "模型访问验证失败");
      assert.doesNotMatch(JSON.stringify(failed), /secret-diagnostic-example/);
      assert.ok((await app.close()).frontendStopped); app = null;
      app = await openWebWorkbench(runtime, 0);
      const restored = await waitFor(s=>s.connection==="online");
      assert.equal(restored.modelResponse.status,"unknown");
      assert.deepEqual(restored.messages.at(-1),failed.messages.at(-1));
      const original = restored.messages.findLast(m=>m.role==="user");
      assert.equal(original.text,"请说明当前项目的研究目标");
      rejectModel = false; retryCalls = 0;
      const retry = {messageId:original.id,text:original.text,clientMessageId:"reviewed-retry-after-restart"};
      const replay = await post("/api/chat/edit",retry);
      assert.equal(replay.status,202);
      const retried = await waitFor(s=>!s.busy && s.messages.at(-1)?.text==="已恢复对话");
      assert.equal(retried.modelResponse.status,"responded");
      assert.equal((await post("/api/chat/edit",retry)).status,202);
      assert.equal(retryCalls,1);
      const current = retried.messages.findLast(m=>m.role==="user");
      const prior = current.versions.find(v=>v.id!==current.versionId);
      assert.equal((await post("/api/chat/version",{messageId:current.id,versionId:prior.id})).status,200);
      const previous = await waitFor(s=>!s.busy && s.messages.at(-1)?.error);
      assert.deepEqual(previous.messages.at(-1),failed.messages.at(-1));
      assert.deepEqual(previous.tasks,restored.tasks);
      assert.equal(previous.focus,restored.focus);
    } finally {
      if (app) await app.close();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = originalAgent;
      if (originalProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = originalProxy;
      rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    }
  });
