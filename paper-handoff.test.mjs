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
    const tool = (name, args) => ({ tool_calls: [{ index: 0, id: "call_" + name, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
    function answer(request) {
      const last = request.messages.at(-1);
      const previous = request.messages.findLast(m => m.role === "assistant" && m.tool_calls)?.tool_calls[0].function.name;
      if (request.tools?.some(item => item.function.name === "workbench_create")) {
        if (last.role !== "tool") return tool("workbench_read", { directory: library, path: "method.pdf", page: 2 });
        if (previous === "workbench_read") {
          const read = JSON.parse(last.content);
          assert.ok(read.content.includes(line)); id = read.sourceId;
          return tool("workbench_create", { directory: code, title: "Align prediction target", access: "write",
            objective: "Apply the selected target alignment.", steps: ["Check the excerpt and correct predict.mjs."],
            deliverables: ["predict.mjs"], acceptance: ["The target of step two is step three."], checks: [check], sourceIds: [id] });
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
      return { content: JSON.stringify({ outcome: "ready", summary: "Changed predict.mjs using method.pdf p. 2",
        artifacts: ["predict.mjs"], checks: [{id:"AC-01",status:"PASS",evidence:"numeric target check"}] }) };
    }
    const server = createServer(async (req, res) => {
      try {
        let raw = ""; for await (const chunk of req) raw += chunk;
        const request = JSON.parse(raw), delta = answer(request);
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
      const draft = (await waitFor(s => !s.busy && s.tasks[0]?.status === "draft")).tasks[0];
      assert.deepEqual(draft.sources.map(s => s.id), [id]);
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
      assert.deepEqual(task.report.sourceReads, [id]); assert.equal(task.evidence.some(x => x.command === check), true);
      assert.match(readFileSync(sourceFile,"utf8"), /t => t \+ 1/);
      assert.ok(!task.accepted);
    } finally {
      if (app) await app.close();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = originalAgent;
      if (originalProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = originalProxy;
      rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    }
  });
