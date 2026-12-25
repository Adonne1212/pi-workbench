import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { workbenchRuntime } from "./runtime.mjs";
import { openWebWorkbench } from "./web.mjs";
import { TaskStore } from "./store.mjs";
import { WorkbenchModels } from "./models.mjs";
import { inspectWorkspace } from "./workspace.mjs";

const apis = {
  responses:"openai-responses", messages:"anthropic-messages", gemini:"google-generative-ai", chat:"openai-completions",
};

function stream(api, model, text) {
  const data = event => "data: " + JSON.stringify(event) + "\n\n";
  const named = event => "event: " + event.type + "\n" + data(event);
  const usage = { input_tokens:20, output_tokens:2 };
  if (api === "messages") return [
    {type:"message_start",message:{id:"msg-test", type:"message", role:"assistant", content:[], model, usage}},
    {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text}},
    {type:"content_block_stop",index:0}, {type:"message_delta",delta:{stop_reason:"end_turn"},usage},
    {type:"message_stop"},
  ].map(named).join("");
  if (api === "gemini") return data({candidates:[{content:{role:"model",parts:[{text}]},finishReason:"STOP"}],
    usageMetadata:{promptTokenCount:20,candidatesTokenCount:2,totalTokenCount:22}});
  if (api === "responses") {
    const item = { id:"msg-test",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text,annotations:[]}] };
    const response = {id:"resp-test",model,object:"response",output:[item],status:"completed",usage:{...usage,total_tokens:22}};
    return [
      {type:"response.created",response:{...response,output:[],status:"in_progress"}},
      {type:"response.output_item.added",output_index:0,item:{...item,status:"in_progress",content:[]}},
      {type:"response.content_part.added",output_index:0,content_index:0,part:{type:"output_text",text:"",annotations:[]}},
      {type:"response.output_text.delta",output_index:0,content_index:0,delta:text},
      {type:"response.output_item.done",output_index:0,item}, {type:"response.completed",response},
    ].map(named).join("");
  }
  return data({id:"test",object:"chat.completion.chunk",created:1,model,choices:[{index:0,delta:{content:text},finish_reason:null}]}) +
    data({id:"test",object:"chat.completion.chunk",created:1,model,choices:[{index:0,delta:{},finish_reason:"stop"}]}) + "data: [DONE]\n\n";
}

async function waitFor(state, predicate) {
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    const s = await state();
    if (predicate(s)) return s;
    await delay(60);
  }
  throw new Error("Timed out waiting for the Pi workbench.");
}

test("real Pi uses four local wire formats, isolates test prompts and keeps the selected provider across restart and dispatch", {timeout:120000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-providers-")), agentDir = join(dir, "agent"), home = join(dir, "data");
  mkdirSync(agentDir);
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const api = req.url.split("/")[1];
    calls.push({api, body, path:req.url.split("?")[0]});
    const text = body.includes("Reply with PI_OK.") ? "PI_OK" : body.includes("worker-sample") ?
      JSON.stringify({outcome:"complete",summary:"worker finished",checks:[],artifacts:[]}) : "chat-" + api;
    res.writeHead(200, {"Content-Type":"text/event-stream"});
    res.end(stream(api, "sample", text));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const providers = Object.fromEntries(Object.entries(apis).map(([name, api]) => ["test-" + name, {
    api, apiKey:"local-fixture-key", baseUrl:"http://127.0.0.1:" + server.address().port + "/" + name,
    models:[{id:"sample", name:"Fixture", reasoning:false, input:["text"], contextWindow:64000, maxTokens:256}],
  }]));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({providers}));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({retry:{enabled:false}}));
  const previous = process.env.NO_PROXY;
  process.env.NO_PROXY = "127.0.0.1";
  let app;
  t.after(async () => {
    if (app) await app.close();
    server.closeAllConnections();
    server.close();
    if (previous === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = previous;
    rmSync(dir, {recursive:true,force:true,maxRetries:5});
  });
  const runtime = {...workbenchRuntime(), home, agentDir, model:"test-chat/sample", modelLocked:false};
  const state = () => fetch(app.origin + "/api/state").then(r => r.json());
  async function post(path, body, status = 200) {
    const res = await fetch(app.origin + "/api/" + path, {method:"POST",
      headers:{Origin:app.origin,"Content-Type":"application/json"}, body:JSON.stringify(body)});
    const result = await res.json();
    assert.equal(res.status,status,JSON.stringify(result));
    return result;
  }
  app = await openWebWorkbench(runtime, 0);
  let current = await waitFor(state, s => s.connection === "online");
  assert.equal(current.modelKey, runtime.model);
  const list = await fetch(app.origin + "/api/models").then(r=>r.json());
  assert.doesNotMatch(JSON.stringify(list), /local-fixture-key|127\.0\.0\.1/);
  for (const name of Object.keys(apis)) assert.ok(list.keys.includes("test-" + name + "/sample"), name);
  assert.equal(calls.length,0);
  await post("chat", {text:"private-sample-for-chat"}, 202);
  current = await waitFor(state, s => !s.busy && s.messages.at(-1)?.text === "chat-chat");
  const original = current.messages;
  for (const name of Object.keys(apis)) {
    const key = "test-" + name + "/sample";
    const probe = await post("models/test", {key});
    assert.equal(probe.ok,true,name + ": " + probe.message + " / " + calls.at(-1)?.path);
    assert.equal(calls.at(-1).api,name);
    assert.match(calls.at(-1).body,/Reply with PI_OK/);
    assert.doesNotMatch(calls.at(-1).body,/private-sample|workbench_tasks|workbench_read|AGENTS\.md|<cwd>|pi-probe-|wb-providers-/);
    assert.deepEqual((await state()).messages, original);
  }
  assert.equal(calls.length, 5);
  for (const name of ["responses", "gemini"]) {
    const key = "test-" + name + "/sample";
    await post("models/select", {key,expectedModel: current.modelKey});
    await post("chat", {text:"switch-check-" + name,expectedModel:key},202);
    current = await waitFor(state,s => !s.busy && s.messages.at(-1)?.text === "chat-" + name);
    assert.equal(calls.at(-1).api,name);
  }
  const key = "test-messages/sample";
  await post("models/select",{key, expectedModel:current.modelKey});
  assert.equal((await state()).modelResponse.status, "unknown");
  await post("chat",{text:"switch-check",expectedModel:key},202);
  await waitFor(state,s => !s.busy && s.messages.at(-1)?.text === "chat-messages");
  assert.equal(calls.at(-1).api,"messages");
  // The edited turn originally belonged to a different provider.
  const first = original.find(message => message.role === "user");
  await post("chat/edit", {messageId:first.id, text:"replacement", expectedModel:key, clientMessageId:"edit-provider-1"}, 202);
  current = await waitFor(state,s => !s.busy && s.messages.some(m => m.text === "replacement") && s.messages.at(-1)?.text === "chat-messages");
  assert.equal(current.modelKey, key);
  assert.equal(calls.at(-1).api, "messages");
  assert.match(calls.at(-1).body, /replacement/);
  assert.doesNotMatch(calls.at(-1).body, /private-sample/);
  await app.close();
  runtime.model = readFileSync(join(home, "model.txt"), "utf8").trim();
  app = await openWebWorkbench(runtime,0);
  current = await waitFor(state,s => s.connection === "online");
  assert.equal(current.modelKey,key);
  const project = join(dir, "project");
  mkdirSync(project);
  const store = new TaskStore(home);
  try {
    store.create({title:"worker-sample",objective:"worker-sample",mode:"read",acceptance:["Read"],workspace:inspectWorkspace(project, "read")});
  } finally { store.close(); }
  const done = await waitFor(state,s => s.tasks[0]?.report);
  assert.equal(done.tasks[0].report.model,key,done.tasks[0].report.summary);
  assert.equal(done.tasks[0].report.summary,"worker finished");
  assert.equal(calls.at(-1).api,"messages");
});

test("an unavailable pin keeps the desk accessible, blocks dispatch and permits explicit recovery", async t => {
  const home = mkdtempSync(join(tmpdir(), "wb-lost-model-"));
  const store = new TaskStore(home);
  t.after(() => {store.close();rmSync(home, {recursive:true, force:true});});
  const models = new WorkbenchModels({home,model:"lost/old"},store);
  const actual = {provider:"configured",id:"available"};
  const chat = { connection:"online", request:async type => {
    if (type === "get_available_models") return {models:[actual]};
    if (type === "get_state") return {model:actual};
    assert.equal(type, "set_model");
  }};
  await models.initialize(chat, actual);
  assert.equal(models.key,null);
  await assert.rejects(models.requireReady(), {code:"MODEL_REQUIRED"});
  await models.change(chat,{}, {key:"configured/available",expectedModel:null});
  assert.equal(store.read().webModel,"configured/available");
  assert.equal(readFileSync(join(home,"model.txt"),"utf8").trim(),"configured/available");
});

test("if saving a pin fails, the prior provider is restored before another prompt is allowed", async t => {
  const home = mkdtempSync(join(tmpdir(), "wb-pin-error-"));
  const store = new TaskStore(home);
  t.after(() => { store.close(); rmSync(home, {recursive:true,force:true}); });
  mkdirSync(join(home, "model.txt"));
  const models = new WorkbenchModels({home,model:"one/a"}, store);
  const entries = [{provider:"one",id:"a"}, {provider:"two",id:"b"}];
  let current = entries[0];
  const chat = { connection:"online", request:async (type, args) => {
    if (type === "get_available_models") return {models:entries};
    if (type === "get_state") return {model:current};
    if (type === "set_model") current = entries.find(m => m.provider === args.provider);
  }};
  await models.initialize(chat,current);
  await assert.rejects(models.change(chat,{}, {key:"two/b",expectedModel:"one/a"}), /未保存/);
  await models.requireReady("one/a");
  assert.equal(current.provider, "one");
  assert.equal(store.read().webModel, "one/a");
});

test("switching is locked by an environment pin, active chat or uncertain RPC", async t => {
  const home = mkdtempSync(join(tmpdir(),"wb-pin-"));
  const store = new TaskStore(home);
  t.after(() => {store.close();rmSync(home,{recursive:true,force:true});});
  const runtime = { home, modelLocked:true, model:"a/one" };
  const selection = new WorkbenchModels(runtime,store);
  const old = {provider:"a",id:"one"};
  const chat = {connection:"online",request:async type => {
    if (type === "get_available_models") return {models:[old,{provider:"b",id:"two"}]};
    throw Object.assign(new Error("timeout"),{code:"RPC_TIMEOUT"});
  }};
  await selection.initialize(chat,old);
  const change = () => selection.change(chat,{}, {expectedModel:"a/one",key:"b/two"});
  await assert.rejects(change,/PI_WORKBENCH_MODEL/);
  runtime.modelLocked = false;
  chat.busy = true;
  await assert.rejects(change,/对话/);
  chat.busy = false;
  await assert.rejects(change,/timeout/);
  assert.equal(selection.key,null);
  assert.equal(store.read().webModel,null);
  await assert.rejects(selection.requireReady(),{code:"MODEL_REQUIRED"});
});
