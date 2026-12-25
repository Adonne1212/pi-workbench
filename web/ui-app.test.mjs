import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import * as helpers from './ui-core.js';

// Exercises the actual app's asynchronous event handlers with controlled HTTP.
// No layout engine, browser microphone or real Pi process is used by this fixture.
class Element {
  constructor(document, tag) { this.owner = document; this.tagName = tag.toLowerCase(); this.nodes = []; this.events = new Map(); this.dataset = {}; this.attributes = {}; this.value = ''; this.className = ''; this.hidden = false; this.disabled = false; this.scrollTop = 0; this.scrollHeight = 900; this.clientHeight = 600; }
  set id(value) { this._id = value; this.owner.ids.set(value, this); }
  get id() { return this._id || ''; }
  get children() { return this.nodes.filter(node => typeof node !== 'string'); }
  append(...nodes) { for (const node of nodes) { if (typeof node !== 'string') node.parentElement = this; this.nodes.push(node); } }
  replaceChildren(...nodes) { this.nodes.forEach(node => { if (typeof node !== 'string') node.parentElement = null; }); this.nodes = []; this.append(...nodes); }
  insertBefore(node, before) { if (node === before) return node; node.parentElement?.removeChild(node); const at = before ? this.nodes.indexOf(before) : this.nodes.length; assert.ok(at >= 0); this.nodes.splice(at, 0, node); node.parentElement=this; return node; }
  removeChild(node) { const i=this.nodes.indexOf(node); assert.ok(i>=0); this.nodes.splice(i,1); node.parentElement=null; return node; }
  set textContent(value) { this.replaceChildren(String(value)); }
  get textContent() { return this.nodes.map(node => typeof node === 'string' ? node : node.textContent).join(''); }
  get all() { return this.children.flatMap(node => [node, ...node.all]); }
  contains(node) { return this === node || this.all.includes(node); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  get classList() { return { add: name => { this.className += " " + name; }, toggle: (name, active) => { const classes = new Set(this.className.split(/\s+/).filter(Boolean)); if (active) classes.add(name); else classes.delete(name); this.className = [...classes].join(' '); } }; }
  matches(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    if (selector[0] === '#') return this.id === selector.slice(1);
    if (selector[0] === '.') return this.className.split(/\s+/).includes(selector.slice(1));
    if (selector === '[tabindex]') return this.getAttribute('tabindex') !== null;
    if (selector === 'a[href]') return this.tagName === 'a' && this.getAttribute('href') !== null;
    if (selector.endsWith('[open]')) return this.tagName === selector.slice(0, -6) && this.open;
    return this.tagName === selector;
  }
  querySelectorAll(selector) {
    if (selector.includes(',')) return this.all.filter(node => node.matches(selector));
    const parts = selector.split(' ');
    if (parts.length === 1) return this.all.filter(node => node.matches(selector));
    return this.all.filter(node => node.matches(parts.at(-1)) && (() => { let parent = node.parentElement; while (parent && parent !== this) { if (parent.matches(parts[0])) return true; parent = parent.parentElement; } return false; })());
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(name, handler) { const listeners = this.events.get(name) || []; listeners.push(handler); this.events.set(name, listeners); }
  async fire(name, extra = {}) { const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, currentTarget: this, ...extra }; if (this['on' + name]) await this['on' + name](event); for (const listener of this.events.get(name) || []) await listener(event); return event; }
  click() { if (!this.disabled) return this.fire('click'); }
  focus() { this.owner.activeElement = this; }
  setSelectionRange(start, end, direction = "none") { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; this.selectionRestores = (this.selectionRestores || 0) + 1; }
  requestSubmit() { return this.fire('submit'); }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
function fixture({ selectedSkills = [], storage = new Map(), storageFailures = new Set(), confirmPublish = () => true } = {}) {
  const document = { ids: new Map(), events: new Map(), activeElement: null, createElement(tag) { return new Element(this, tag); }, getElementById(id) { return this.ids.get(id) || null; }, addEventListener: Element.prototype.addEventListener, fire: Element.prototype.fire };
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  document.body = document.createElement('body');
  const stack = [document.body], voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] || html;
  for (const match of body.matchAll(/<\/?([a-z][\w-]*)\b([^>]*)>/gi)) {
    const tag = match[1].toLowerCase();
    if (match[0].startsWith('</')) { while (stack.length > 1 && stack.pop().tagName !== tag) {} continue; }
    const node = document.createElement(tag), attributes = match[2];
    for (const attr of attributes.matchAll(/([\w:-]+)="([^"]*)"/g)) node.setAttribute(attr[1], attr[2]);
    if (node.getAttribute('id')) node.id = node.getAttribute('id');
    node.className = node.getAttribute('class') || ''; node.hidden = /\bhidden\b/.test(attributes);
    stack.at(-1).append(node);
    if (!voidTags.has(tag) && !/\/\s*>$/.test(match[0])) stack.push(node);
  }
  const task = { id: 'draft-one', title: '论文任务', objective: '阅读论文', status: 'draft', mode: 'read', revision: 1, workflowVersion: 2, workspace: { cwd: '/project' }, steps: ['阅读材料'], acceptance: ['每项给页码'], deliverables: ['摘要'], checks: [], constraints: [], unresolved: [], selectedSkills, updatedAt: 1, notes: [], evidence: [] };
  const state = { tasks: [task], focus: task.id, messages: [{ id: 'user-one', role: 'user', at: 1, text: '一条写错的要求' }], directory: '/project', connection: 'online', busy: false, voice: { available: true, state: 'idle', recordingId: null } };
  const requests = [], timers = new Map();
  const skills = Array.from({ length: 4 }, (_, index) => ({ id: "skill" + index, name: "技能" + index, description: "用途" + index, path: "/skills/" + index + "/SKILL.md", hash: "a".repeat(64), available: true }));
  let timerId = 0, failChat = true, stopResolve, stopError = null;
  let stateValidator = null;
  let failState = false, failVoiceStatus = false, failCancel = false;
  let holdChat = false, releaseChat, holdControl = false, releaseControl, failControl = null;
  const actionReceipts = new Map();
  const json = (status, data) => ({ ok: status < 400, status, json: async () => structuredClone(data) });
  const fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null; requests.push({ url, body });
    if (url === '/api/state') {
      if (failState) return json(503, {error: '状态暂时不可用'});
      if (!stateValidator) return json(200, state);
      requests.at(-1).validator = options.headers?.['If-None-Match'];
      if (requests.at(-1).validator === stateValidator) return {status:304, ok:false};
      return {...json(200, state), headers:{get: () => stateValidator}};
    }
    if (url === '/api/dispatch') {
      state.dispatch = {paused:body.paused, version:body.expectedVersion+1};
      return json(200,state.dispatch);
    }
    if (url === '/api/search') return json(200, {branch:state.branch, tasks:[], decisions:[],
      reports:body.query==="实测 & 判断" ? [{taskId:task.id,runId:"old",historical:true,matchCount:3,excerpt:body.query,at:2}] : [],
      messages:[{id:'earlier-message',role:'user',at:1,excerpt:'早期记录',origin:Boolean(body.taskId),taskId:task.id}]});
    if (url.startsWith('/api/chat/history?')) return json(200, {branch:state.branch, more:false,
      messages:[{id:'earlier-message', role:'user', at:0, text:'早期记录'}]});
    if (url === '/api/models') return json(200,{keys:["one/a","two/nested/id"],current:state.modelKey,pinned:true});
    if (url === '/api/models/test') return json(200,{ok:true,message:"已收到预期回复。"});
    if (url === '/api/models/select') { state.modelKey = body.key; return json(200,{key:body.key}); }
    if (url === '/api/skills') return json(200, { skills });
    if (url === '/api/voice/status') return failVoiceStatus ? json(503, {error: '语音状态暂时不可用'}) : json(200, state.voice);
    if (url === '/api/chat/version') { const msg=state.messages.find(m => m.id === body.messageId); msg.versionId=body.versionId; return json(200, {ok:true}); }
    if (url === '/api/chat' || url === '/api/chat/edit') { if (holdChat) return new Promise(resolve => { releaseChat = () => { holdChat = false; resolve(json(202, { ok: true })); }; }); if (failChat) { failChat = false; return json(503, { error: '暂时断线' }); } return json(202, { ok: true }); }
    if (url === '/api/tasks/visibility') {
      const target=state.tasks.find(t=>t.id===body.id); target.hidden=body.hidden; return json(200,target);
    }
    if (url === '/api/tasks/control') {
      const target = state.tasks.find(item => item.id === body.id);
      const commit = () => {
        if (body.clientActionId && actionReceipts.has(body.clientActionId)) return json(200, target);
        if (body.action === 'focus') state.focus = target.id;
        if (body.action === 'unfocus') state.focus = null;
        if (body.action === 'note') target.notes.push(body.value);
        if (body.action === 'resume') target.status = 'queued';
        if (body.action === 'accept') { target.status = 'done'; target.accepted = { note: body.value }; }
        if (body.clientActionId) actionReceipts.set(body.clientActionId, true);
        return json(200, target);
      };
      if (body.action !== 'focus' && failControl) { const failure = failControl; failControl = null; if (failure.commit) commit(); if (failure.unknown) throw new Error('connection lost'); return json(failure.status || 409, { error: '任务已变化' }); }
      if (body.action !== 'focus' && holdControl) return new Promise(resolve => { releaseControl = () => { holdControl = false; resolve(commit()); }; });
      return commit();
    }
    if (url === '/api/drafts/update') { const target = state.tasks.find(item => item.id === body.id); if (body.expectedRevision !== target.revision) return json(409, { error: '版本已改变' }); Object.assign(target, body.patch); if (body.patch.directory) target.workspace = {...target.workspace, cwd:body.patch.directory}; target.revision++; return json(200, target); }
    if (url === '/api/drafts/publish') { const target = state.tasks.find(item => item.id === body.id); assert.equal(body.expectedRevision, target.revision); target.status = 'queued'; return json(200, target); }
    if (url === '/api/voice/start') { state.voice = { available: true, state: 'starting', recordingId: 'record-one' }; return json(200, state.voice); }
    if (url === '/api/voice/stop') { if (stopError) { state.voice.state = 'error'; return json(504, { error: '转写超时，已停止录音', code: stopError }); } return new Promise(resolve => { stopResolve = data => { state.voice.state = 'idle'; resolve(json(200, { recordingId: body.recordingId, text: data })); }; }); }
    if (url === '/api/voice/cancel') { if (failCancel) return json(503, { error: '连接中断，取消结果未确认' }); state.voice = { available: true, state: 'idle', recordingId: null }; return json(200, { cancelled: true }); }
    throw new Error('Unexpected route: ' + url);
  };
  const media = { matches: false, listeners: [], addEventListener(name, listener) { if (name === 'change') this.listeners.push(listener); } };
  const context = vm.createContext({ helpers, document, fetch, Intl, URL, crypto: { randomUUID }, navigator: { clipboard: { writeText: async () => {} } }, localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { if (storageFailures.has(key)) throw new Error("Storage unavailable"); storage.set(key, value); }, removeItem: key => storage.delete(key) }, matchMedia: () => media, window: { addEventListener() {}, confirm: confirmPublish }, confirm: () => true, setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id) });
  const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8').replace(/^import [^;]+;/, 'const { deskPlan, compareAttention, stopHeld, needsAttention, createModelView, createSearchView, createDecisionView, projectLabels, reviewRows, needsReviewReason, missingDeliverableFiles, compareExecutionOrder, combineTranscript, currentReport, changesRequested, reportReviewLabel, draftPayload, fieldsFromTask, missingDraftFields, renderMarkdown, safeExternalUrl } = helpers;');
  vm.runInContext(source, context, { filename: 'app.js' });
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
  return { document, state, task, skills, requests, storage, settle, setValidator(value) { stateValidator = value; }, setStateFailure(value) { failState = value; }, setVoiceStatusFailure(value) { failVoiceStatus = value; }, setCancelFailure(value) { failCancel = value; }, get: id => document.getElementById(id), async setMobile(value) { media.matches = value; for (const listener of media.listeners) await listener({ matches: value }); }, async poll() { const entry = [...timers].find(([, value]) => value.ms === 1100 || value.ms === 400); assert.ok(entry, 'poll timer exists'); timers.delete(entry[0]); await entry[1].fn(); await settle(); }, holdNextControl() { holdControl = true; }, releaseControl() { assert.ok(releaseControl); releaseControl(); releaseControl = null; }, failNextControl(options) { failControl = options; }, holdNextChat() { holdChat = true; }, releaseChat() { assert.ok(releaseChat, 'a held chat request exists'); releaseChat(); releaseChat = null; }, releaseVoice(text) { assert.ok(stopResolve); stopResolve(text); stopResolve = null; }, failVoice(code) { stopError = code; } };
}

test("model picker tests independently, preserves input and sends the last observed model", async () => {
  const f = fixture();
  f.state.modelKey = "one/a";
  await f.settle(); await f.poll();
  f.get("prompt").value = "还没写完"; await f.get("prompt").fire("input");
  await f.get("model-open").click();
  assert.equal(f.get("model-save").disabled, true);
  f.get("model-provider").value = "two";
  await f.get("model-provider").fire("change");
  await f.get("model-test").click();
  assert.equal(f.get("model-id").value,"nested/id");
  assert.match(f.get("model-status").textContent,/已收到预期回复/);
  assert.equal(f.state.modelKey,"one/a");
  await f.get("model-save").click();
  assert.equal(f.state.modelKey,"two/nested/id");
  assert.equal(f.get("prompt").value,"还没写完");
  assert.equal(f.requests.some(r=>r.url === "/api/chat"),false);
  await f.get("composer").fire("submit");
  assert.equal(f.requests.find(r=>r.url === "/api/chat").body.expectedModel,"two/nested/id");
});

test("live instruction retry preserves its identity across a lost reply and never becomes ordinary chat", async () => {
  const f = fixture();
  Object.assign(f.task,{status:"running",run:{id:"run-one"}});
  await f.settle(); await f.poll();
  const prompt = f.get("prompt");
  prompt.value = "只核对附录"; await prompt.fire("input");
  f.failNextControl({commit:true,unknown:true});
  await f.get("live-note").click();
  assert.equal(prompt.value,"只核对附录");
  assert.equal(f.get("live-note").textContent,"核对补充");
  await f.get("composer").fire("submit");
  assert.equal(f.requests.some(r=>r.url === "/api/chat"),false);
  await f.get("live-note").click();
  const notes = f.requests.filter(r=>r.url === "/api/tasks/control");
  assert.equal(notes.length,2);
  assert.equal(notes[0].body.expectedRun,"run-one");
  assert.equal(notes[0].body.clientActionId,notes[1].body.clientActionId);
  assert.deepEqual(f.task.notes,["只核对附录"]);
  assert.equal(prompt.value,"");
});

test("typing during a live instruction survives and the row follows delivery evidence",async()=>{
  const f=fixture();
  Object.assign(f.task,{status:"running",run:{id:"run-one"}});
  await f.settle(); await f.poll();
  const prompt = f.get("prompt");
  prompt.value="补一条引用"; await prompt.fire("input");
  f.holdNextControl();
  const submission=f.get("live-note").click(); await f.settle();
  assert.match(f.get("live-status").textContent,/正在保存/);
  prompt.value="接下来讨论"; await prompt.fire("input");
  f.releaseControl(); await submission;
  assert.equal(prompt.value,"接下来讨论");
  f.task.noteCount=1;
  f.task.run.notesQueued=1;
  await f.poll(); assert.match(f.get("live-status").textContent,/等待接收/);
  f.task.run.notesDelivered=1;
  await f.poll(); assert.match(f.get("live-status").textContent,/执行器已收到/);
  await f.get("live-pause").click();
  assert.ok(f.requests.some(r=>r.body?.action==="pause" && r.body.expectedRun==="run-one"));
  f.state.focus=null;
  await f.poll();
  assert.equal(f.get("live-task").hidden,true);
});

test("a review replaces stale queue feedback and distinguishes missing checks from zero failed checks", async () => {
  const f = fixture();
  Object.assign(f.task, {status:"blocked", checks:[]});
  await f.settle(); await f.get("task-tab").click();
  const body = f.get("detail-body");
  await body.querySelectorAll("button").find(button => button.textContent === "继续执行任务").click();
  await f.settle();
  assert.match(body.textContent, /已进入队列/);
  Object.assign(f.task, {status:"ready", run:{id:"next"}, report:{summary:"已完成", artifacts:[]}});
  await f.poll();
  assert.doesNotMatch(body.textContent, /已进入队列|0 通过，0 未通过/);
  assert.match(body.textContent, /未指定检查命令/);
  assert.match(body.textContent, /简报要求 · 摘要/);
  assert.doesNotMatch(body.textContent, /本次回报没有列出文件/);
  f.task.checks = ["node --test"];
  await f.poll();
  assert.match(body.textContent, /未收到检查回执/);
});

test("global dispatch shows recovery order across projects without disturbing the composer",async()=>{
  const f=fixture();
  f.state.modelHealth="unavailable";
  f.state.tasks.push({...f.task,id:"low",title:"论文",priority:0,status:"queued"},
    {...f.task,id:"high",title:"代码",priority:2,status:"queued"});
  await f.settle(); await f.poll();
  f.get("prompt").value="草稿"; await f.get("prompt").fire("input");
  await f.get("overview-tab").click();
  const desk=f.get("overview-body");
  assert.match(desk.textContent,/全局队列第 1 位 · 等待模型服务恢复/);
  const action=()=>desk.querySelector(".desk-dispatch").querySelector("button");
  await action().click(); await f.settle();
  assert.match(desk.textContent,/全局派发已暂停/);
  const review=desk.querySelector(".dispatch-review");
  assert.match(review.textContent,/代码.*论文/);
  review.open=true;
  f.state.modelHealth="reachable"; await f.poll();
  assert.equal(desk.querySelector(".dispatch-review").open,true);
  f.state.tasks.find(t=>t.id==="low").priority=3;
  await f.poll();
  assert.equal(desk.querySelector(".dispatch-review").open,false);
  await action().click(); await f.settle();
  assert.deepEqual(f.requests.filter(r=>r.url==="/api/dispatch").map(r=>r.body),[
    {paused:true,expectedVersion:0},{paused:false,expectedVersion:1,expectedQueue:["low","high"]}]);
  assert.equal(f.get("prompt").value,"草稿");
});

test('model failure, retry and recovery update the desk without task changes or a false disconnect', async () => {
  const f=fixture(); await f.settle(); await f.get('overview-tab').click();
  const desk=()=>f.get('overview-body').querySelectorAll('.desk-edition')[0].textContent;
  assert.match(desk(),/尚未收到当前模型的对话回复/);
  f.state.modelResponse={status:'failed',reason:'模型连接失败或超时'}; await f.poll();
  assert.match(desk(),/模型连接失败或超时/);
  assert.equal(f.get('connection').dataset.state,'warning');
  f.state.modelResponse={status:'retrying'}; await f.poll();
  assert.match(desk(),/重试模型请求/);
  f.state.modelResponse={status:'responded'}; await f.poll();
  assert.match(desk(),/上次请求已收到模型响应/);
  f.get("prompt").value="不要清空"; await f.get("prompt").fire("input");
  f.state.modelHealth="unavailable"; await f.poll();
  assert.match(desk(),/模型暂不可用/);
  assert.equal(f.get("connection").dataset.state,"warning");
  assert.match(f.get("activity-label").textContent,/重新检查/);
  f.state.modelHealth="reachable"; await f.poll();
  assert.match(desk(),/服务可达/);
  assert.equal(f.get("prompt").value,"不要清空");
  assert.equal(f.get('connection').dataset.state,'online');
});

test('unchanged polls skip rendering, schedule another poll and recover after disconnect', async () => {
  const f = fixture();
  await f.settle();
  f.setValidator('"a"');
  await f.poll();
  const label = f.get('connection-label');
  label.textContent = '检查重绘';
  await f.poll();
  assert.equal(f.requests.filter(r => r.url === '/api/state').at(-1).validator, '"a"');
  assert.equal(label.textContent, '检查重绘');
  f.setValidator('"b"');
  await f.poll();
  assert.equal(label.textContent, 'Pi 已连接');
  f.setStateFailure(true);
  await f.poll();
  assert.equal(label.textContent, '已断开');
  f.setStateFailure(false);
  await f.poll();
  assert.equal(f.requests.filter(r => r.url === '/api/state').at(-1).validator, undefined);
  assert.equal(label.textContent, 'Pi 已连接');
});

test('paging keeps the live window, preserves earlier text across polls and resets at a fork', async () => {
  const f = fixture();
  await f.settle();
  f.state.branch = 'first';
  f.state.more = true;
  await f.poll();
  const button = f.get('earlier');
  assert.equal(button.hidden, false);
  await button.click();
  assert.equal(button.hidden, true);
  const ids = () => f.get('timeline').children.map(n => n.dataset.messageId);
  assert.deepEqual(ids(), ['earlier-message','user-one']);
  f.state.messages.push({id:'reply',role:'assistant',at:2,text:'最新回复'});
  await f.poll();
  assert.deepEqual(ids(), ['earlier-message','user-one','reply']);
  f.state.branch = 'second';
  f.state.more = false;
  await f.poll();
  assert.deepEqual(ids(), ['user-one','reply']);
});

test("brief and result recall use only their task, then desk search resets its scope",async()=>{
  const f=fixture(); await f.settle();
  f.state.branch='abc';
  f.state.tasks.push({...structuredClone(f.task),id:'second',status:'done'});
  await f.poll();
  const modal=f.get('search-dialog'); modal.showModal=()=>{modal.open=true;}; modal.close=()=>{modal.open=false;};
  const open=async id=>{
    await f.get('task-list').querySelectorAll('button').find(n=>n.dataset.taskId===id).click();
    await f.get('detail-body').querySelectorAll('button').find(n=>n.textContent==='回看讨论').click();
  };
  const last=()=>f.requests.filter(r=>r.url==='/api/search').at(-1).body;
  await open(f.task.id);
  assert.match(f.get('search-results').textContent,/建稿原话 · 全局讨论/);
  assert.equal(last().taskId,f.task.id); assert.equal(last().query,''); modal.close();
  await open('second'); assert.equal(last().taskId,'second');
  f.get('record-query').value='结论'; await f.get('search-form').requestSubmit();
  assert.equal(last().query,'结论'); assert.equal(last().taskId,'second'); modal.close();
  await f.get('overview-tab').click(); await f.get('search-open').click();
  assert.equal(f.get('record-query').value,'');
  f.get('record-query').value='范围'; await f.get('search-form').requestSubmit();
  assert.equal(last().taskId,undefined);
  assert.equal(f.state.focus,f.task.id);
  assert.ok(!f.requests.some(r=>r.url==='/api/tasks/control'||r.url==='/api/chat'));
});

test("result search links to a specific historical run without changing task or chat",async()=>{
  const f=fixture(); await f.settle();
  f.state.branch="abc"; await f.poll();
  const dialog=f.get("search-dialog"); dialog.showModal=()=>{dialog.open=true;};
  await f.get("overview-tab").click(); await f.get("search-open").click();
  const query="实测 & 判断";
  f.get("record-query").value=query; await f.get("search-form").requestSubmit();
  const result=f.get("search-results");
  assert.match(result.textContent,/历史运行.*3 处命中/);
  const link=result.querySelector("a");
  assert.equal(link.href,"/api/tasks/draft-one/reports/old/open#find="+encodeURIComponent(query));
  assert.equal(link.target,"_blank");
  assert.ok(!f.requests.some(r=>r.url==="/api/tasks/control" || r.url==="/api/chat"));
});

test("search jumps to an archived message without changing the draft or focus", async () => {
  const f = fixture();
  await f.settle();
  f.state.branch = 'abc';
  f.state.more = true;
  await f.poll();
  const modal = f.get('search-dialog');
  modal.showModal = () => {modal.open = true;};
  modal.close = () => {modal.open = false;};
  f.get('prompt').value = '尚未发送的文字';
  await f.get('prompt').fire('input');
  await f.get('overview-tab').click();
  await f.get('search-open').click();
  f.get('record-query').value = '早期记录';
  await f.get('search-form').requestSubmit();
  await f.get('search-results').querySelector('.record-link').click();
  assert.equal(modal.open,false);
  assert.equal(f.document.activeElement.dataset.messageId,'earlier-message');
  assert.equal(f.get('prompt').value,'尚未发送的文字');
  assert.ok(!f.requests.some(r=>r.url === '/api/tasks/control' || r.url === '/api/chat'));
});

const editDraft = async f => {
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '编辑要求').click();
};

test("long draft lists survive an unrelated edit and browser reload without losing the final constraint",async()=>{
  const f=fixture();
  const constraints=Array.from({length:12},(_,i)=>i+"界".repeat(1100)+"禁止外发");
  f.task.constraints=constraints;
  await f.settle(); await f.get("task-tab").click(); await editDraft(f);
  const title=f.get("draft-title"); title.value="改标题"; await title.fire("input");
  const restored=fixture({storage:f.storage});
  await restored.settle(); await restored.get("task-tab").click();
  if (!restored.get("draft-constraints")) await editDraft(restored);
  const field=restored.get("draft-constraints");
  assert.equal(field.value.length,constraints.join("\n").length);
  assert.ok(field.value.endsWith("禁止外发"));
  assert.ok(!(field.maxLength>0 && field.maxLength<field.value.length));
});

test('hidden tasks leave active views and can be restored without focusing or publishing', async () => {
  const f=fixture(); await f.settle();
  const pick=(root,id) => root.querySelectorAll('button').find(n=>n.dataset.visibilityTask===id);
  await f.get('overview-tab').click();
  await pick(f.get('overview-body'),f.task.id).click(); await f.settle();
  assert.equal(f.get('task-list').querySelectorAll('.task-row').length,0);
  assert.equal(f.get('overview-body').querySelectorAll('.desk-task').length,0);
  await f.get('filter-hidden').click();
  await pick(f.get('task-list'),f.task.id).click(); await f.settle();
  await f.get('filter-all').click();
  assert.equal(f.get('task-list').querySelector('.task-row').dataset.taskId,f.task.id);
  assert.equal(f.requests.some(r=>r.url==='/api/tasks/control'||r.url.includes('/publish')),false);
});

test('the conversation result and the review use the same versioned deliverable links', async () => {
  const f=fixture(); f.task.status='ready';
  f.task.report={summary:'可以审阅',at:100,runId:'run-one',artifacts:['folder/说明.md','bundle','https://example.org/article']};
  await f.settle(); await f.get('task-tab').click();
  const expected=['/api/tasks/draft-one/artifacts/0/open?v=run-one','/api/tasks/draft-one/artifacts/1/open?v=run-one','https://example.org/article'];
  for(const root of [f.get('detail-body'),f.get('timeline')]){
    const anchors=root.querySelectorAll('.artifact-name'); assert.deepEqual(anchors.map(a=>a.href),expected);
    assert.ok(anchors.every(a=>a.target==='_blank' && a.rel.includes('noopener')));
  }
});

test("long written results open from the timeline, current review and corresponding previous run",async()=>{
  const f=fixture(); f.task.status="ready";
  f.task.report={summary:"本轮…",at:100,runId:"current",fullText:true,artifacts:[]};
  f.task.reportHistory=[{summary:"上轮…",at:50,runId:"previous",fullText:true,artifacts:[]}];
  await f.settle(); await f.get("task-tab").click();
  const links=id=>f.get(id).querySelectorAll(".artifact-name").map(a=>a.href);
  const path=run=>"/api/tasks/draft-one/reports/"+run+"/open";
  assert.deepEqual(links("timeline"),[path("current")]);
  assert.deepEqual(links("detail-body"),[path("current"),path("previous")]);
});

const editMessage = async (f, id = 'user-one') => {
  const trigger = f.get('timeline').querySelectorAll('button').find(node => node.dataset.editMessage === id);
  assert.ok(trigger, 'message edit trigger exists: ' + id); await trigger.click();
  return f.get('message-edit-input');
};
const inlineForm = f => f.get('timeline').querySelector('.message-edit-form');
const inlineAction = (f, label) => inlineForm(f)?.querySelectorAll('button').find(node => node.textContent === label);
const messageDrafts = f => JSON.parse(f.storage.get('pi-workbench:message-edits:v1') || '{"drafts":[]}');

test("timeline tracks the reviewed run without announcing metadata as a new reply", async()=>{
  const f=fixture();
  f.task.status="ready";
  f.task.report={at:2,runId:"one",summary:"第一稿",reviewStatus:"pending"};
  await f.settle(); await f.poll();
  const timeline=f.get("timeline"), card=()=>timeline.querySelector(".report-card");
  const more=f.get("new-messages"), chat=f.get("conversation");
  assert.match(card().textContent,/待审核/);
  chat.scrollTop=50;
  f.task.report.reviewStatus="changes_requested"; f.task.updatedAt++;
  await f.poll();
  assert.match(card().textContent,/已要求修改/);
  f.task.title="书目核对"; await f.poll();
  assert.match(card().textContent,/书目核对/);
  assert.equal(more.hidden,true);
  assert.equal(chat.scrollTop,50);
  f.task.report={at:3,runId:"two",summary:"第二稿",reviewStatus:"pending"};
  await f.poll();
  assert.match(card().textContent,/第二稿/);
  assert.doesNotMatch(card().textContent,/已要求修改/);
  assert.equal(more.hidden,false);
  await more.click(); chat.scrollTop=50;
  f.task.status="done"; f.task.report.reviewStatus="accepted";
  await f.poll(); assert.equal(more.hidden,true);
  f.state.messages.push({id:"actual",role:"assistant",at:4,text:"已收到"});
  await f.poll(); assert.equal(more.hidden,false);
  await more.click(); chat.scrollTop=50;
  f.state.messages.at(-1).text+="回复";
  await f.poll(); assert.equal(more.hidden,false);
});

test("hidden results do not occupy the twelve visible cards or erase the original discussion",async()=>{
  const f=fixture();
  f.state.tasks=Array.from({length:13},(_,i)=>({...f.task,id:"book-"+i,title:"书目"+i,status:"done",
    report:{at:i+3,runId:"run-"+i,summary:"结果第"+i+"版"}}));
  f.state.focus=null;
  await f.settle(); await f.poll();
  const timeline=f.get("timeline"), more=f.get("new-messages");
  assert.equal(timeline.querySelectorAll(".report-card").length,12);
  assert.doesNotMatch(timeline.textContent,/结果第0版/);
  f.get("conversation").scrollTop=50;
  f.state.tasks[12].hidden=true; await f.poll();
  assert.doesNotMatch(timeline.textContent,/结果第12版/);
  assert.match(timeline.textContent,/结果第0版/);
  assert.match(timeline.textContent,/一条写错的要求/);
  assert.equal(more.hidden,true);
  f.state.tasks[12].hidden=false; await f.poll();
  assert.match(timeline.textContent,/结果第12版/);
  assert.equal(more.hidden,true);
});

test('same-title report identifies its origin and global discussion preserves both composers', async () => {
  const f=fixture(); f.task.projectId='a'; f.task.status='running';
  f.state.projects=[{id:'a',name:'松针研究'},{id:'b',name:'云杉研究'}];
  f.state.tasks.push({...structuredClone(f.task),id:'b-task',projectId:'b',status:'ready',report:{at:2,summary:'样本已整理'}});
  await f.settle(); await f.poll();
  const input=f.get('prompt'), global=f.get('global-discussion');
  input.value='松针草稿'; await input.fire('input');
  assert.match(f.get('pane-hint').textContent,/松针研究/);
  const report=()=>f.get('timeline').querySelector('.report-card');
  assert.match(report().textContent,/云杉研究/);
  f.state.projects[1].name='云杉二期'; await f.poll();
  assert.match(report().textContent,/云杉二期/);
  await report().querySelector('button').click();
  assert.equal(global.hidden,true); assert.equal(f.state.focus,f.task.id);
  await f.get('chat-tab').click();
  assert.equal(input.value,'松针草稿');
  await global.click(); await f.settle();
  assert.equal(f.state.focus,null); assert.equal(input.value,''); assert.equal(global.hidden,true);
  assert.equal(f.requests.filter(r=>r.body?.action==='unfocus')[0].body.expectedFocus,f.task.id);
  input.value='假期安排'; await input.fire('input');
  await f.get('task-list').querySelectorAll('button').find(n=>n.dataset.taskId===f.task.id).click();
  await f.get('detail-body').querySelectorAll('button').find(n=>n.textContent==='转到对话讨论此任务').click();
  assert.equal(input.value,'松针草稿'); await global.click();
  assert.equal(input.value,'假期安排');
  assert.equal(f.task.status,'running');
  assert.equal(f.requests.filter(r=>r.url==='/api/chat').length,0);
});

test('global conversation keeps its history and shows server focus independently of the viewed task', async () => {
  const f = fixture();
  f.state.tasks.push({ ...structuredClone(f.task), id: 'finished-two', title: '材料整理', status: 'done', updatedAt: 2 });
  f.state.tasks.push({ ...structuredClone(f.task), id: 'running-three', title: '代码验证', status: 'running', updatedAt: 3 });
  f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '另一项工作的讨论仍在这里' });
  await f.settle();
  assert.equal(f.get('workspace-title').textContent, '工作台对话');
  assert.match(f.get('pane-hint').textContent, /project · 论文任务/);
  assert.equal(f.get('prompt').getAttribute('aria-describedby'), 'pane-hint');
  assert.deepEqual(f.get('task-list').querySelectorAll('.task-group-label').map(node => node.textContent), ['进行中', '需要处理', '最近完成']);

  await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === 'finished-two').click();
  await f.settle();
  assert.equal(f.get('workspace-title').textContent, '材料整理'); assert.equal(f.get('task-tab').textContent, '结果');
  assert.equal(f.state.focus, 'draft-one');
  assert.equal(f.requests.filter(item => item.body?.action === 'focus').length, 0);
  const discuss = f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '转到对话讨论此任务');
  await discuss.click(); await f.settle();
  assert.equal(f.state.focus, 'finished-two');
  assert.match(f.get('pane-hint').textContent, /project · 材料整理/);
  await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === 'finished-two').click();
  f.state.focus = 'draft-one'; await f.poll();
  assert.equal(f.get('workspace-title').textContent, '材料整理', 'viewed task does not silently follow an external focus change');
  await f.get('chat-tab').click();
  assert.equal(f.get('workspace-title').textContent, '工作台对话');
  assert.match(f.get('pane-hint').textContent, /论文任务/);
  assert.match(f.get('timeline').textContent, /一条写错的要求/); assert.match(f.get('timeline').textContent, /另一项工作的讨论仍在这里/);
  assert.equal(f.get('task-list').querySelectorAll('button').find(node => node.getAttribute('aria-current') === 'true').dataset.taskId, 'draft-one');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
  await f.get('filter-attention').click();
  assert.deepEqual(f.get('task-list').querySelectorAll('.task-row').map(node => node.dataset.taskId), ['draft-one']);
  await f.get('task-list').querySelector('button').click(); await f.settle();
  assert.equal(f.get('task-tab').textContent, '简报');
  f.state.focus = null; await f.poll(); await f.get('chat-tab').click();
  assert.match(f.get('pane-hint').textContent, /全局对话/);
  assert.doesNotMatch(f.get('pane-hint').textContent, /论文任务/);
});

test('ready results prioritize deliverables and explicit review while unconfirmed stops remain blocked', async () => {
  for (const stopUnconfirmed of [false, true]) {
    const f = fixture(); f.task.status = 'ready';
    f.task.run = { stopUnconfirmed };
    f.task.report = { summary: '完成一份摘要', artifacts: ['/project/摘要.md'], limitations: ['引用页码仍需人工核对'], rawSummary: '原始执行文字', next: '核对后审核' };
    await f.settle(); await f.get('task-tab').click();
    const body = f.get('detail-body'), actions = body.querySelector('.detail-actions');
    const primary = actions.querySelectorAll('.primary');
    const resume = actions.querySelectorAll('button').find(node => node.textContent === '继续执行任务');
    assert.deepEqual(primary.map(node => node.textContent), stopUnconfirmed ? [] : ['审核结果']);
    assert.equal(resume.disabled, stopUnconfirmed);
    const content = body.querySelector('.task-content');
    const order = content.children.filter(node => ['section', 'details'].includes(node.tagName)).map(node => node.querySelector('h3')?.textContent || node.querySelector('summary')?.textContent);
    assert.ok(order.indexOf('交付物') < order.indexOf('本次结果'));
    assert.ok(order.indexOf('本次结果') < order.indexOf('未完成或未核实事项'));
    assert.ok(order.indexOf('未完成或未核实事项') < order.indexOf('原始执行回报'));
    assert.equal(body.querySelector('.result-limitations').tagName, 'section', 'unfinished work and stop holds stay visible');
    const raw = body.querySelectorAll('details').find(node => node.querySelector('summary')?.textContent === '原始执行回报');
    assert.notEqual(raw.open, true);
    assert.match(body.querySelector('.result-deliverables').textContent, /摘要.md/);
    if (stopUnconfirmed) {
      await resume.click();
      assert.match(body.textContent, /尚未确认停止/);
      assert.equal(actions.querySelectorAll('button').some(node => node.textContent === '审核结果'), false);
      assert.equal(f.requests.some(item => item.url === '/api/tasks/control'), false);
    } else {
      await primary[0].click();
      assert.ok(body.querySelector('#action-value'));
      assert.deepEqual(body.querySelectorAll('.primary').map(node => node.textContent), ['提交审核结论'], 'the open review form has one primary action');
      assert.equal(f.requests.some(item => item.url === '/api/tasks/control' && item.body.action === 'accept'), false, 'opening the review form is not acceptance');
    }
  }
});

test('mobile task navigation contains keyboard focus and restores a usable focus target on exit', async () => {
  const f = fixture(); await f.settle(); await f.setMobile(true);
  const opener = f.get('show-tasks'), closer = f.get('hide-tasks'), main = f.get('main-workspace'), sidebar = f.get('sidebar');
  assert.equal(sidebar.inert, true); opener.focus(); await opener.click();
  assert.equal(main.inert, true); assert.equal(sidebar.inert, false);
  assert.equal(opener.getAttribute('aria-expanded'), 'true'); assert.equal(sidebar.contains(f.document.activeElement), true);
  const row = f.get('task-list').querySelector('.visibility-toggle'); row.focus();
  assert.equal((await f.document.fire('keydown', { key:'Tab' })).defaultPrevented, false);
  const models = f.get('connection'); models.focus();
  const forward = await f.document.fire('keydown', { key: 'Tab' });
  assert.equal(forward.defaultPrevented, true); assert.equal(f.document.activeElement, closer);
  closer.focus();
  const backward = await f.document.fire('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(backward.defaultPrevented, true); assert.equal(f.document.activeElement, models);
  await f.document.fire('keydown', { key: 'Escape' });
  assert.equal(main.inert, false); assert.equal(sidebar.inert, true); assert.equal(f.document.activeElement, opener);
  assert.equal(opener.getAttribute('aria-expanded'), 'false');
  await opener.click(); await closer.click(); assert.equal(f.document.activeElement, opener);
  await opener.click(); await f.get('task-list').querySelector('button').click(); await f.settle();
  assert.equal(main.inert, false); assert.equal(f.get('task-panel').hidden, false);
  assert.equal(f.document.activeElement, f.get('task-tab'));
  await opener.click(); await f.setMobile(false);
  assert.equal(main.inert, false); assert.equal(sidebar.inert, false); assert.equal(f.get('scrim').hidden, true);
  assert.equal(f.document.activeElement, f.get('task-tab'));
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
});

test('actual app preserves failed chat drafts, uses idempotent retry, preserves draft edits, and gates explicit publication', async () => {
  const f = fixture(); await f.settle();
  const prompt = f.get('prompt'); prompt.value = '先讨论'; await prompt.fire('input');
  await f.get('composer').fire('submit'); assert.equal(prompt.value, '先讨论');
  const first = f.requests.find(item => item.url === '/api/chat').body;
  await f.get('composer').fire('submit');
  const sends = f.requests.filter(item => item.url === '/api/chat'); assert.equal(sends.length, 2); assert.equal(sends[1].body.clientMessageId, first.clientMessageId); assert.equal(prompt.value, '');
  assert.equal(JSON.parse(f.storage.get('pi-workbench:composer:v2')).text, '');

  const correct = f.get('timeline').querySelector('button'); await correct.click();
  assert.equal(prompt.value, ''); assert.equal(f.get('correction-banner').hidden, true);
  const inline = f.get('message-edit-input'); assert.equal(inline.value, '一条写错的要求');
  inline.value = '更正的要求'; await inline.fire('input'); await inlineForm(f).fire('submit');
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').at(-1).body.text, '更正的要求');

  await f.get('task-tab').click();
  assert.equal(f.get('detail-body').querySelector('.draft-form'), null);
  assert.match(f.get('detail-body').textContent, /任务简报/); await editDraft(f);
  const objective = f.get('draft-objective'); objective.value = '编辑尚未保存'; await objective.fire('input'); objective.focus();
  await f.poll(); assert.equal(f.get('draft-objective'), objective); assert.equal(objective.value, '编辑尚未保存');
  f.task.revision = 2; f.task.objective = '另一个来源修改'; await f.poll();
  assert.equal(objective.value, '编辑尚未保存');
  assert.match(f.get('detail-body').textContent, /已有新版本/);
  let publish = f.get('detail-body').querySelectorAll('button').find(node => /发布/.test(node.textContent)); assert.equal(publish.disabled, true);
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '载入最新草稿').click();
  assert.equal(f.get('draft-objective').value, '另一个来源修改');
  const unresolved = f.get('draft-unresolved'); unresolved.value = '尚待讨论'; await unresolved.fire('input');
  publish = f.get('detail-body').querySelectorAll('button').find(node => /发布/.test(node.textContent)); assert.equal(publish.disabled, true);
  unresolved.value = ''; await unresolved.fire('input'); assert.equal(publish.disabled, false);
  assert.equal(f.requests.some(item => item.url === '/api/drafts/publish'), false);
  await publish.click(); await f.settle();
  assert.equal(f.task.status, 'queued'); assert.equal(f.requests.filter(item => item.url === '/api/drafts/publish').length, 1);
  assert.equal(f.requests.find(item => item.url === '/api/drafts/publish').body.expectedRevision, 3);
  f.task.status = 'ready'; f.task.report = { summary: '报告', reportedChecks: [{ id: 'AC-01', status: 'NOT_RUN', evidence: '本轮未运行' }], limitations: ['结构化报告需复核'] };
  await f.poll();
  const limitations = f.get('detail-body').querySelector('.report-limitations'); assert.ok(limitations); assert.match(limitations.textContent, /结构化报告需复核/); assert.notEqual(limitations.tagName, 'details');
  assert.match(f.get('detail-body').textContent, /逐项验收回报/); assert.match(f.get('detail-body').textContent, /未执行/);
});

test('actual voice UI waits for ready, preserves input edited during transcription, and never auto-sends', async () => {
  const f = fixture(); await f.settle(); const prompt = f.get('prompt');
  prompt.value = '原稿'; await prompt.fire('input');
  await f.get('voice-button').click(); await f.settle();
  assert.match(f.get('voice-status').textContent, /准备/); assert.equal(f.get('voice-button').disabled, true);
  f.state.voice.state = 'recording'; await f.poll();
  assert.match(f.get('voice-status').textContent, /可以说话/);
  await f.get('voice-button').click(); await f.settle();
  prompt.value = '用户正在修改'; await prompt.fire('input');
  f.releaseVoice('转写的内容'); await f.settle();
  assert.equal(prompt.value, '用户正在修改'); assert.equal(f.get('transcript-pending').hidden, false);
  assert.equal(JSON.parse(f.storage.get('pi-workbench:composer:v2')).pendingTranscript, '转写的内容');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
  await f.get('insert-transcript').click(); assert.equal(prompt.value, '用户正在修改\n转写的内容');
  assert.equal(f.get('transcript-pending').hidden, true);

  await f.get('voice-button').click(); await f.settle(); f.state.voice.state = 'recording'; await f.poll();
  await f.get('voice-button').click(); await f.settle(); await f.get('voice-cancel').click(); await f.settle();
  f.releaseVoice('取消后不该出现的文字'); await f.settle();
  assert.equal(prompt.value, '用户正在修改\n转写的内容'); assert.equal(f.get('transcript-pending').hidden, true);
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
  f.failVoice('VOICE_FINAL_TIMEOUT'); await f.get('voice-button').click(); await f.settle(); f.state.voice.state = 'recording'; await f.poll();
  await f.get('voice-button').click(); await f.settle();
  assert.equal(f.get('voice-button').textContent, '语音输入'); assert.equal(f.get('voice-button').disabled, false);
  assert.equal(f.get('voice-cancel').hidden, true); assert.match(f.get('notice').textContent, /转写超时/); assert.doesNotMatch(f.get('notice').textContent, /可.*取回/);
});


test('message context survives switching focus and a moved draft disables an open edit without losing text', async()=>{
  const f=fixture();
  f.state.messages[0].discussion={kind:'task',taskId:f.task.id};
  f.state.messages.push({role:'user',id:'later',at:2,text:'其他事',discussion:{kind:'global'}});
  f.state.focus=null; await f.settle(); await f.poll();
  const origins=()=>f.get('timeline').querySelectorAll('.message-origin').map(n=>n.textContent);
  assert.deepEqual(origins(),['project · 论文任务','全局讨论']);
  f.task.title='论文复核'; await f.poll();
  assert.equal(origins()[0],'project · 论文复核');
  const field=await editMessage(f);
  field.value='需要保留的更正'; await field.fire('input');
  f.state.messages[0].discussion={kind:'changed'}; await f.poll();
  assert.equal(field.value,'需要保留的更正');
  assert.equal(inlineAction(f,'从这里重发').disabled,true);
  assert.equal(inlineAction(f,'复制文字').hidden,false);
  assert.match(f.get('message-edit-status').textContent,/原工作区/);
  await inlineForm(f).fire('submit');
  assert.equal(f.requests.some(r=>r.url==='/api/chat/edit'),false);
});

test('saving another task brief never borrows the composer even before the next poll',async()=>{
  const f=fixture();
  const other={...structuredClone(f.task),id:'second',title:'其他任务'};
  f.state.tasks.push(other); await f.settle(); await f.poll();
  const input=f.get('prompt'); input.value='只属于论文任务'; await input.fire('input');
  await f.get('task-list').querySelectorAll('button').find(n=>n.dataset.taskId===other.id).click();
  await editDraft(f);
  await f.get('detail-body').querySelectorAll('button').find(n=>n.textContent==='保存草稿').click();
  await f.settle(); assert.equal(other.revision,2);
  await f.get('chat-tab').click();
  assert.equal(input.value,'只属于论文任务');
  assert.match(f.get('pane-hint').textContent,/论文任务/);
  await f.get('composer').fire('submit');
  assert.equal(f.requests.find(r=>r.url==='/api/chat').body.expectedFocus,f.task.id);
});

test('explicitly saving a clean draft refreshes its workspace through a revision-checked update', async () => {
  const f = fixture(); await f.settle(); await f.get('task-tab').click(); await editDraft(f);
  const save = () => f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存草稿');
  await save().click(); await f.settle();
  const first = f.requests.filter(item => item.url === '/api/drafts/update');
  assert.equal(first.length, 1); assert.equal(first[0].body.expectedRevision, 1);
  assert.equal(first[0].body.patch.directory, '/project'); assert.equal(f.task.revision, 2);
  assert.equal(f.requests.some(item => item.url === '/api/drafts/publish'), false);
  await editDraft(f);
  await save().click(); await f.settle();
  const updates = f.requests.filter(item => item.url === '/api/drafts/update');
  assert.equal(updates.length, 2); assert.equal(updates[1].body.expectedRevision, 2); assert.equal(f.task.revision, 3);
});

test('selected skills missing from the catalog remain removable and refreshed versions require explicit reselection', async () => {
  const old = { id: 'skill-old-hash', name: '旧版技能', path: '/skills/revised/SKILL.md', hash: 'b'.repeat(64) };
  const f = fixture({ selectedSkills: [old] }); await f.settle(); await f.get('task-tab').click();
  await editDraft(f);
  assert.match(f.get('detail-body').textContent, /旧版技能/); assert.match(f.get('detail-body').textContent, /已失效/);
  const publish = () => f.get('detail-body').querySelectorAll('button').find(node => /发布/.test(node.textContent));
  assert.equal(publish().disabled, true);
  const newSkill = { id: 'skill-new-hash', name: '更新后的技能', description: '更新用途', path: old.path, hash: 'c'.repeat(64), available: true };
  f.skills.splice(0, f.skills.length, newSkill);
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '刷新技能清单').click(); await f.settle();
  assert.equal(f.requests.filter(item => item.url === '/api/skills').length, 2);
  assert.match(f.get('detail-body').textContent, /旧版技能/); assert.match(f.get('detail-body').textContent, /更新后的技能/);
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '移除失效项').click();
  assert.doesNotMatch(f.get('detail-body').textContent, /旧版技能/);
  const choice = f.get('detail-body').querySelector('.skill-list').querySelector('input');
  assert.equal(choice.checked, false); choice.checked = true; await choice.fire('change');
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存草稿').click(); await f.settle();
  const saved = f.requests.filter(item => item.url === '/api/drafts/update').at(-1).body.patch.selectedSkills;
  assert.equal(saved.length, 1); assert.equal(saved[0].id, newSkill.id); assert.equal(saved[0].hash, newSkill.hash);
  assert.equal(f.task.selectedSkills.some(item => item.id === old.id), false); assert.equal(publish().disabled, false);
});

test('only the last settled failure offers a reviewed version retry without touching the main draft', async () => {
  const f=fixture(); await f.settle();
  const review=()=>f.get('timeline').querySelector('.review-failed');
  const prompt=f.get('prompt'); prompt.value='下一条需求'; await prompt.fire('input');
  f.state.messages.push({id:'answer',role:'assistant',at:2,error:true,text:'模型请求失败。'});
  f.state.busy=true; await f.poll(); assert.ok(!review());
  f.state.busy=false; f.state.deliveryUnknown=true; await f.poll(); assert.ok(!review());
  f.state.deliveryUnknown=false; await f.poll(); await review().click();
  assert.equal(f.get('message-edit-input').value,f.state.messages[0].text);
  assert.equal(prompt.value,'下一条需求');
  assert.ok(!review());
  assert.ok(!f.requests.some(r=>r.url.startsWith('/api/chat')));
  const field=f.get('message-edit-input'); field.value='已修改的要求'; await field.fire('input');
  await inlineAction(f,'稍后再改').click();
  assert.equal(review().textContent,'检查已保存的修改');
  await review().click(); assert.equal(f.get('message-edit-input').value,'已修改的要求');
  await inlineForm(f).fire('submit');
  const edits=f.requests.filter(r=>r.url==='/api/chat/edit');
  assert.equal(edits.length,1); assert.equal(edits[0].body.messageId,'user-one');
  assert.equal(prompt.value,'下一条需求');
  f.state.messages.push({id:'recovered',role:'assistant',at:3,text:'已恢复'}); await f.poll();
  assert.ok(!review());
});

test('editing an old chat is inline, preserves the main draft and never changes a running task', async () => {
  const f = fixture(); f.task.status = 'running'; await f.settle(); await f.poll();
  const prompt = f.get('prompt'); prompt.value = '原来的未发草稿'; await prompt.fire('input');
  const inline = await editMessage(f);
  assert.equal(f.get('chat-panel').hidden, false); assert.equal(prompt.value, '原来的未发草稿');
  assert.equal(inline.value, '一条写错的要求'); assert.equal(f.get('correction-banner').hidden, true);
  assert.equal(f.requests.some(item => item.url === '/api/tasks/control'), false);
  inline.value = '只更正讨论内容'; await inline.fire('input');
  await inlineForm(f).fire('submit'); await inlineForm(f).fire('submit');
  assert.equal(prompt.value, '原来的未发草稿');
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 2);
  assert.equal(f.requests.some(item => item.url === '/api/tasks/control' || item.url.includes('/api/drafts/')), false);
  assert.equal(f.task.status, 'running');
});


test('new work starts with a discussion and returning from a draft carries the current unsaved scope', async () => {
  const f = fixture(); await f.settle(); await f.get('new-task').click();
  assert.equal(f.get('chat-panel').hidden, false); assert.equal(f.get('prompt').value, '');
  assert.equal(f.document.activeElement === f.get('prompt'), true);
  assert.equal(f.requests.some(item => item.url.includes('/api/drafts/')), false);
  await f.get('task-tab').click(); await editDraft(f);
  const objective = f.get('draft-objective'); objective.value = '本次最新想法'; await objective.fire('input');
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '回到对话讨论').click(); await f.settle();
  assert.equal(f.get('chat-panel').hidden, false); assert.match(f.get('prompt').value, /draft-one/);
  assert.match(f.get('prompt').value, /本次最新想法/);
  assert.doesNotMatch(f.get('prompt').value, /"hash"|"selectedSkills"/);
  assert.equal(f.requests.some(item => item.url.includes('/api/drafts/')), false);
});

test('same-name skills have one choice and changing its source replaces the selection', async () => {
  const f = fixture();
  f.skills.splice(0, f.skills.length,
    { id: 'version-one', name: 'pdf', title: 'PDF 阅读', purpose: '处理 PDF', frequent: true, description: 'one', source: '通用', path: '/skills/one/SKILL.md', hash: 'a'.repeat(64), available: true },
    { id: 'version-two', name: 'pdf', title: 'PDF 阅读', purpose: '处理 PDF', frequent: true, description: 'two', source: 'Codex', path: '/skills/two/SKILL.md', hash: 'b'.repeat(64), available: true });
  await f.settle(); await f.get('task-tab').click(); await editDraft(f);
  const list = () => f.get('detail-body').querySelector('.skill-list');
  assert.equal(list().querySelectorAll('input').length, 1);
  let checkbox = list().querySelector('input'); checkbox.checked = true; await checkbox.fire('change');
  const variants = list().querySelector('select'); variants.value = 'version-two'; await variants.fire('change');
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存草稿').click(); await f.settle();
  assert.equal(f.task.selectedSkills.length, 1); assert.equal(f.task.selectedSkills[0].id, 'version-two');
});

test('switching inline edit targets preserves both message drafts and the main draft across reload', async () => {
  for (const original of ['原始草稿 D', '一条写错的要求']) {
    const f = fixture(); f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '历史消息 B' });
    await f.settle(); await f.poll(); f.get('prompt').value = original; await f.get('prompt').fire('input');
    let inline = await editMessage(f); inline.value = '修改 A 未发送'; await inline.fire('input');
    inline = await editMessage(f, 'user-two'); inline.value = '修改 B 未发送'; await inline.fire('input');
    assert.equal(f.get('prompt').value, original);
    const reloaded = fixture({ storage: f.storage }); await reloaded.settle();
    assert.equal(reloaded.get('prompt').value, original);
    assert.equal(reloaded.get('message-edit-input').value, '修改 B 未发送', 'active older message remains reachable even when absent from the latest response');
    assert.equal(messageDrafts(reloaded).drafts.length, 2);
    await editMessage(reloaded); assert.equal(reloaded.get('message-edit-input').value, '修改 A 未发送');
    assert.equal(reloaded.get('correction-banner').hidden, true);
    assert.equal(f.requests.some(item => item.url === '/api/chat'), false);
  }
});


test('new discussion from empty input and inline editing preserve the real draft without creating an empty backup', async () => {
  const f = fixture(); await f.settle(); await f.get('new-task').click();
  f.get('prompt').value = '讨论新工作后写好的需求 D'; await f.get('prompt').fire('input');
  await editMessage(f); f.get('message-edit-input').value = '消息 A 的新内容'; await f.get('message-edit-input').fire('input');
  const reloaded = fixture({ storage: f.storage }); await reloaded.settle();
  assert.equal(reloaded.get('prompt').value, '讨论新工作后写好的需求 D');
  assert.equal(reloaded.get('message-edit-input').value, '消息 A 的新内容');
  assert.equal(JSON.parse(reloaded.storage.get('pi-workbench:composer:v2')).backup, null);
  assert.equal(reloaded.get('correction-banner').hidden, true);
});


test('legacy empty backups give way to real text while an empty correction backup keeps its metadata', async () => {
  for (const blank of ['', '   \n']) {
    const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({ text: '已有真实需求 D', backup: { text: blank, correction: null } })]]);
    const f = fixture({ storage }); await f.settle();
    await editMessage(f); assert.equal(f.get('prompt').value, '已有真实需求 D');
    await f.get('new-task').click();
    assert.equal(JSON.parse(storage.get('pi-workbench:composer:v2')).backup.text, '已有真实需求 D');
    const reloaded = fixture({ storage }); await reloaded.settle(); await reloaded.get('restore-draft').click();
    assert.equal(reloaded.get('prompt').value, '已有真实需求 D');
  }
  const correction = { id: 'original-target', text: '原消息', at: 1 };
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({ text: '临时输入', backup: { text: '', correction } })]]);
  const f = fixture({ storage }); await f.settle();
  assert.equal(f.get('prompt').value, '临时输入'); assert.equal(f.get('correction-banner').hidden, true);
  const recovered = messageDrafts(f).drafts.find(item => item.id === 'original-target');
  assert.equal(recovered.original, '原消息'); assert.equal(recovered.text, '');
  assert.equal(JSON.parse(storage.get('pi-workbench:composer:v2')).backup, null);
  await editMessage(f, 'original-target'); assert.equal(f.get('message-edit-input').value, '');
});


test('a completed inline correction cannot displace either of two independent composer drafts', async () => {
  const f = fixture(); f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '历史消息 B' });
  await f.settle(); await f.poll(); const prompt = f.get('prompt');
  prompt.value = '原草稿 D1'; await prompt.fire('input');
  const inline = await editMessage(f); inline.value = '更正 A 的内容'; await inline.fire('input');
  await inlineForm(f).fire('submit'); await inlineForm(f).fire('submit');
  assert.equal(prompt.value, '原草稿 D1'); assert.equal(inlineForm(f), null);
  await f.get('new-task').click();
  prompt.value = '下一份真实需求 D2'; await prompt.fire('input');
  await editMessage(f, 'user-two');
  assert.equal(prompt.value, '下一份真实需求 D2');
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 2);
  const reloaded = fixture({ storage: f.storage }); await reloaded.settle();
  assert.equal(reloaded.get('prompt').value, '下一份真实需求 D2');
  assert.equal(JSON.parse(f.storage.get('pi-workbench:composer:v2')).backup.text, '原草稿 D1');
  await reloaded.get('restore-draft').click(); assert.equal(reloaded.get('prompt').value, '原草稿 D1');
  await reloaded.get('restore-draft').click(); assert.equal(reloaded.get('prompt').value, '下一份真实需求 D2');
});


test('new discussion and task discussion preserve current text beside a legacy nonempty backup', async () => {
  for (const entry of ['new-discussion', 'task-discussion']) {
    const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({
      text: '仍未发送的需求 D2', correction: null, backup: { text: '尚未处理的旧草稿 D1', correction: null },
    })]]);
    const f = fixture({ storage }); await f.settle();
    if (entry === 'new-discussion') await f.get('new-task').click();
    else {
      await f.get('task-tab').click(); await editDraft(f);
      f.get('draft-objective').value = '尚未保存的新任务要求'; await f.get('draft-objective').fire('input');
      await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '回到对话讨论').click();
    }
    assert.equal(f.get('prompt').value, '仍未发送的需求 D2', entry);
    assert.equal(f.get('notice').hidden, false, entry);
    assert.equal(f.requests.some(item => item.url === '/api/chat' || item.url.includes('/api/drafts/')), false);
    const reloaded = fixture({ storage }); await reloaded.settle();
    assert.equal(reloaded.get('prompt').value, '仍未发送的需求 D2', entry);
    assert.equal(JSON.parse(storage.get('pi-workbench:composer:v2')).backup.text, '尚未处理的旧草稿 D1');
  }
});

test('closing an inline edit keeps its changes and cannot discard two ordinary composer drafts', async () => {
  const f = fixture(); f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '历史消息 B' });
  await f.settle(); await f.poll();
  f.get('prompt').value = '暂存前的 D1'; await f.get('prompt').fire('input');
  const inline = await editMessage(f); inline.value = '暂存的修改 A'; await inline.fire('input');
  await inlineAction(f, '稍后再改').click(); assert.equal(inlineForm(f), null);
  await f.get('new-task').click(); f.get('prompt').value = '后来新写的 D2'; await f.get('prompt').fire('input');
  await editMessage(f, 'user-two');
  const reloaded = fixture({ storage: f.storage }); await reloaded.settle();
  assert.equal(reloaded.get('prompt').value, '后来新写的 D2');
  assert.equal(JSON.parse(f.storage.get('pi-workbench:composer:v2')).backup.text, '暂存前的 D1');
  await editMessage(reloaded); assert.equal(reloaded.get('message-edit-input').value, '暂存的修改 A');
  assert.equal(reloaded.get('correction-banner').hidden, true);
  assert.equal(f.requests.some(item => item.url === '/api/chat'), false);
});


test('inline editing preserves a failed ordinary submission and its retry identity', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({
    text: '需要重试的需求 D2', correction: null, backup: { text: '旧草稿 D1', correction: null },
  })]]);
  const f = fixture({ storage }); await f.settle();
  await f.get('composer').fire('submit');
  const first = f.requests.find(item => item.url === '/api/chat').body;
  await f.get('timeline').querySelectorAll('button').find(node => node.textContent === '编辑').click();
  assert.equal(f.get('prompt').value, '需要重试的需求 D2');
  assert.equal(f.get('correction-banner').hidden, true);
  await f.get('composer').fire('submit');
  const requests = f.requests.filter(item => item.url === '/api/chat');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, first);
  assert.equal(f.get('prompt').value, '');
  await f.get('restore-draft').click();
  assert.equal(f.get('prompt').value, '旧草稿 D1');
});

test('restoring beside a new ordinary draft switches the two drafts without losing either across reload', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({
    text: '新的独立需求 D2', correction: null, backup: { text: '原需求 D1', correction: null },
  })]]);
  const f = fixture({ storage }); await f.settle();
  await f.get('restore-draft').click();
  assert.equal(f.get('prompt').value, '原需求 D1');
  assert.equal(f.get('correction-banner').hidden, true);
  const reloaded = fixture({ storage }); await reloaded.settle();
  assert.equal(reloaded.get('prompt').value, '原需求 D1');
  assert.equal(reloaded.get('restore-draft').hidden, false);
  await reloaded.get('restore-draft').click();
  assert.equal(reloaded.get('prompt').value, '新的独立需求 D2');
  assert.equal(reloaded.get('correction-banner').hidden, true);
  const again = fixture({ storage }); await again.settle();
  await again.get('restore-draft').click();
  assert.equal(again.get('prompt').value, '原需求 D1');
  assert.equal(f.requests.some(item => item.url === '/api/chat'), false);
});

test('a failed draft retains the same submission identity after switching drafts and reloading', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({
    text: '发送失败后要继续的 D2', correction: null, backup: { text: '暂存的 D1', correction: null },
  })]]);
  const f = fixture({ storage }); await f.settle();
  await f.get('composer').fire('submit');
  const failedRequest = f.requests.find(item => item.url === '/api/chat').body;
  await f.get('restore-draft').click(); assert.equal(f.get('prompt').value, '暂存的 D1');
  const reloaded = fixture({ storage }); await reloaded.settle();
  await reloaded.get('restore-draft').click();
  assert.equal(reloaded.get('prompt').value, '发送失败后要继续的 D2');
  await reloaded.get('composer').fire('submit');
  await reloaded.get('composer').fire('submit');
  const retried = reloaded.requests.filter(item => item.url === '/api/chat');
  assert.equal(retried.length, 2);
  assert.deepEqual(retried[0].body, failedRequest); assert.deepEqual(retried[1].body, failedRequest);
  assert.equal(reloaded.get('prompt').value, '');
  await reloaded.get('restore-draft').click(); assert.equal(reloaded.get('prompt').value, '暂存的 D1');
});

test('an in-flight ordinary submission cannot switch drafts or start editing and preserves continued typing', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({ text: '正在发送的需求 D2', correction: null, backup: { text: '原草稿 D1', correction: null } })]]);
  const f = fixture({ storage }); await f.settle(); const prompt = f.get('prompt');
  f.holdNextChat(); const submission = f.get('composer').fire('submit'); await f.settle();
  await f.get('timeline').querySelectorAll('button').find(node => node.dataset.editMessage === 'user-one').click();
  await f.get('new-task').click(); await f.get('restore-draft').click();
  assert.equal(prompt.value, '正在发送的需求 D2'); assert.equal(inlineForm(f), null);
  assert.equal(JSON.parse(f.storage.get('pi-workbench:composer:v2')).backup.text, '原草稿 D1');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 1);
  prompt.value = '发送期间继续编辑的需求 D3'; await prompt.fire('input');
  f.releaseChat(); await submission;
  assert.equal(prompt.value, '发送期间继续编辑的需求 D3');
  await f.get('restore-draft').click(); assert.equal(prompt.value, '原草稿 D1');
  await f.get('restore-draft').click(); assert.equal(prompt.value, '发送期间继续编辑的需求 D3');
});


test('viewing an unselected skill source updates its description without selecting it', async () => {
  const f = fixture();
  f.skills.splice(0, f.skills.length,
    { id: 'a', name: 'pdf', title: '版本 A', purpose: '提取文字', description: '说明 A', source: 'A', path: '/skills/a/SKILL.md', hash: 'a'.repeat(64), available: true },
    { id: 'b', name: 'pdf', title: '版本 B', purpose: '填写表单', description: '说明 B', source: 'B', path: '/skills/b/SKILL.md', hash: 'b'.repeat(64), available: true });
  await f.settle(); await f.get('task-tab').click(); await editDraft(f);
  const list = () => f.get('detail-body').querySelector('.skill-list');
  const source = list().querySelector('select'); source.value = 'b'; await source.fire('change');
  for (const value of ['版本 B', '填写表单', '说明 B', '/skills/b/SKILL.md']) assert.ok(list().textContent.includes(value));
  assert.ok(!list().textContent.includes('说明 A')); assert.equal(list().querySelector('input').checked, false);
  const choice = list().querySelector('input'); choice.checked = true; await choice.fire('change');
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存草稿').click(); await f.settle();
  assert.equal(f.task.selectedSkills[0].id, 'b');
});

test('skill reading labels distinguish verified full text, partial output and legacy evidence', async () => {
  const f = fixture(); f.task.status = 'ready';
  f.task.run = { skillsLoaded: [
    { name: 'partial', transport: 'read', read: { fromLine: 1, toLine: 1, limit: 1, truncated: false, complete: false, version: 'unverified' } },
    { name: 'full', transport: 'read', read: { fromLine: 1, toLine: 20, truncated: false, complete: true, version: 'verified' } },
    { name: 'legacy', transport: 'read', hash: 'old-selected-hash' },
  ] };
  await f.settle(); await f.get('task-tab').click();
  const text = f.get('detail-body').textContent;
  assert.match(text, /partial · 已读取部分说明 · 第 1–1 行 · 版本未核实/);
  assert.match(text, /full · 完整说明已读取 · 第 1–20 行 · 返回内容与所选版本一致/);
  assert.match(text, /legacy · 有读取记录，完整性未核实 · 版本未核实/);
  assert.equal(text.split('完整说明已读取').length - 1, 1);
});

test('studyroom search filters task titles and preserves the original task set', async () => {
  const f = fixture(); f.state.tasks.push({ ...structuredClone(f.task), id: 'life-two', title: '每周计划', workspace: {cwd:'/个人'}, updatedAt: 3 });
  await f.settle(); assert.equal(f.get('task-list').querySelectorAll('.task-row').length, 2);
  f.get('task-search').value = '每周'; await f.get('task-search').fire('input');
  assert.equal(f.get('task-list').querySelectorAll('.task-row').length, 1);
  assert.equal(f.get('task-list').querySelector('.task-row').dataset.taskId, 'life-two');
  f.get('task-search').value = ''; await f.get('task-search').fire('input');
  assert.equal(f.get('task-list').querySelectorAll('.task-row').length, 2);
  assert.equal(f.state.tasks.length, 2);
});

test('studyroom focus preference is local and mobile still has its task drawer', async () => {
  const f = fixture(); await f.settle(); const toggle = f.get('reading-toggle'); await toggle.click();
  assert.match(f.get('workspace').className, /reading-mode/); assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(f.storage.get('pi-workbench:reading-mode'), 'true'); await f.setMobile(true);
  assert.doesNotMatch(f.get('workspace').className, /reading-mode/); await f.get('show-tasks').click();
  assert.match(f.get('workspace').className, /show-sidebar/); await f.setMobile(false);
  assert.match(f.get('workspace').className, /reading-mode/); await toggle.click(); assert.equal(toggle.getAttribute('aria-pressed'), 'false');
});

test('studyroom margin outline opens a disclosure and directs focus without issuing control requests', async () => {
  const f = fixture(); await f.settle(); await f.get('task-tab').click();
  const rail=f.get('margin-notes'); assert.match(rail.textContent, /先确认要求/);
  const link = rail.querySelectorAll('.toc-link').find(n => n.textContent.includes('工作目录与检查方式'));
  assert.ok(link); const count=f.requests.length; await link.click();
  const target = f.get('detail-body').querySelectorAll('details').find(n=>n.querySelector('summary')?.textContent==='工作目录与检查方式');
  assert.ok(target.open); assert.equal(f.document.activeElement,target); assert.equal(f.requests.length,count);
});

test('desk overview groups actual tasks, exposes stop uncertainty and is read-only until navigation', async () => {
  const f = fixture();
  f.state.tasks.push({ ...structuredClone(f.task), id:'running', title:'实际执行', status:'running', updatedAt:5 },
    { ...structuredClone(f.task), id:'held', title:'需要核实进程', status:'blocked', run:{stopUnconfirmed:true}, updatedAt:2 },
    { ...structuredClone(f.task), id:'completed', title:'已确认成果', status:'done', updatedAt:4 },
    { ...structuredClone(f.task), id:'ready', title:'等用户审阅', status:'ready', updatedAt:3 });
  await f.settle(); const before = f.requests.length; await f.get('overview-tab').click();
  assert.equal(f.get('overview-panel').hidden,false); assert.equal(f.get('chat-panel').hidden,true);
  assert.deepEqual(f.get('overview-body').querySelectorAll('.desk-number').map(n=>n.textContent),['03','01','01']);
  const rows=f.get('overview-body').querySelectorAll('.desk-task'); assert.equal(rows[0].dataset.overviewTask,'held'); assert.match(rows[0].textContent,/停止待确认/); assert.equal(f.requests.length,before);
  const ready=rows.find(n=>n.dataset.overviewTask==='ready'); ready.focus(); f.state.tasks.find(n=>n.id==='running').status='ready'; await f.poll();
  assert.deepEqual(f.get('overview-body').querySelectorAll('.desk-number').map(n=>n.textContent),['04','00','01']);
  assert.equal(f.document.activeElement.dataset.overviewTask,'ready');
  await f.get('overview-body').querySelectorAll('.desk-task').find(n=>n.dataset.overviewTask==='ready').click(); await f.settle();
  assert.equal(f.get('task-panel').hidden,false); assert.equal(f.get('workspace-title').textContent,'等用户审阅');
  assert.equal(f.requests.filter(r=>r.body?.action && r.body.action!=='focus').length,0);
});

test('brief section edit focuses correct field and preserves locally edited values', async () => {
  const f=fixture(); await f.settle(); await f.get('task-tab').click();
  const edit = name => f.get('detail-body').querySelectorAll('.section-edit').find(n=>n.getAttribute('aria-label')===name);
  await edit('修改怎样判断完成').click(); assert.equal(f.document.activeElement.id,'draft-acceptance');
  const field=f.get('draft-acceptance'); field.value='应给出原始材料与页码'; await field.fire('input');
  await f.get('detail-body').querySelectorAll('button').find(n=>n.textContent==='预览任务简报').click();
  assert.match(f.get('detail-body').textContent,/应给出原始材料与页码/);
  await edit('修改要完成什么').click(); assert.equal(f.document.activeElement.id,'draft-objective');
  assert.equal(f.get('draft-acceptance').value,'应给出原始材料与页码');
  assert.equal(f.requests.filter(r=>r.url.includes('/api/drafts/')).length,0);
});

test('review ledger distinguishes files, executor reports and unconfirmed human review', async () => {
  const f=fixture(); f.task.status='ready'; await f.settle(); await f.get('task-tab').click();
  assert.match(f.get('detail-body').querySelector('.review-ledger').textContent,/待人工审核/);
  f.task.report={summary:"初稿",reviewStatus:"changes_requested"}; await f.poll();
  assert.match(f.get('detail-body').querySelector('.review-ledger').textContent,/已要求修改/);
  assert.match(f.get('pane-hint').textContent,/继续执行后再审核/);
  f.task.status='done'; f.task.report={summary:"旧版自动完成"}; await f.poll();
  assert.match(f.get('detail-body').querySelector('.review-ledger').textContent,/无人工通过记录/);
  f.task.accepted={at:Date.now(),note:"已核对"}; await f.poll();
  assert.match(f.get('detail-body').querySelector('.review-ledger').textContent,/已通过人工审核/);
});


test('unavailable voice is compact and its dismissible explanation never starts recording', async () => {
  const f = fixture();
  f.state.voice = { available: false, state: 'unavailable', recordingId: null, message: '本机语音服务未就绪。请启动已有服务，或检查原配置的自动启动设置。' };
  await f.settle(); await f.poll();
  assert.equal(f.get('voice-status').textContent, '');
  assert.equal(f.get('voice-button').textContent, '语音未连接');
  assert.equal(f.get('voice-button').disabled, false, 'unavailable affordance can still explain how to recover');
  assert.equal(f.get('voice-help').hidden, true);
  const before = f.requests.filter(item => item.url === '/api/voice/status').length;
  await f.get('voice-button').click();
  assert.equal(f.get('voice-help').hidden, false);
  assert.match(f.get('voice-help-message').textContent, /本机语音服务未就绪/);
  assert.equal(f.get('voice-button').getAttribute('aria-expanded'), 'true');
  const recheck = f.get('voice-recheck');
  const checking = recheck.click();
  assert.equal(recheck.disabled, false, 'native disabling drops the focused recheck button in Chromium');
  assert.equal(recheck.getAttribute('aria-disabled'), 'true');
  await checking; await f.settle();
  assert.equal(recheck.getAttribute('aria-disabled'), 'false');
  assert.equal(f.requests.filter(item => item.url === '/api/voice/status').length, before + 1);
  assert.equal(f.requests.filter(item => item.url === '/api/voice/start').length, 0);
  await f.get('voice-help').fire('keydown', {key: 'Escape'});
  assert.equal(f.get('voice-help').hidden, true);
  assert.equal(f.document.activeElement, f.get('voice-button'));
  await f.poll();
  assert.equal(f.get('voice-help').hidden, true, 'polling must not reopen a dismissed explanation');
  assert.equal(f.get('voice-status').textContent, '');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
  f.get('prompt').value = '仍然可以打字'; await f.get('prompt').fire('input');
  assert.equal(f.get('send').disabled, false);
});

test('voice explanation reports failed checks and recovery without activating microphone', async () => {
  const f = fixture(); f.state.voice.available = false; f.state.voice.state = 'unavailable';
  await f.settle(); await f.poll(); await f.get('voice-button').click();
  f.setVoiceStatusFailure(true);
  await f.get('voice-recheck').click(); await f.settle();
  assert.match(f.get('voice-help-message').textContent, /无法读取/);
  assert.equal(f.get('voice-recheck').disabled, false);
  f.setVoiceStatusFailure(false); f.state.voice = { available: true, state: 'idle', recordingId: null };
  await f.get('voice-recheck').click(); await f.settle();
  assert.match(f.get('voice-help-message').textContent, /模块已就绪/);
  assert.equal(f.get('voice-button').textContent, '语音输入');
  assert.equal(f.requests.some(item => item.url === '/api/voice/start'), false);
  await f.get('voice-help-close').click();
  assert.equal(f.get('voice-help').hidden, true);
  assert.equal(f.document.activeElement, f.get('voice-button'));
});

test('ordinary notices can be dismissed and one connection outage does not reopen them on every poll', async () => {
  const f = fixture(); await f.settle();
  const prompt = f.get('prompt'); prompt.value = '保留我的文字'; await prompt.fire('input'); prompt.focus();
  f.setStateFailure(true); await f.poll();
  assert.equal(f.get('notice').hidden, false);
  assert.match(f.get('notice-message').textContent, /连接已断开/);
  f.get('notice-close').focus(); await f.get('notice-close').click();
  assert.equal(f.get('notice').hidden, true);
  assert.equal(f.document.activeElement, prompt);
  await f.poll(); await f.poll();
  assert.equal(f.get('notice').hidden, true);
  assert.equal(f.get('connection-label').textContent, '已断开', 'dismissal must not conceal the actual connection state');
  assert.equal(prompt.value, '保留我的文字'); assert.equal(f.get('send').disabled, true);
  f.setStateFailure(false); await f.poll(); assert.equal(f.get('send').disabled, false);
  f.setStateFailure(true); await f.poll();
  assert.equal(f.get('notice').hidden, false, 'a new outage is a new notification');
});

test('dismissal never hides an unconfirmed recording stop or permits sending before it resolves', async () => {
  const f = fixture(); await f.settle();
  f.get('prompt').value = '原有草稿'; await f.get('prompt').fire('input');
  await f.get('voice-button').click(); await f.settle(); f.state.voice.state = 'recording'; await f.poll();
  f.setCancelFailure(true); await f.get('voice-cancel').click(); await f.settle();
  assert.match(f.get('voice-status').textContent, /停止尚未确认/);
  assert.equal(f.get('voice-cancel').textContent, '重试停止录音');
  assert.equal(f.get('send').disabled, true);
  await f.get('notice-close').click(); assert.equal(f.get('notice').hidden, true);
  f.state.voice.state = 'unavailable'; f.state.voice.available = false; await f.poll();
  assert.match(f.get('voice-status').textContent, /停止尚未确认/);
  assert.equal(f.get('voice-cancel').hidden, false); assert.equal(f.get('send').disabled, true);
  f.setCancelFailure(false); await f.get('voice-cancel').click(); await f.settle();
  assert.equal(f.get('voice-status').textContent, ''); assert.equal(f.get('send').disabled, false);
  assert.equal(f.get('prompt').value, '原有草稿');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
});


test('inline editing supports deliberate keyboard send, IME, Escape, focus and polling without replacing the field', async () => {
  const f = fixture(); await f.settle(); const input = await editMessage(f);
  input.value = '逐字修改中的句子'; await input.fire('input'); input.focus(); input.setSelectionRange(2, 5, 'backward');
  f.get('conversation').scrollTop = 82;
  const enter = await input.fire('keydown', { key: 'Enter' }); assert.equal(enter.defaultPrevented, false);
  await input.fire('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  await input.fire('keydown', { key: 'Enter', metaKey: true, keyCode: 229 });
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 0);
  f.state.messages.push({ id: 'assistant-two', role: 'assistant', at: 2, text: '异步更新的回复' }); await f.poll();
  assert.equal(f.get('message-edit-input'), input); assert.equal(f.document.activeElement, input);
  assert.equal(input.value, '逐字修改中的句子'); assert.equal(input.selectionStart, 2); assert.equal(input.selectionEnd, 5);
  assert.equal(input.selectionDirection, 'backward'); assert.equal(input.selectionRestores, 1, 'background updates do not touch the native selection');
  assert.equal(f.get('conversation').scrollTop, 82);
  await input.fire('keydown', { key: 'Escape' });
  assert.equal(inlineForm(f), null); assert.equal(f.document.activeElement.dataset.editMessage, 'user-one');
  assert.equal(f.get('conversation').scrollTop, 82, 'closing an edit keeps the historical reading position');
  await editMessage(f); assert.equal(f.get('message-edit-input').value, '逐字修改中的句子');
  await f.get('message-edit-input').fire('keydown', { key: 'Enter', ctrlKey: true }); await f.settle();
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 1);
  assert.match(f.get('message-edit-status').textContent, /修改已保留/);
  await f.get('message-edit-input').fire('keydown', { key: 'Enter', metaKey: true }); await f.settle();
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 2); assert.equal(inlineForm(f), null);
});

test('inline retry survives reload with the same identity and changing its text starts a new submission', async () => {
  const f = fixture(); await f.settle(); f.get('prompt').value = '独立的下一条消息'; await f.get('prompt').fire('input');
  const input = await editMessage(f); input.value = '更正后的明确要求'; await input.fire('input');
  await inlineForm(f).fire('submit');
  const first = f.requests.find(item => item.url === '/api/chat/edit').body;
  const reloaded = fixture({ storage: f.storage }); await reloaded.settle();
  assert.equal(reloaded.get('message-edit-input').value, '更正后的明确要求');
  assert.equal(reloaded.get('prompt').value, '独立的下一条消息');
  await inlineForm(reloaded).fire('submit');
  assert.deepEqual(reloaded.requests.find(item => item.url === '/api/chat/edit').body, first);
  const edit = reloaded.get('message-edit-input'); edit.value = '重新决定的另一项更正'; await edit.fire('input');
  await inlineForm(reloaded).fire('submit');
  const second = reloaded.requests.filter(item => item.url === '/api/chat/edit').at(-1).body;
  assert.notEqual(second.clientMessageId, first.clientMessageId); assert.match(second.text, /重新决定的另一项更正/);
  assert.equal(reloaded.get('prompt').value, '独立的下一条消息'); assert.equal(messageDrafts(reloaded).drafts.length, 0);
});

test('in-flight inline send blocks duplicate and stale editor actions while keeping the independent composer writable', async () => {
  const f = fixture(); f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '另一条消息' });
  await f.settle(); const input = await editMessage(f); input.value = '正在发送的修改'; await input.fire('input');
  const form = inlineForm(f); const other = f.get('timeline').querySelectorAll('button').find(node => node.dataset.editMessage === 'user-two');
  f.holdNextChat(); const submission = form.fire('submit'); await f.settle();
  assert.equal(input.readOnly, true); assert.equal(inlineAction(f, '稍后再改').disabled, true);
  await form.fire('submit'); await other.click(); await input.fire('keydown', { key: 'Escape' });
  await inlineAction(f, '取消').click();
  assert.equal(inlineForm(f), form); assert.equal(messageDrafts(f).activeId, 'user-one');
  f.get('prompt').value = '同时写下的新想法'; await f.get('prompt').fire('input'); await f.get('composer').fire('submit');
  assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 1);
  f.releaseChat(); await submission;
  assert.equal(f.get('prompt').value, '同时写下的新想法'); assert.equal(inlineForm(f), null);
  await form.fire('submit'); assert.equal(f.requests.filter(item => item.url === '/api/chat/edit').length, 1, 'detached old submit handlers cannot resend');
});

test('inline drafts survive view and task switches and explicit discard removes only the selected edit', async () => {
  const f = fixture(); f.state.tasks.push({ ...structuredClone(f.task), id: 'task-two', title: '另一个任务' });
  f.state.messages.push({ id: 'user-two', role: 'user', at: 2, text: '第二条消息' }); await f.settle();
  let input = await editMessage(f); input.value = '第一条暂存'; await input.fire('input');
  await f.get('overview-tab').click(); await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === 'task-two').click(); await f.settle();
  await f.get('chat-tab').click(); assert.equal(f.get('message-edit-input'), input); assert.equal(input.value, '第一条暂存');
  input = await editMessage(f, 'user-two'); input.value = '第二条暂存'; await input.fire('input');
  await inlineAction(f, '取消').click();
  assert.deepEqual(messageDrafts(f).drafts.map(item => item.id), ['user-one']);
  await editMessage(f, 'user-two'); assert.equal(f.get('message-edit-input').value, '第二条消息');
  await editMessage(f); assert.equal(f.get('message-edit-input').value, '第一条暂存');
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
});


test('editing a previously corrected message starts with the visible prose rather than its technical envelope', async () => {
  const f = fixture(); const correction = '更正我此前的一条消息：\n\n原消息：第一版要求\n\n更正后的内容：\n\n第二版要求\n\n这是一条保留历史的新更正。已经发布的任务范围如需变化，请先明确对应任务的补充内容。';
  f.state.messages.push({ id: 'corrected-two', role: 'user', at: 2, text: correction }); await f.settle();
  const input = await editMessage(f, 'corrected-two');
  assert.equal(input.value, '第二版要求');
  assert.equal(f.get('prompt').value, '');
});

test('saved edits for older messages remain reachable after switching the active editor', async () => {
  const storage = new Map([['pi-workbench:message-edits:v1', JSON.stringify({ activeId: 'older-message', drafts: [
    { id: 'older-message', at: 0, original: '已超出当前历史窗口', text: '仍待发送的重要修改' },
    { id: 'user-one', at: 1, original: '一条写错的要求', text: '另一条修改' },
  ] })]]);
  const f = fixture({ storage }); await f.settle();
  assert.equal(f.get('message-edit-input').value, '仍待发送的重要修改');
  await editMessage(f); assert.equal(f.get('message-edit-input').value, '另一条修改');
  await editMessage(f, 'older-message'); assert.equal(f.get('message-edit-input').value, '仍待发送的重要修改');
  await inlineAction(f, '稍后再改').click(); await f.poll();
  await editMessage(f, 'older-message'); assert.equal(f.get('message-edit-input').value, '仍待发送的重要修改');
});

test('legacy correction migration requires an explicit native edit and preserves the independent composer backup', async () => {
  const pending = { id: 'legacy-retry-id', input: '旧版更正待重试', correctionKey: 'user-one' };
  const ordinaryPending = { id: 'ordinary-retry-id', input: '独立需求 D1', correctionKey: '' };
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({ text: '旧版更正待重试', correction: { id: 'user-one', text: '一条写错的要求', at: 1 }, pendingSubmission: pending, backup: { text: '独立需求 D1', correction: null, pendingSubmission: ordinaryPending } })]]);
  const f = fixture({ storage }); await f.settle();
  assert.equal(f.get('prompt').value, '独立需求 D1'); assert.equal(f.get('message-edit-input').value, '旧版更正待重试');
  assert.equal(f.get('correction-banner').hidden, true);
  const migrated = JSON.parse(storage.get('pi-workbench:composer:v2'));
  assert.equal(migrated.correction, null); assert.equal(migrated.backup, null);
  assert.deepEqual(migrated.pendingSubmission, ordinaryPending);
  await inlineForm(f).fire('submit'); const reloaded = fixture({ storage }); await reloaded.settle();
  await inlineForm(reloaded).fire('submit'); await inlineForm(reloaded).fire('submit');
  const requests=[...f.requests, ...reloaded.requests].filter(item => item.url === '/api/chat/edit');
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(item => item.body.clientMessageId)).size, 1);
  assert.notEqual(requests[0].body.clientMessageId, 'legacy-retry-id');
  assert.equal(requests[0].body.text, '旧版更正待重试');
  assert.equal(requests[0].body.messageId, 'user-one');
  assert.equal(reloaded.get('prompt').value, '独立需求 D1');
  assert.equal(JSON.parse(storage.get('pi-workbench:composer:v2')).pendingSubmission.id, 'ordinary-retry-id');
});

test('empty legacy correction and conflicting new edit both survive migration with usable recovery entries', async () => {
  const storage = new Map([
    ['pi-workbench:composer:v2', JSON.stringify({ text: '', correction: { id: 'user-one', text: '一条写错的要求', at: 1 }, backup: { text: '原来的普通草稿', correction: null } })],
    ['pi-workbench:message-edits:v1', JSON.stringify({ activeId: 'user-one', drafts: [{ id: 'user-one', at: 1, original: '一条写错的要求', text: '新版已保存的修改' }] })],
  ]);
  const f = fixture({ storage }); await f.settle();
  assert.equal(f.get('prompt').value, '原来的普通草稿'); assert.equal(f.get('message-edit-input').value, '');
  assert.equal(inlineAction(f, '从这里重发').disabled, true);
  const drafts = messageDrafts(f).drafts; assert.equal(drafts.length, 2);
  assert.ok(drafts.some(item => item.text === '新版已保存的修改')); assert.ok(drafts.some(item => item.text === '' && item.original === '一条写错的要求'));
  await editMessage(f); assert.equal(f.get('message-edit-input').value, '新版已保存的修改');
  const reloaded = fixture({ storage }); await reloaded.settle(); assert.equal(messageDrafts(reloaded).drafts.length, 2);
  assert.equal(reloaded.get('prompt').value, '原来的普通草稿');
});

test('failed edit storage cannot clear the legacy correction or its independent backup', async () => {
  const original = { text: '仍需保存的旧版更正', correction: { id: 'user-one', text: '一条写错的要求', at: 1 }, backup: { text: '不许丢的 D1', correction: null }, pendingSubmission: { id: 'recover-this-id', input: '仍需保存的旧版更正', correctionKey: 'user-one' } };
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify(original)]]);
  const f = fixture({ storage, storageFailures: new Set(['pi-workbench:message-edits:v1']) }); await f.settle();
  assert.deepEqual(JSON.parse(storage.get('pi-workbench:composer:v2')), original);
  assert.equal(f.get('prompt').value, '仍需保存的旧版更正'); assert.equal(f.get('correction-banner').hidden, false);
  assert.match(f.get('notice-message').textContent, /无法保存/);
  assert.equal(f.requests.filter(item => item.url === '/api/chat').length, 0);
});


test('return-to-edits is reachable and opening or closing an edit does not announce new messages', async () => {
  const f = fixture(); await f.settle();
  assert.equal(f.get('message-edits-return').hidden, true);
  f.get('conversation').scrollTop = 50;
  await editMessage(f); assert.equal(f.get('new-messages').hidden, true);
  f.get('message-edit-input').value = '稍后继续的修改'; await f.get('message-edit-input').fire('input');
  await inlineAction(f, '稍后再改').click();
  assert.equal(f.get('conversation').scrollTop, 50);
  assert.equal(f.get('new-messages').hidden, true);
  assert.equal(f.get('message-edits-return').hidden, false);
  await f.get('message-edits-return').click();
  assert.equal(f.get('message-edit-input').value, '稍后继续的修改');
  assert.equal(f.document.activeElement, f.get('message-edit-input'));
  assert.equal(f.get('new-messages').hidden, true);
  await inlineAction(f, '取消').click();
  assert.equal(f.get('message-edits-return').hidden, true);
});

const readyReview = async f => {
  f.task.status = 'ready'; f.task.report = { at: 11, summary: '本轮报告', artifacts: ['result.md'], artifactStates: ['saved'], reportedChecks: [{id:'AC-01',status:'PASS'}], notesDelivered: 0 };
  f.task.reviewToken = 'a'.repeat(64);
  await f.settle(); await f.get('task-tab').click();
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '审核结果').click();
};
const chooseReview = async (f, value) => { const input = f.get('review-' + value); input.checked = true; await input.fire('change'); };

test("a retained document with a format warning still needs a review reason",async()=>{
  const f=fixture(); await readyReview(f);
  const warning="PDF 文件头或结束标记缺失";
  f.task.report.artifacts=["阅读.pdf"]; f.task.report.artifactWarnings={0:warning};
  f.task.reviewToken="b".repeat(64);
  await f.poll();
  const form=f.get("detail-body").querySelector(".detail-form");
  await form.querySelectorAll("button").find(n=>n.textContent==="载入新结果").click();
  assert.match(f.get("detail-body").textContent,/1 需核对/);
  assert.match(f.get("detail-body").textContent,/PDF 文件头/);
  assert.match(f.get("timeline").querySelector(".report-card").textContent,/阅读.pdf（需核对）/);
  await chooseReview(f,"approve");
  const submit=f.get("detail-body").querySelector(".detail-form").querySelector(".primary");
  assert.equal(submit.disabled,true);
  f.get("action-value").value="已另行检查原稿";
  await f.get("action-value").fire("input");
  assert.equal(submit.disabled,false);
});

test('review requires an explicit decision, accepts without typing, and records human confirmation', async () => {
  const f = fixture(); await readyReview(f);
  let form = f.get('detail-body').querySelector('.detail-form');
  assert.equal(form.querySelectorAll('input').some(input => input.checked), false);
  assert.equal(f.get('action-value').required, false);
  assert.equal(form.querySelector('.primary').disabled, true);
  await form.fire('submit');
  assert.equal(f.requests.filter(item => item.body?.action === 'accept').length, 0);
  await chooseReview(f, 'approve');
  assert.equal(form.querySelector('.primary').disabled, false);
  await form.fire('submit');
  const sent = f.requests.find(item => item.body?.action === 'accept').body;
  assert.equal(sent.value, '人工审核：通过并结项。');
  assert.equal(sent.expectedReview, 'a'.repeat(64)); assert.match(sent.clientActionId, /^[a-f0-9-]{36}$/);
  assert.equal(f.task.status, 'done'); assert.match(f.get('detail-body').textContent, /审核结论已保存/);
});

test('revision request uses selected reasons with optional notes and never resumes automatically', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'changes');
  const form = f.get('detail-body').querySelector('.detail-form');
  assert.equal(form.querySelector('.review-reasons').hidden, false); assert.equal(form.querySelector('.primary').disabled, true);
  const reason = f.get('review-reason-evidence'); reason.checked = true; await reason.fire('change');
  assert.equal(form.querySelector('.primary').disabled, false); await form.fire('submit');
  const sent = f.requests.find(item => item.body?.action === 'note').body;
  assert.match(sent.value, /人工审核：需要修改。.*缺少验证或证据/s);
  assert.equal(sent.expectedReview, 'a'.repeat(64)); assert.equal(f.task.status, 'ready');
  assert.equal(f.requests.some(item => item.body?.action === 'accept' || item.body?.action === 'resume'), false);
  assert.match(f.get('detail-body').textContent, /补充已保存.*任务尚未继续执行/s);
});

test('review drafts survive task switching and refresh; later does not write to the task', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'changes');
  f.get('action-value').value = '保留的具体备注'; await f.get('action-value').fire('input');
  const other = { ...structuredClone(f.task), id: 'task-two', title: '第二项工作', reviewToken: 'b'.repeat(64) };
  f.state.tasks.push(other); await f.poll();
  await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === other.id).click(); await f.settle();
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '审核结果').click(); await chooseReview(f, 'approve');
  await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === f.task.id).click(); await f.settle();
  assert.equal(f.get('action-value').value, '保留的具体备注'); assert.equal(f.get('review-changes').checked, true);
  const reloaded = fixture({ storage: f.storage }); await readyReview(reloaded);
  assert.equal(reloaded.get('action-value').value, '保留的具体备注'); assert.equal(reloaded.get('review-changes').checked, true);
  await chooseReview(reloaded, 'later'); await reloaded.get('detail-body').querySelector('.detail-form').fire('submit');
  assert.equal(reloaded.task.status, 'ready'); assert.equal(reloaded.requests.some(item => item.body?.action === 'accept' || item.body?.action === 'note' || item.body?.action === 'resume'), false);
  await reloaded.get('detail-body').querySelectorAll('button').find(node => node.textContent === '审核结果').click();
  assert.equal(reloaded.get('action-value').value, '保留的具体备注'); assert.equal(reloaded.get('review-approve').checked, false);
});

test('polling preserves the active review DOM while immediately blocking stale evidence or stop holds', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'approve');
  const form = f.get('detail-body').querySelector('.detail-form'), input = f.get('action-value'); input.focus(); input.value = '不应丢失'; await input.fire('input');
  f.task.run = { id: 'new-run', stopUnconfirmed: true }; await f.poll();
  assert.equal(f.get('detail-body').querySelector('.detail-form'), form); assert.equal(f.document.activeElement, input); assert.equal(input.value, '不应丢失');
  assert.equal(form.querySelector('.primary').disabled, true); assert.match(form.querySelector('.action-status').textContent, /尚未确认停止/);
  f.task.run.stopUnconfirmed = false; f.task.reviewToken = 'b'.repeat(64); f.task.report.summary = '第二轮新报告'; await f.poll();
  assert.equal(form.querySelector('.primary').disabled, true); assert.match(form.querySelector('.action-status').textContent, /已有更新/);
  await form.fire('submit'); assert.equal(f.requests.some(item => item.body?.action === 'accept'), false);
  await form.querySelectorAll('button').find(node => node.textContent === '载入新结果').click();
  assert.match(f.get('detail-body').textContent, /第二轮新报告/); assert.equal(f.get('action-value').value, '不应丢失'); assert.equal(f.get('review-approve').checked, false);
  await chooseReview(f, 'approve'); await f.get('detail-body').querySelector('.detail-form').fire('submit');
  assert.equal(f.requests.find(item => item.body?.action === 'accept').body.expectedReview, 'b'.repeat(64));
});

test('pending review cannot double-submit and a failed request keeps local choices', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'approve'); f.holdNextControl();
  const form = f.get('detail-body').querySelector('.detail-form'); const first = form.fire('submit'); await f.settle();
  assert.equal(form.querySelector('.primary').disabled, true); await form.fire('submit');
  assert.equal(f.requests.filter(item => item.body?.action === 'accept').length, 1);
  f.releaseControl(); await first;
  const failed = fixture(); await readyReview(failed); await chooseReview(failed, 'changes');
  const reason = failed.get('review-reason-format'); reason.checked = true; await reason.fire('change'); failed.failNextControl({ unknown: false });
  await failed.get('detail-body').querySelector('.detail-form').fire('submit');
  assert.equal(failed.get('review-changes').checked, true); assert.equal(failed.get('review-reason-format').checked, true);
  assert.match(failed.get('detail-body').querySelector('.action-error').textContent, /当前选择与备注已保留/);
});

test('lost acknowledgement keeps one mutation ID across reload and verifies instead of duplicating a note', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'changes');
  f.get('action-value').value = '补充核对图表'; await f.get('action-value').fire('input'); f.failNextControl({ unknown: true, commit: true });
  await f.get('detail-body').querySelector('.detail-form').fire('submit');
  const first = f.requests.find(item => item.body?.action === 'note').body;
  assert.equal(f.task.notes.length, 1); assert.equal(f.get('detail-body').querySelector('.primary').textContent, '核对提交结果');
  assert.equal(f.get('detail-body').querySelector('.action-fields').disabled, true);
  await f.get('detail-body').querySelector('.detail-form').fire('submit');
  const sends = f.requests.filter(item => item.body?.action === 'note'); assert.equal(sends.length, 2); assert.equal(sends[1].body.clientActionId, first.clientActionId); assert.equal(f.task.notes.length, 1);
  const again = fixture(); await readyReview(again); await chooseReview(again, 'approve'); again.failNextControl({ unknown: true, commit: false }); await again.get('detail-body').querySelector('.detail-form').fire('submit');
  const original = again.requests.find(item => item.body?.action === 'accept').body.clientActionId;
  const reloaded = fixture({storage:again.storage}); await readyReview(reloaded);
  assert.equal(reloaded.get('detail-body').querySelector('.primary').textContent, '核对提交结果');
  await reloaded.get('detail-body').querySelector('.detail-form').fire('submit');
  assert.equal(reloaded.requests.find(item => item.body?.action === 'accept').body.clientActionId, original);
});

test('pending requirements block approval with an explanation while allowing further revision notes', async () => {
  const f = fixture(); await readyReview(f); f.task.pendingNoteCount = 3; await f.poll();
  await chooseReview(f, 'approve'); const form = f.get('detail-body').querySelector('.detail-form');
  assert.equal(form.querySelector('.primary').disabled, true); assert.match(form.querySelector('.action-status').textContent, /3 条补充要求未进入本次执行/);
  await form.fire('submit'); assert.equal(f.requests.some(item => item.body?.action === 'accept'), false);
  await chooseReview(f, 'changes'); f.get('action-value').value = '补充同一轮修改要求'; await f.get('action-value').fire('input');
  assert.equal(form.querySelector('.primary').disabled, false); await form.fire('submit');
  assert.equal(f.requests.filter(item => item.body?.action === 'note').length, 1); assert.equal(f.task.status, 'ready');
});

test('review storage failure does not promise recovery across a page close', async () => {
  const f = fixture(); await readyReview(f); f.storage.set = () => { throw new Error('quota exceeded'); };
  await chooseReview(f, 'approve'); f.failNextControl({unknown:true,commit:false});
  await f.get('detail-body').querySelector('.detail-form').fire('submit');
  const message = f.get('detail-body').querySelector('.action-status').textContent;
  assert.match(message, /浏览器暂时无法保存草稿，请保持此页面打开/); assert.doesNotMatch(message, /关闭页面也会保留/);
});


test('publication checks navigate to missing and collapsed fields without saving or replacing local edits', async () => {
  const f = fixture();
  f.task.objective = '保留已经讨论清楚的目标'; f.task.deliverables = [];
  f.task.checks = ['node check.mjs']; f.task.unresolved = ['先确认材料范围'];
  await f.settle(); await f.get('task-tab').click();
  const issue = key => f.get('detail-body').querySelectorAll('.draft-issue-link').find(node => node.dataset.draftTarget === key);
  assert.ok(issue('deliverables')); assert.ok(issue('unresolved')); assert.ok(issue('checks')); assert.ok(issue('mode'));
  await issue('deliverables').click();
  const deliverables = f.get('draft-deliverables');
  assert.equal(f.document.activeElement, deliverables);
  assert.equal(deliverables.getAttribute('aria-invalid'), 'true');
  assert.equal(deliverables.getAttribute('aria-describedby'), 'draft-deliverables-error');
  assert.equal(f.get('draft-deliverables-error').hidden, false);
  deliverables.value = '本机未保存的交付要求'; await deliverables.fire('input');
  assert.equal(deliverables.getAttribute('aria-invalid'), 'false'); assert.equal(f.get('draft-deliverables-error').hidden, true);
  await issue('checks').click();
  assert.equal(f.document.activeElement, f.get('draft-checks'));
  let ancestor = f.get('draft-checks').parentElement;
  while (ancestor && ancestor.tagName !== 'details') ancestor = ancestor.parentElement;
  assert.equal(ancestor.open, true, 'the collapsed boundaries become reachable');
  await issue('mode').click(); assert.equal(f.document.activeElement, f.get('draft-mode'));
  f.get('draft-mode').value = 'write'; await f.get('draft-mode').fire('change');
  assert.equal(issue('checks'), undefined); assert.equal(f.get('draft-checks').getAttribute('aria-invalid'), 'false');
  await issue('unresolved').click(); assert.equal(f.document.activeElement, f.get('draft-unresolved'));
  assert.equal(f.get('draft-deliverables'), deliverables, 'navigation within the editor keeps its DOM and value');
  assert.equal(deliverables.value, '本机未保存的交付要求'); assert.equal(f.get('draft-objective').value, '保留已经讨论清楚的目标');
  assert.equal(f.requests.some(request => request.url.startsWith('/api/drafts/') || request.url === '/api/chat'), false);
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '预览任务简报').click();
  assert.match(f.get('detail-body').textContent, /本机未保存的交付要求/);
  assert.ok(f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存并发布').disabled);
});

test('invalid skill publication check opens the actual selection and remains recoverable', async () => {
  const f = fixture({ selectedSkills: [{ id: 'missing-skill', name: '旧方法', path: '/old/SKILL.md' }] });
  await f.settle(); await f.get('task-tab').click();
  await f.get('detail-body').querySelectorAll('.draft-issue-link').find(node => node.dataset.draftTarget === 'selectedSkills').click();
  const skills = f.get('draft-selectedSkills');
  assert.equal(skills.open, true); assert.equal(f.document.activeElement, skills);
  assert.equal(skills.getAttribute('aria-invalid'), 'true'); assert.equal(f.get('draft-selectedSkills-error').hidden, false);
  await skills.querySelectorAll('button').find(node => node.textContent === '移除失效项').click();
  assert.equal(skills.getAttribute('aria-invalid'), 'false'); assert.equal(f.get('draft-selectedSkills-error').hidden, true);
  assert.equal(f.get('detail-body').querySelectorAll('.draft-issue-link').length, 0);
  assert.equal(f.requests.some(request => request.url.startsWith('/api/drafts/')), false);
});

test('publication checks map directory and per-item limits to their actual fields', async () => {
  const f = fixture();
  f.task.workspace.cwd = ''; f.state.directory = ''; f.task.constraints = ['x'.repeat(1201)];
  await f.settle(); await f.get('task-tab').click();
  const issue = key => f.get('detail-body').querySelectorAll('.draft-issue-link').find(node => node.dataset.draftTarget === key);
  await issue('directory').click(); assert.equal(f.document.activeElement, f.get('draft-directory'));
  assert.equal(f.get('draft-directory').getAttribute('aria-invalid'), 'true');
  f.get('draft-directory').value = '/project'; await f.get('draft-directory').fire('input');
  await issue('constraints').click(); assert.equal(f.document.activeElement, f.get('draft-constraints'));
  assert.match(f.get('draft-constraints-error').textContent, /每项最多 1200/);
  f.get('draft-constraints').value = '只读指定文件'; await f.get('draft-constraints').fire('input');
  assert.equal(issue('constraints'), undefined); assert.equal(f.get('draft-constraints').getAttribute('aria-invalid'), 'false');
  assert.equal(f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '保存并发布').disabled, false);
  assert.equal(f.requests.some(request => request.url.startsWith('/api/drafts/')), false);
});


test('malformed legacy correction metadata cannot crash or erase an ordinary saved draft', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({text:'新需求',backup:{text:'仍可恢复的旧需求',correction:{}}})]]);
  const f = fixture({storage}); await f.settle();
  assert.equal(f.get('prompt').value,'新需求');
  await f.get('restore-draft').click();
  assert.equal(f.get('prompt').value,'仍可恢复的旧需求');
  assert.equal(f.get('correction-banner').hidden,true);
  assert.equal(f.requests.some(item => item.url === '/api/chat'),false);
});

test('a pending task action cannot open priority and a late success preserves another task editor focus', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'changes');
  f.get('action-value').value = '待提交的修改'; await f.get('action-value').fire('input');
  const second = { ...structuredClone(f.task), id: 'pending-other', title: '另一项任务', reviewToken: 'b'.repeat(64) };
  f.state.tasks.push(second); await f.poll();
  const form = f.get('detail-body').querySelector('.detail-form');
  const priority = f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '调整优先级');
  f.holdNextControl(); const sent = form.fire('submit'); await f.settle();
  assert.equal(priority.disabled, true);
  await priority.fire('click');
  assert.equal(f.get('detail-body').querySelector('.detail-form'), form, 'the action handler also rejects a pending same-task form switch');
  assert.equal(form.dataset.actionKey.endsWith(':accept'), true);
  await f.get('task-list').querySelectorAll('button').find(node => node.dataset.taskId === second.id).click(); await f.settle();
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '补充或更正').click();
  const otherForm = f.get('detail-body').querySelector('.detail-form'), otherInput = f.get('action-value');
  otherInput.value = '另一项任务的输入'; await otherInput.fire('input'); otherInput.focus();
  f.releaseControl(); await sent;
  assert.equal(f.get('detail-body').querySelector('.detail-form'), otherForm);
  assert.equal(f.get('action-value').value, '另一项任务的输入'); assert.equal(f.document.activeElement, otherInput);
  assert.equal(JSON.parse(f.storage.get('pi-workbench:action-open:' + second.id)), 'note');
});

test('a server error after committing a review note remains uncertain and retries the same operation', async () => {
  const f = fixture(); await readyReview(f); await chooseReview(f, 'changes');
  f.get('action-value').value = '服务器回执中断的修改要求'; await f.get('action-value').fire('input');
  f.failNextControl({status:503,commit:true}); await f.get('detail-body').querySelector('.detail-form').fire('submit');
  const first = f.requests.find(item => item.body?.action === 'note').body;
  const form = f.get('detail-body').querySelector('.detail-form');
  assert.equal(f.task.notes.length, 1); assert.equal(form.querySelector('.primary').textContent, '核对提交结果');
  assert.equal(form.querySelector('.action-fields').disabled, true);
  await form.fire('submit');
  const sends = f.requests.filter(item => item.body?.action === 'note');
  assert.equal(sends.length, 2); assert.equal(sends[1].body.clientActionId, first.clientActionId);
  assert.equal(f.task.notes.length, 1); assert.equal(f.task.status, 'ready');
});


test('overview focus restoration works with a real NodeList-shaped collection after polling', async () => {
  const f=fixture(); await f.settle(); await f.get('overview-tab').click();
  const body=f.get('overview-body'), originalQuery=body.querySelectorAll.bind(body);
  const row=body.querySelector('.desk-task'); row.focus();
  body.querySelectorAll=selector => { const values=originalQuery(selector); return selector === '.desk-task' ? {length:values.length,[Symbol.iterator]:function*(){yield* values;}} : values; };
  f.task.updatedAt++; await f.poll();
  assert.equal(f.document.activeElement.dataset.overviewTask,f.task.id);
});

test('unchanged live status text is not replaced on every poll while users are editing', async () => {
  const f=fixture(); await f.settle(); await editMessage(f);
  const status=f.get('message-edit-status'), replace=status.replaceChildren.bind(status); let updates=0;
  status.replaceChildren=(...nodes)=>{updates++;replace(...nodes);};
  await f.poll(); assert.equal(updates,0);
  await inlineAction(f,'稍后再改').click(); const reviewFixture=fixture(); await readyReview(reviewFixture);
  const reviewStatus=reviewFixture.get('detail-body').querySelector('.action-status'), reviewReplace=reviewStatus.replaceChildren.bind(reviewStatus); let reviewUpdates=0;
  reviewStatus.replaceChildren=(...nodes)=>{reviewUpdates++;reviewReplace(...nodes);};
  reviewFixture.task.updatedAt++; await reviewFixture.poll(); assert.equal(reviewUpdates,0);
});

test('an edit posts only the user text to its source message and switches versions without a chat prompt', async () => {
  const f = fixture(); await f.settle();
  const input = await editMessage(f); input.value = '    第一行保留缩进。\n\n第二段。\n'; await input.fire('input');
  const form = inlineForm(f); await form.fire('submit'); await form.fire('submit');
  const edits = f.requests.filter(item => item.url === '/api/chat/edit');
  assert.equal(edits.length, 2); assert.deepEqual(edits[0].body, {
    text: input.value, messageId: 'user-one', clientMessageId: edits[1].body.clientMessageId
  });
  assert.equal(f.requests.some(item => item.url === '/api/chat'), false);
  f.state.messages[0].versions = [{id:'v1'}, {id:'v2'}]; f.state.messages[0].versionId = 'v2';
  await f.poll(); const picker = f.get('timeline').querySelector('.message-versions');
  assert.match(picker.textContent, /2 \/ 2/);
  await picker.querySelector('button').click(); await f.settle();
  assert.deepEqual(f.requests.find(item => item.url === '/api/chat/version').body, {messageId:'user-one',versionId:'v1'});
  assert.match(f.get('timeline').querySelector('.message-versions').textContent, /1 \/ 2/);
  assert.equal(f.requests.some(item => item.url === '/api/chat'), false);
});

test('streaming another answer leaves historical message DOM, keyboard focus and scroll intact', async () => {
  const f = fixture(); await f.settle();
  const timeline=f.get('timeline'), first=timeline.querySelector('article'), edit=first.querySelector('button');
  edit.focus(); f.get('conversation').scrollTop=90;
  f.state.messages.push({ id:'tail', role:'assistant', at:9, text:'一部分' }); await f.poll();
  f.state.messages[1].text += '文字'; await f.poll();
  assert.equal(first===timeline.querySelector('article'), true);
  assert.equal(timeline.contains(edit), true);
  assert.equal(f.document.activeElement===edit, true);
  assert.equal(f.get('conversation').scrollTop,90);
});

test('selecting prose near the end pauses following a streaming answer', async () => {
  const f=fixture(); await f.settle();
  f.state.messages.push({id:'answer',role:'assistant',at:2,text:'正在核对'}); await f.poll();
  const conversation=f.get('conversation'); conversation.scrollTop=290;
  const answer=f.get('timeline').querySelector('.assistant');
  f.document.getSelection=()=>({isCollapsed:false,containsNode: node=>node===f.get('timeline') || answer.contains(node)});
  f.state.messages[1].text+='，核对完成。'; await f.poll();
  assert.equal(conversation.scrollTop,290);
  assert.equal(answer.textContent.includes('核对完成'),false);
  f.document.getSelection=()=>({isCollapsed:true}); await f.poll();
  assert.equal(answer.textContent.includes('核对完成'),true);
});

test('a version switch moves keyboard focus to an available version control', async () => {
  const f=fixture(); await f.settle();
  f.state.messages[0].versions=[{id:'v1'},{id:'v2'}]; f.state.messages[0].versionId='v2';
  await f.poll();
  const picker=f.get('timeline').querySelector('.message-versions'), previous=picker.querySelector('button');
  previous.focus(); await previous.click();
  const target=f.get('timeline').querySelector('.message-versions').querySelectorAll('button')[1];
  assert.equal(target.disabled,false); assert.equal(f.document.activeElement===target,true);
});

test('acknowledging an ordinary send reads the new turn immediately and protects text typed in flight', async () => {
  const f=fixture(); await f.settle(); const prompt=f.get('prompt');
  prompt.value='已发送的文字'; await prompt.fire('input');
  const previous=f.requests.filter(req => req.url === '/api/state').length;
  f.holdNextChat(); const sending=f.get('composer').fire('submit'); await f.settle();
  prompt.value='编辑中的下一句'; await prompt.fire('input');
  f.state.messages.push({id:'received',role:'user',at:3,text:'已发送的文字'});
  f.releaseChat(); await sending;
  assert.equal(f.requests.filter(req => req.url === '/api/state').length,previous+1);
  assert.match(f.get('timeline').textContent,/已发送的文字/);
  assert.equal(prompt.value,'编辑中的下一句');
});

test('the composer reserves space below the input only for recoverable drafts', async () => {
  const f=fixture(); await f.settle(); await f.setMobile(true);
  const caption=f.get('prompt').parentElement.parentElement.querySelector('.composer-caption');
  assert.equal(caption.hidden,true);
  assert.equal(f.get('prompt').getAttribute('aria-describedby'),'pane-hint');
  const input=await editMessage(f); input.value='需要保留'; await input.fire('input');
  await input.fire('keydown',{key:'Escape'});
  assert.equal(caption.hidden,false); assert.equal(f.get('message-edits-return').hidden,false);
  await f.get('message-edits-return').click(); await inlineAction(f,'取消').click();
  assert.equal(caption.hidden,true);
});

test('both task lists follow dispatch order and find an isolated task by its original project', async () => {
  const f = fixture();
  const queued = (id, priority, createdAt) => ({ ...f.task, id, status: 'queued', priority, createdAt, updatedAt: 100 - createdAt });
  const isolated = queued('isolated', 4, 10);
  isolated.workspace = { cwd: '/worktrees/temp-slot', projectName: 'EGERIA' };
  f.state.tasks = [queued('low', 0, 1), queued('later', 4, 20), isolated, { ...queued('running', -2, 1), status: 'running' }];
  f.state.focus = null;
  await f.settle();
  await f.get('overview-tab').click();
  const rows = () => f.get('task-list').querySelectorAll('.task-row').map(row => row.dataset.taskId);
  const desk = () => f.get('overview-body').querySelectorAll('.desk-task').map(row => row.dataset.overviewTask);
  assert.deepEqual(rows(), ['running', 'isolated', 'later', 'low']);
  assert.deepEqual(desk(), rows());
  f.state.tasks[0].priority = 9;
  await f.poll();
  assert.deepEqual(desk(), ['running', 'low', 'isolated', 'later']);
  assert.deepEqual(rows(), desk());
  for (const term of ['egeria', 'temp-slot']) {
    f.get('task-search').value = term;
    await f.get('task-search').fire('input');
    assert.deepEqual(rows(), ['isolated']);
    assert.equal(f.get('task-list').querySelector('.task-dir').textContent, 'EGERIA');
  }
});

test('task drafts survive viewing, focus switches, reload and retries with their original submission id', async () => {
  const f = fixture();
  const other = { ...f.task, id: 'two', title: '第二个任务' };
  f.state.tasks.push(other);
  await f.settle();
  const prompt = f.get('prompt');
  prompt.value = '继续'; await prompt.fire('input');
  await f.get('composer').fire('submit'); // fixture rejects the first delivery
  const first = f.requests.find(r => r.url === '/api/chat').body;
  assert.equal(first.expectedFocus, f.task.id);
  await f.get('task-list').querySelectorAll('.task-row').find(row => row.dataset.taskId === other.id).click();
  assert.equal(prompt.value, '继续');
  f.state.focus = other.id; await f.poll();
  assert.equal(prompt.value, '');
  prompt.value = '另一份草稿'; await prompt.fire('input');
  const restored = fixture({ storage: f.storage });
  await restored.settle();
  assert.equal(restored.get('prompt').value, '继续');
  await restored.get('composer').fire('submit');
  assert.deepEqual(restored.requests.find(r => r.url === '/api/chat').body, first);
  restored.state.focus = other.id; await restored.poll();
  assert.equal(restored.get('prompt').value, '另一份草稿');
});

test('a late chat acknowledgement never clears the newly focused task draft', async () => {
  const f = fixture(); await f.settle();
  const prompt = f.get('prompt');
  f.state.focus = 'two'; await f.poll();
  prompt.value = 'B 的要求'; await prompt.fire('input');
  f.state.focus = f.task.id; await f.poll();
  prompt.value = 'A 的要求'; await prompt.fire('input');
  f.holdNextChat();
  const sent = f.get('composer').fire('submit');
  f.state.focus = 'two'; await f.poll();
  assert.equal(f.get('send').disabled, true);
  f.releaseChat(); await sent;
  assert.equal(prompt.value, 'B 的要求');
  f.state.focus = f.task.id; await f.poll();
  assert.equal(prompt.value, '');
});

test('legacy input adopts the first observed focus and keeps a separate global draft', async () => {
  const storage = new Map([['pi-workbench:composer:v2', JSON.stringify({ text: '旧版未发的文字' })]]);
  const f = fixture({ storage }); await f.settle();
  f.state.focus = null; await f.poll();
  assert.equal(f.get('prompt').value, '');
  f.get('prompt').value = '全局'; await f.get('prompt').fire('input');
  await f.get('composer').fire('submit');
  assert.equal(f.requests.find(r => r.url === '/api/chat').body.expectedFocus, null);
  f.state.focus = f.task.id; await f.poll();
  assert.equal(f.get('prompt').value, '旧版未发的文字');
});

test('returning from a saved brief restores its existing input without inserting a second draft', async () => {
  const f = fixture(); await f.settle();
  f.get('prompt').value = '写到一半'; await f.get('prompt').fire('input');
  await f.get('task-tab').click();
  await f.get('detail-body').querySelectorAll('button').find(node => node.textContent === '回到对话讨论').click();
  assert.equal(f.get('chat-panel').hidden, false);
  assert.equal(f.get('prompt').value, '写到一半');
  assert.equal(f.get('restore-draft').hidden, true);
});

test('transcription arriving after a focus change stays with the recording task', async () => {
  const f = fixture(); await f.settle();
  await f.get('voice-button').click(); await f.settle();
  f.state.voice.state = 'recording'; await f.poll();
  await f.get('voice-button').click(); await f.settle();
  f.get('prompt').value = '录音期间的编辑'; await f.get('prompt').fire('input');
  f.state.focus = 'two'; await f.poll();
  assert.equal(f.get('composer-owner-hint').hidden, false);
  f.releaseVoice('这段来自 A'); await f.settle();
  assert.equal(f.get('prompt').value, '');
  assert.equal(f.get('transcript-pending').hidden, true);
  f.state.focus = f.task.id; await f.poll();
  assert.equal(f.get('prompt').value, '录音期间的编辑');
  await f.get('insert-transcript').click();
  assert.equal(f.get('prompt').value, '录音期间的编辑\n这段来自 A');
});

test('a failed storage write cannot silently move unsaved input to another task', async () => {
  const storageFailures = new Set();
  const f = fixture({ storageFailures }); await f.settle();
  storageFailures.add('pi-workbench:composer:v2');
  f.get('prompt').value = '只能暂存在输入框的内容'; await f.get('prompt').fire('input');
  await f.get('global-discussion').click();
  assert.equal(f.state.focus,f.task.id);
  assert.equal(f.requests.some(r=>r.body?.action==='unfocus'),false);
  f.state.focus = null; await f.poll();
  assert.equal(f.get('send').disabled, true);
  assert.equal(f.get('prompt').value, '只能暂存在输入框的内容');
  storageFailures.clear(); await f.poll();
  assert.equal(f.get('prompt').value, '');
  f.state.focus = f.task.id; await f.poll();
  assert.equal(f.get('prompt').value, '只能暂存在输入框的内容');
});

test('review accounts for every formal criterion even with duplicate and unknown claims', async () => {
  const f=fixture(); f.task.status='ready'; f.task.acceptance=['甲条件','乙条件','丙条件'];
  f.task.report={summary:'完成',at:1,artifacts:[],reportedChecks:['AC-01','AC-01','AC-99'].map(id=>({id,status:'PASS',evidence:'自报'}))};
  await f.settle(); await f.get('task-tab').click();
  const rows=f.get('detail-body').querySelectorAll('tr').map(row=>row.textContent);
  assert.ok(rows.some(row=>/甲条件.*重复/.test(row)));
  assert.ok(rows.some(row=>/乙条件.*未回报/.test(row)));
  assert.ok(rows.some(row=>/丙条件.*未回报/.test(row)));
  assert.ok(rows.some(row=>/AC-99.*未列入简报/.test(row)));
});
test('project names distinguish same-named roots and original paths are searchable', async () => {
  const f=fixture(); f.state.tasks=['甲公司','乙公司'].map((parent,i)=>({...f.task,id:'task-'+i,title:'更新报告',
    workspace:{projectName:'portal', projectRoot:'D:/'+parent+'/portal',cwd:'D:/temporary/'+i}}));
  await f.settle();
  assert.deepEqual(f.get('task-list').querySelectorAll('.task-dir').map(n=>n.textContent).sort(), ['乙公司/portal','甲公司/portal'].sort());
  f.get('task-search').value='甲公司';await f.get('task-search').fire('input');
  assert.deepEqual(f.get('task-list').querySelectorAll('.task-row').map(row=>row.dataset.taskId), ['task-0']);
});

test("an unresolved delivery requires an explicit decision before starting a fresh request", async () => {
  const storage = new Map([["pi-workbench:composer:v2", JSON.stringify({ owner:"draft-one", text:"核对记录",
    pendingSubmission:{ id:"lost-response", input:"核对记录", correctionKey:"", uncertain:true } })]]);
  const f = fixture({storage}); await f.settle();
  assert.equal(f.get("new-submission").hidden,false);
  await f.get("new-submission").click();
  assert.equal(f.get("prompt").value,"核对记录");
  assert.equal(f.requests.some(r=>r.url==="/api/chat"),false);
  await f.get("composer").fire("submit");
  assert.notEqual(f.requests.find(r=>r.url==="/api/chat").body.clientMessageId,"lost-response");
});

test("approving incomplete evidence requires a retained explanation", async () => {
  const f = fixture(); await readyReview(f);
  f.task.report.artifactStates = ["missing"]; f.task.report.reportedChecks = [];
  await f.poll(); await chooseReview(f,"approve");
  const form = f.get("detail-body").querySelector(".detail-form"), note = f.get("action-value");
  assert.equal(form.querySelector(".primary").disabled,true);
  assert.match(form.textContent,/验收依据不完整/);
  note.value = "已线下核对原件"; await note.fire("input"); await form.fire("submit");
  assert.match(f.requests.find(item=>item.body?.action === "accept").body.value,/已线下核对原件/);
});

test('cancelling publication shows the saved binding through polling and the next publish', async () => {
  const prompts = [], f = fixture({confirmPublish:text=>{ prompts.push(text); return false; }});
  f.task.mode = 'write'; await f.settle(); await f.get('task-tab').click(); await editDraft(f);
  const directory = f.get('draft-directory'); directory.value = '/project-B'; await directory.fire('input');
  const click = async label => { await f.get('detail-body').querySelectorAll('button').find(n=>n.textContent === label).click(); await f.settle(); };
  await click('保存并发布'); await f.poll();
  assert.match(prompts[0], /project-B/);
  assert.equal(f.requests.filter(r=>r.url === '/api/drafts/publish').length, 0);
  assert.match(f.get('detail-body').textContent, /登记位置 · \/project-B/);
  await click('发布任务'); assert.equal(f.task.workspace.cwd, '/project-B'); assert.equal(f.task.status,'queued');
});

test("project overview keeps draft, global queue and current discussion independent", async () => {
  const f = fixture();
  f.state.projects = [{id:"code",name:"预测工具",goal:"对齐标签",directories:["/code"]}];
  const queued = {...f.task,id:"queued",title:"待执行的检查",projectId:"code",status:"queued",
    report:{next:"上一轮建议",summary:"上一轮结果"},priority:1};
  f.state.tasks.push(queued,{...f.task,id:"first",title:"别的检查",status:"queued",priority:2});
  f.task.unresolved = ["采用哪一版？"];
  await f.settle(); await f.poll();
  f.get("prompt").value = "未完成的草稿";
  await f.get("prompt").fire("input");
  await f.get("overview-tab").click();
  const desk = f.get("overview-body");
  assert.match(desk.textContent,/采用哪一版/);
  assert.match(desk.querySelector(".desk-first").textContent,/采用哪一版/);
  assert.equal(desk.querySelectorAll(".desk-project").length,2);
  assert.equal(desk.querySelector(".desk-lead").dataset.lead,"first");
  await desk.querySelector(".desk-project-link").click();
  assert.match(desk.textContent,/全局队列第 2 位/);
  assert.match(desk.textContent,/其他项目还有 1 项/);
  assert.doesNotMatch(desk.textContent,/上一轮/);
  f.state.tasks[2].priority = 0;
  await f.poll();
  assert.match(desk.textContent,/全局队列第 1 位/);
  f.task.run = {stopUnconfirmed:true};
  await f.poll();
  assert.match(desk.textContent,/全局队列暂不派发/);
  assert.match(desk.textContent,/等待停止确认/);
  await f.get("filter-attention").click();
  assert.equal(f.get("task-list").querySelector(".task-row").dataset.taskId,f.task.id);
  await desk.querySelector(".desk-outside").click();
  const lead = desk.querySelector(".desk-lead");
  assert.equal(lead.dataset.lead,f.task.id);
  await lead.click();
  assert.equal(f.get("task-panel").hidden,false);
  assert.equal(f.get("prompt").value,"未完成的草稿");
  assert.ok(!f.requests.some(r=>r.body?.action || r.url === "/api/chat"));
});

test('project desk restores its selection without switching the active discussion', async () => {
  const storage = new Map([['pi-workbench:desk-project',JSON.stringify('research')]]);
  const f = fixture({storage});
  f.state.projects = [{id:'research',name:'研究组',goal:'恢复上次进度',directories:['/project']}];
  f.state.tasks.push({...f.task,id:'linked',title:'关联实验',projectId:'research'});
  await f.settle(); await f.poll(); await f.get('overview-tab').click();
  assert.match(f.get('overview-body').textContent,/恢复上次进度/);
  assert.match(f.get('overview-body').textContent,/关联实验/);
  assert.doesNotMatch(f.get('overview-body').textContent,/论文任务/);
  assert.equal(f.state.focus,'draft-one');
  assert.equal(f.requests.some(request=>request.body?.action==='focus'),false);
});
