#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startWorkbench, workbenchRuntime } from "./runtime.mjs";
import { WorkbenchModels } from "./models.mjs";
import { probeModel } from "./model-probe.mjs";
import { TaskStore, reviewToken, isTaskHidden, visibilityVersion } from "./store.mjs";
import { inspectDelivery, deliverDocument, recoveryOptions, recoverTask } from "./handoff.mjs";
import { inspectWorkspace, isBranchBlock } from "./workspace.mjs";
import { createJsonLineReader, MessageAccumulator, modelEvent } from "./rpc-stream.mjs";
import { selectSources, sourceLabel } from "./paper-sources.mjs";
import { servePaperSource } from "./paper-view.mjs";
import { serveArtifact, serveReportText } from "./artifacts.mjs";
import { compactionUpdate } from "./compaction.mjs";
import { listExistingSkills, verifySelectedSkills } from "./skills.mjs";
import { recheckStopped } from "./stop-recovery.mjs";
import { VoiceBridge } from "./voice.mjs";
import { workerReport } from "./prompt.mjs";
import { ChatReceipts } from "./chat-receipts.mjs";
import { readEarlier, transcript } from "./chat-history.mjs";
import { searchRecords } from "./record-search.mjs";
import { ChatVersions } from "./chat-versions.mjs";

const assets = new Map([
  ["/artifact-reader.js", ["artifact-reader.js", "text/javascript; charset=utf-8"]],
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/task-rules.js", ["task-rules.js", "text/javascript; charset=utf-8"]],
  ["/report-search.js", ["report-search.js", "text/javascript; charset=utf-8"]],
  ["/search-view.js", ["search-view.js", "text/javascript; charset=utf-8"]],
  ["/decision-view.js", ["decision-view.js", "text/javascript; charset=utf-8"]],
  ["/model-view.js", ["model-view.js", "text/javascript; charset=utf-8"]],
  ["/ui-core.js", ["ui-core.js", "text/javascript; charset=utf-8"]],
]);

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

export class PiConversation {
  modelResponse = { status:"unknown" };
  lastModelResponse = this.modelResponse;
  connection = "starting";
  accumulator = new MessageAccumulator();
  busy = false;
  activity = "";
  compaction = null;
  compactRequest = false;
  turnActive = false;
  pending = new Map();
  submissions = new Map();
  settledCount = 0;
  deliveryUnknown = false;

  constructor(child, model, db, store, models) {
    this.models = models;
    this.store = store;
    this.receipts = db && new ChatReceipts(db);
    this.child = child;
    this.model = model;
    this.db = db;
    db?.exec("CREATE TABLE IF NOT EXISTS compaction_feedback (session TEXT PRIMARY KEY, phase TEXT NOT NULL, message TEXT NOT NULL)");
    this.reader = createJsonLineReader(child.stdout, event => this.handle(event), () => {
      this.activity = "收到无法解析的进度记录，等待 Pi 的后续状态。";
    });
    // Drain diagnostics, but do not expose raw provider output/configuration through HTTP.
    child.stderr.on("data", () => { this.hasDiagnostics = true; });
    child.stdin.on("error", () => this.disconnect());
    child.on("error", () => this.disconnect());
    child.on("close", () => this.disconnect());
    const initialSettled = this.settledCount;
    const startup = this.request("get_state");
    const snapshot = store ? startup.then(state => transcript(this, state.sessionFile, this.accumulator)) : this.request("get_messages");
    Promise.all([startup, snapshot]).then(async ([state, transcript]) => {
      if (this.connection === "offline") return;
      this.accumulator.restore(transcript.messages);
      await this.receipts?.recover(state.sessionFile);
      if (this.connection === "offline") return;
      const pendingFeedback = this.compaction;
      this.selectSession(state.sessionFile);
      if (pendingFeedback) this.setCompaction(pendingFeedback);
      if (this.settledCount === initialSettled) {
        this.busy ||= Boolean(state.isStreaming || state.isCompacting);
        this.turnActive ||= Boolean(state.isStreaming);
      }
      if (state.model?.id) this.model = state.model.id;
      await models?.initialize(this, state.model);
      if (this.connection !== "offline") this.connection = "online";
    }).catch(() => this.disconnect());
  }

  get messages() { return this.accumulator.messages; }

  selectSession(file) {
    this.branch = randomUUID();
    this.sessionFile = file;
    this.compaction = file && this.db ? this.db.prepare("SELECT phase,message FROM compaction_feedback WHERE session=?").get(file) ?? null : null;
    if (this.compaction?.phase === "running") this.compaction = { phase: "cancelled", message: "上次整理的结果尚未确认，可重新整理当前会话" };
  }

  setCompaction(status) {
    this.compaction = status;
    if (!this.db || !this.sessionFile) return;
    if (status.phase === "succeeded") this.db.prepare("DELETE FROM compaction_feedback WHERE session=?").run(this.sessionFile);
    else this.db.prepare("INSERT OR REPLACE INTO compaction_feedback VALUES(?,?,?)").run(this.sessionFile,status.phase,status.message);
  }

  disconnect() {
    this.connection = "offline";
    this.busy = false;
    this.activity = "Pi 连接已断开，请查看本机启动窗口和保存的会话。";
    for (const { reject } of this.pending.values()) reject(new HttpError(503, this.activity, "DISCONNECTED"));
    this.pending.clear();
  }

  request(type, fields = {}) {
    const id = randomUUID();
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new HttpError(504, "Pi 未及时确认请求。请先查看当前状态，避免重复发送。", "RPC_TIMEOUT"));
      }, type === "compact" ? 600_000 : type === "abort" ? 30_000 : 20_000);
      const resolveRequest = value => { clearTimeout(timer); done(value ?? {}); };
      const reject = error => { clearTimeout(timer); fail(error); };
      this.pending.set(id, { resolve: resolveRequest, reject });
      this.child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n", error => {
        if (!error) return;
        this.pending.delete(id);
        reject(new HttpError(503, "无法向 Pi 发送请求，请检查本机进程。", "DISCONNECTED"));
      });
    });
  }

  handle(event) {
    // History hydration and RPC acknowledgements are not model responses.
    const observed = modelEvent(event);
    if (observed) {
      this.modelResponse = observed;
      if (observed.status !== "retrying") this.lastModelResponse = observed;
    } else if (event.type === "agent_settled" && this.modelResponse.status === "retrying") {
      this.modelResponse = this.lastModelResponse;
    }
    const update = compactionUpdate(this.compaction, event);
    if (update) {
      this.setCompaction(update);
      this.activity = update.message;
      if (event.type === "compaction_start") this.busy = true;
      if (event.type === "compaction_end" && event.reason === "manual" && !this.turnActive && !this.deliveryUnknown) this.busy = false;
    } else if (event.type === "extension_ui_request" && event.method === "notify" && this.activeRequest && event.message?.startsWith("任务操作：")) {
      this.receipts?.recordShortcut(this.activeRequest, event.message.slice(5, 505));
    } else if (event.type === "response") {
      const waiter = this.pending.get(event.id);
      if (waiter) {
        this.pending.delete(event.id);
        if (event.success) waiter.resolve(event.data);
        else waiter.reject(new HttpError(502, "Pi 未接受这次请求，请检查当前连接或模型状态。", "RPC_REJECTED"));
      }
    } else if (["message_start", "message_update", "message_end"].includes(event.type)) {
      this.accumulator.handle(event);
      if (this.activeRequest && event.message?.role === "user") {
        const message = this.messages.get("user:" + event.message.timestamp);
        if (message) this.receipts?.recordMessage(this.activeRequest, message);
      }
    } else if (event.type === "agent_start") {
      this.turnActive = true;
      this.busy = true;
      this.activity = "Pi 正在处理";
    } else if (event.type === "agent_settled") {
      this.turnActive = false;
      this.activeRequest = null;
      this.settledCount++;
      this.busy = false;
      this.deliveryUnknown = false;
      this.activity = "";
    } else if (event.type === "tool_execution_start" && String(event.toolName ?? "").startsWith("workbench_")) {
      this.activity = event.toolName === "workbench_read" ? "正在阅读项目材料" : "正在核对任务信息";
    }
  }

  compact() {
    if (this.connection !== "online" || this.busy || this.compactRequest) throw new HttpError(409, "请等待当前操作结束。");
    this.compactRequest = true;
    this.busy = true;
    this.setCompaction({ phase: "running", message: "正在整理对话上下文" });
    this.activity = this.compaction.message;
    void this.request("compact").catch(error => {
      if (this.connection === "offline" || this.compaction?.phase !== "running") return;
      if (error.code === "RPC_TIMEOUT") {
        this.activity = "仍在等待 Pi 确认整理结果";
        return;
      }
      this.setCompaction({ phase: "failed", message: "Pi 未能完成上下文整理" });
      if (this.connection === "online") { this.busy = false; this.activity = ""; }
    }).finally(() => { this.compactRequest = false; });
  }

  async send(text, clientMessageId, expectedFocus, { historical = false } = {}) {
    const previous = clientMessageId && this.submissions.get(clientMessageId);
    if (previous) {
      if (previous.text !== text || previous.expectedFocus !== expectedFocus) throw new HttpError(409, "同一发送编号不能用于不同内容或任务，请重新发送修改后的消息。");
      return previous.promise;
    }
    const receipt = clientMessageId && this.receipts?.get(clientMessageId);
    if (receipt) return this.receipts.replay(receipt, text, expectedFocus);
    if (this.connection !== "online") throw new HttpError(503, "Pi 尚未连接。");
    if (this.busy) throw new HttpError(409, "Pi 正在处理上一条消息；可以等待或停止当前回复。");
    const focus = expectedFocus === undefined ? this.store?.read().focus ?? null : expectedFocus;
    if (historical) this.store.pinPromptFocus(text, focus);
    else if (expectedFocus === undefined) this.store?.pinPromptFocus(text, focus);
    else if (!this.store.bindPromptFocus(text, expectedFocus)) {
      throw new HttpError(409, "当前讨论任务已切换，请确认后再发送。", "FOCUS_CHANGED");
    }
    const requestId = clientMessageId || randomUUID();
    this.receipts?.begin(requestId, text, expectedFocus, focus, this.sessionFile);
    this.activeRequest = requestId;
    if (this.compaction?.phase === "succeeded") this.compaction = null;
    this.busy = true;
    this.activity = "Pi 正在处理";
    const generation = this.settledCount;
    const promise = this.request("prompt", { message: text }).then(result => {
      this.receipts?.acknowledge(requestId, result.disposition === "handled");
      if (result.disposition === "handled") { this.activeRequest = null; this.busy = false; this.activity = ""; }
      return { ok: true, clientMessageId: clientMessageId ?? null, ...(result.disposition === "handled" && { handled: true, ...this.receipts?.shortcut(requestId) }) };
    }).catch(error => {
      if (error.code === "RPC_REJECTED") {
        this.receipts?.rejected(requestId);
        this.activeRequest = null;
        this.busy = false; this.activity = "";
        if (clientMessageId) this.submissions.delete(clientMessageId);
      } else if (generation === this.settledCount && this.connection !== "offline") {
        this.busy = true; this.deliveryUnknown = true;
        this.activity = "消息是否接收尚未确认，等待 Pi 状态或停止当前回复。";
      }
      throw error;
    }).finally(() => {
      if (this.receipts && clientMessageId) this.submissions.delete(clientMessageId);
    });
    if (clientMessageId) {
      this.submissions.set(clientMessageId, { text, expectedFocus, promise });
      while (this.submissions.size > 100) this.submissions.delete(this.submissions.keys().next().value);
    }
    return promise;
  }
}

// Body limits count bytes, while the editor and store count UTF-16 units.
// Leave room for JSON escaping without increasing unrelated route limits.
function bodyLimit(path) {
  if (path === "/api/drafts/create" || path === "/api/drafts/update") return 768 * 1024;
  if (path === "/api/chat" || path === "/api/chat/edit") return 160 * 1024;
  return 64 * 1024;
}

async function jsonBody(req, limit) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "需要 JSON 请求。");
  const chunks = []; let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, "输入过长。");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400, "请求内容无法读取。"); }
}

export function publicTask(task) {
  let report = task.status === "running" ? null : task.report;
  if (report && isBranchBlock(task)) report = { ...report, summary: report.summary?.startsWith("工作区状态变化：") ? report.summary : "任务登记的位置或分支已变化。", next: "查看原分支、当前分支及上次成果，选择续做位置。" };
  if (!report?.fullText && report?.summary && /```(?:json)?[ \t]*\r?\n/.test(report.summary)) {
    const parsed = workerReport(report.summary);
    if (parsed.summary !== report.summary && !parsed.limitations.includes("执行器未提供可解析的结构化回报，尚未验收。")) {
      // Presentation only: keep the authoritative artifacts, review and run evidence.
      report = { ...report, summary: parsed.summary, rawSummary: report.summary };
    }
  }
  return {
    id: task.id, title: task.title, objective: task.objective, status: task.status, priority: task.priority,
    queuedModel: task.queuedModel,
    branchBlocked: isBranchBlock(task), hidden: isTaskHidden(task), visibilityVersion: visibilityVersion(task),
    workspace: { cwd: task.workspace.cwd, projectRoot: task.workspace.root || task.workspace.cwd, projectName: basename(task.workspace.root || task.workspace.cwd), branch: task.workspace.branch, commit: task.workspace.commit, dirty: task.workspace.dirty, isolated: Boolean(task.workspace.isolated) },
    mode: task.mode, activity: task.activity, acceptance: task.acceptance, checks: task.checks,
    revision: task.revision ?? 1, workflowVersion: task.workflowVersion ?? 1,
    steps: task.steps ?? [], constraints: task.constraints ?? [], deliverables: task.deliverables ?? [], unresolved: task.unresolved ?? [],
    sources: (task.sources ?? []).map(sourceLabel), selectedSkills: task.selectedSkills ?? [],
    updatedAt: task.updatedAt, createdAt: task.createdAt, report,
    reportHistory: (task.reportHistory ?? []).filter((item, index, history) => index >= history.length - 5 || item.fullText || item.artifactStates?.includes("saved")).map(report => ({ ...report,
      evidence: report.evidence ?? (report.runId ? task.evidence.filter(item => item.runId === report.runId && !item.superseded) : []) })),
    accepted: task.accepted, reviewToken: reviewToken(task),
    pendingNoteCount: task.workflowVersion === 2 ? Math.max(0, (task.notes ?? []).length -
      ((task.status === "running" ? task.run : task.report)?.notesDelivered ?? 0)) : 0,
    noteCount: task.notes?.length ?? 0,
    notes: (task.notes ?? []).slice(-8),
    evidence: task.evidence.filter(item => !item.superseded && item.runId === task.run?.id),
    stopping: task.status === "running" && Boolean(task.run?.stopRequested),
    run: task.run ? { id: task.run.id, specRevision: task.run.specRevision, startedAt: task.run.startedAt, model: task.run.model,
      notesQueued: task.run.notesQueued, notesDelivered: task.run.notesDelivered,
      endedAt: task.run.endedAt, stopUnconfirmed: Boolean(task.run.stopUnconfirmed), stopConfirmation: task.run.stopConfirmation, skillsLoaded: task.run.skillsLoaded ?? [] } : null,
  };
}

const draftKeys = new Set(["title", "objective", "directory", "mode", "acceptance", "checks", "steps", "constraints", "deliverables", "unresolved", "selectedSkills", "sourceIds"]);
function draftInput(patch, runtime, previous) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("草稿内容无效。");
  if (Object.keys(patch).some(key => !draftKeys.has(key))) throw new Error("草稿含有不支持的字段，请刷新页面后重试。");
  const input = { ...patch };
  if (!previous || (patch.directory !== undefined && patch.directory !== previous.workspace.cwd) || (patch.mode !== undefined && patch.mode !== previous.mode)) {
    input.mode = patch.mode ?? previous?.mode ?? "read";
    if (!["read", "write"].includes(input.mode)) throw new Error("请选择只读或可写权限。");
    input.workspace = inspectWorkspace(patch.directory ?? previous?.workspace.cwd ?? process.cwd(), input.mode);
  }
  delete input.directory;
  if (Object.hasOwn(patch, "sourceIds")) {
    input.sources = selectSources(patch.sourceIds, [], previous?.sources);
    delete input.sourceIds;
  }
  if (Object.hasOwn(patch, "selectedSkills")) input.selectedSkills = verifySelectedSkills(patch.selectedSkills, runtime)
    .map(({ id, name, path, hash }) => ({ id, name, path, hash }));
  return input;
}

async function stopFrontend(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return true;
  return new Promise(resolveStop => {
    let finished = false;
    const timers = [];
    const finish = stopped => {
      if (finished) return;
      finished = true; timers.forEach(clearTimeout); child.off("exit", exited); resolveStop(stopped);
    };
    const exited = () => finish(true);
    child.once("exit", exited);
    // Only this launch's owned foreground Pi PID is addressed. Worker tasks have their own lifecycle.
    timers.push(setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 5_000));
    timers.push(setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 8_000));
    timers.push(setTimeout(() => finish(child.exitCode !== null || child.signalCode !== null), 10_000));
    child.stdin.end();
  });
}

export async function openWebWorkbench(runtime, port = 4173) {
  const store = new TaskStore(runtime.home);
  try { store.claimFrontend(process.pid, "web"); } catch (error) { store.close(); throw error; }
  store.clearPromptFocus();
  const voice = new VoiceBridge(runtime);
  const models = new WorkbenchModels(runtime, store);
  let probe;
  const versions = new ChatVersions(store, runtime.home);
  // data_version sees other connections (Pi and workers), total_changes sees
  // this connection. A validator is local to this server lifetime.
  const external = store.db.prepare("PRAGMA data_version");
  const local = store.db.prepare("SELECT total_changes() AS count");
  let previous;
  let origin, conversation, child;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
    try {
      if (!origin || "http://" + req.headers.host !== origin) throw new HttpError(403, "请使用工作台打印的本机地址。");
      const url = new URL(req.url, origin);
      if (req.method === "GET" && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        res.writeHead(200, { "Content-Type": type });
        res.end(readFileSync(new URL("./web/" + file, import.meta.url)));
      } else if (req.method === "GET" && url.pathname === "/api/projects/decisions") {
        json(200, store.decisions.history(url.searchParams.get("project")));
      } else if (req.method === "GET" && url.pathname === "/api/chat/history") {
        const branch = url.searchParams.get("branch");
        const current = () => branch && branch === conversation.branch && !versions.pending;
        if (!current()) throw new HttpError(409, "对话版本已变化，请刷新后重试。");
        const page = await readEarlier(conversation, url.searchParams.get("before"));
        if (!current()) throw new HttpError(409, "对话版本已变化，请刷新后重试。");
        json(200, { branch, more: page.more, messages: versions.decorate(page.messages, conversation, store.read().tasks) });
      } else if (req.method === "GET" && url.pathname === "/api/state") {
        const voiceState = await voice.status();
        const live = {
          branch: versions.pending?.branch ?? conversation.branch,
          directory: process.cwd(),
          model: conversation.model, modelKey: models.key, modelChanging: models.changing,
          modelHealth: models.health?.snapshot(), modelResponse: conversation.modelResponse, connection: conversation.connection, busy: conversation.busy || Boolean(versions.pending),
          activity: conversation.activity, compaction: conversation.compaction, deliveryUnknown: conversation.deliveryUnknown,
          voice: voiceState,
        };
        const key = JSON.stringify([external.get().data_version, local.get().count, live]);
        // MessageAccumulator replaces records even when only a streaming delta
        // changed. Compare references before sorting, decorating or reading tasks.
        const records = versions.pending?.visible ?? Array.from(conversation.messages.values());
        const same = previous?.key === key && records.length === previous.records.length &&
          records.every((record, i) => record === previous.records[i]);
        const tag = same ? previous.tag : '"' + randomUUID() + '"';
        if (same && req.headers["if-none-match"] === tag) {
          res.writeHead(304, { ETag: tag });
          return res.end();
        }
        const { focus, tasks, dispatch } = store.read();
        const projects = store.projects.list();
        const owners = new Map(projects.flatMap(p => p.roots.map(root => [root.identity, p.id])));
        res.setHeader("ETag", tag);
        json(200, { ...live, focus, dispatch:dispatch ?? {paused:false, version:0}, projects: projects.map(p => ({id:p.id, name:p.name, goal:p.goal, revision:p.revision, decisionVersion:p.decisionVersion,
          directories:p.roots.map(root => root.directory)})),
          tasks: Object.values(tasks).map(task => ({...publicTask(task), projectId:owners.get(task.workspace.project) ?? null})),
          more: Boolean(conversation.sessionFile && (records.length > 100 || conversation.accumulator.compacted)),
          messages: versions.decorate(records.slice().sort((a, b) => a.at - b.at).slice(-100), conversation, tasks) });
        previous = { key, records, tag };
      } else if (req.method === "GET" && /^\/api\/tasks\/[\w-]+\/sources\/[\w-]+\/(excerpt|pdf)$/.test(url.pathname)) {
        const [, , , taskId, , sourceId, kind] = url.pathname.split("/");
        await servePaperSource(res, store, taskId, sourceId, kind === "pdf");
      } else if (req.method === "GET" && url.pathname === "/api/models") {
        if (conversation.connection !== "online") throw new HttpError(409, "请等待 Pi 连接后再读取模型。");
        const keys = await models.available(conversation);
        json(200, { keys, current: models.key, locked: Boolean(runtime.modelLocked), pinned: Boolean(models.pin), preview: Boolean(runtime.preview) });
      } else if (req.method === "GET" && url.pathname === "/api/skills") {
        json(200, listExistingSkills(runtime));
      } else if (req.method === "GET" && url.pathname === "/api/voice/status") {
        json(200, await voice.status());
      } else if (req.method === "GET" && /^\/api\/tasks\/[\w-]+\/reports\/[\w-]+(?:\/open)?$/.test(url.pathname)) {
        const [, , , taskId, , runId] = url.pathname.split("/");
        serveReportText(res, store, taskId, runId, url.pathname.endsWith("/open"));
      } else if (req.method === "GET" && /^\/api\/tasks\/[^/]+\/artifacts\/\d+(?:\/open)?$/.test(url.pathname)) {
        const [, id, index] = url.pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/(\d+)/);
        await serveArtifact(res, store, store.read().tasks[decodeURIComponent(id)], Number(index), url, url.pathname.endsWith("/open"));
      } else if (req.method === "POST") {
        if (req.headers.origin !== origin) throw new HttpError(403, "请从工作台页面提交操作。");
        const body = await jsonBody(req, bodyLimit(url.pathname));
        if (url.pathname === "/api/models/test") {
          if (runtime.preview) throw new HttpError(409, "预览使用模拟数据，不能测试模型。");
          if (probe) throw new HttpError(409, "已有模型测试正在进行。");
          probe = new AbortController();
          const controller = probe;
          res.once("close", () => controller.abort());
          try {
            if ((runtime.modelLocked && body.key !== runtime.model) || !(await models.available(conversation)).includes(body.key))
              throw new HttpError(409, "请选择已授权的模型。");
            json(200, await probeModel(runtime, body.key, controller.signal));
          } finally { probe = undefined; }
        } else if (url.pathname === "/api/models/select") {
          json(200, await models.change(conversation, versions, body));
        } else if (url.pathname === "/api/dispatch") {
          try { json(200, store.setDispatchPaused(body.paused, body.expectedVersion, body.expectedQueue)); }
          catch (error) { throw new HttpError(409,error.message); }
        } else if (url.pathname === "/api/search") {
          const current = () => body.branch && body.branch === conversation.branch && !versions.pending;
          if (!current()) throw new HttpError(409, "对话版本已变化，请刷新后重新查找。");
          const results = await searchRecords(store, conversation, body);
          if (!current()) throw new HttpError(409, "对话版本已变化，请刷新后重新查找。");
          json(200, results);
        } else if (url.pathname === "/api/projects/decisions") {
          try { json(200, store.decisions.save(body)); }
          catch (error) { throw new HttpError(409,error.message); }
        } else if (url.pathname === "/api/projects/save") {
          try { json(200, { id: store.projects.save(body) }); }
          catch (error) { throw new HttpError(409, error.message); }
        } else if (url.pathname === "/api/chat" || url.pathname === "/api/chat/edit") {
          const text = typeof body.text === "string" ? (url.pathname.endsWith("/edit") ? body.text : body.text.trim()) : "";
          if (!text.trim() || text.length > 24_000) throw new HttpError(400, "请输入一条不超过 24,000 字符的消息。");
          if (body.clientMessageId !== undefined && (typeof body.clientMessageId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.clientMessageId))) throw new HttpError(400, "发送编号无效。");
          // Receipts must remain replayable even if the service failed after delivery.
          const id = body.clientMessageId;
          if (!(id && (conversation.submissions.has(id) || conversation.receipts.get(id) ||
              versions.db.prepare("SELECT 1 FROM chat_versions WHERE request_id=?").get(id)))) await models.requireReady(body.expectedModel);
          if (url.pathname.endsWith("/edit")) {
            if (!body.clientMessageId || typeof body.messageId !== "string") throw new HttpError(400, "缺少原消息或发送编号。");
            json(202, await versions.edit(conversation, body.messageId, text, body.clientMessageId));
          } else {
            if (versions.pending) throw new HttpError(409, "对话版本正在切换，请稍候。");
            if (body.clientMessageId && versions.db.prepare("SELECT 1 FROM chat_versions WHERE request_id=?").get(body.clientMessageId))
              throw new HttpError(409, "此发送编号已用于编辑消息。");
            if (body.expectedFocus != null && typeof body.expectedFocus !== "string") throw new HttpError(400, "讨论任务编号无效。");
            json(202, await conversation.send(text, body.clientMessageId, body.expectedFocus));
          }
        } else if (url.pathname === "/api/chat/version") {
          if (models.changing) throw new HttpError(409, "模型正在切换，请稍候。");
          if (typeof body.messageId !== "string" || typeof body.versionId !== "string") throw new HttpError(400, "请选择消息版本。");
          json(200, await versions.switch(conversation, body.messageId, body.versionId));
        } else if (url.pathname === "/api/chat/compact") {
          await models.requireReady(body.expectedModel);
          if (versions.pending) throw new HttpError(409, "请等待对话版本切换完成。");
          conversation.compact();
          json(202, { ok: true });
        } else if (url.pathname === "/api/chat/abort") {
          if (conversation.busy) await conversation.request("abort");
          // An abort acknowledgement is not proof that tools/auto-retries have settled.
          json(200, { ok: true, waitingForSettled: conversation.busy });
        } else if (["/api/tasks/inspect-delivery","/api/tasks/deliver","/api/tasks/recovery-options","/api/tasks/recover"].includes(url.pathname)) {
          if (url.pathname.endsWith("/recover")) await models.requireReady(body.expectedModel);
          try {
            if (typeof body.id !== "string") throw new Error("请选择任务。");
            let result;
            if (url.pathname.endsWith("/inspect-delivery")) result = inspectDelivery(store,body.id);
            else if (url.pathname.endsWith("/deliver")) result = deliverDocument(store,body);
            else if (url.pathname.endsWith("/recovery-options")) result = recoveryOptions(store.read().tasks[body.id]);
            else result = recoverTask(store,body);
            json(200,result);
          } catch (error) { throw new HttpError(409,error.message); }
        } else if (url.pathname === "/api/tasks/recheck-stop") {
          try { json(200, publicTask(recheckStopped(store, body.id, body.runId))); }
          catch (error) { throw new HttpError(409, error.message); }
        } else if (url.pathname === "/api/tasks/visibility") {
          if (typeof body.id !== "string" || typeof body.hidden !== "boolean" || typeof body.expectedVersion !== "string")
            throw new HttpError(400, "请选择要隐藏或恢复的任务。");
          try { json(200, publicTask(store.setVisibility(body.id, body.hidden, body.expectedVersion))); }
          catch (error) { throw new HttpError(409,error.message); }
        } else if (url.pathname === "/api/tasks/control") {
          if (!["focus", "unfocus", "resume", "pause", "priority", "note", "accept"].includes(body.action) || typeof body.id !== "string" || !body.id) throw new HttpError(400, "请选择有效的任务操作。");
          if (body.action === "resume") await models.requireReady(body.expectedModel);
          try { json(200, publicTask(store.control(body.action, body.id, body.value, { expectedFocus: body.expectedFocus, expectedReview: body.expectedReview, expectedRun: body.expectedRun, clientActionId: body.clientActionId }))); }
          catch (error) { throw new HttpError(409, error.message); }
        } else if (["/api/drafts/create", "/api/drafts/update", "/api/drafts/rebind", "/api/drafts/publish"].includes(url.pathname)) {
          if (url.pathname.endsWith("/publish") && store.read().tasks[body.id]?.status === "draft") await models.requireReady(body.expectedModel);
          try {
            let task;
            if (url.pathname.endsWith("/create")) {
              const { expectedFocus, ...fields } = body;
              if (expectedFocus != null && typeof expectedFocus !== "string") throw new Error("讨论任务编号无效。");
              task = store.createDraft(draftInput(fields, runtime), { expectedFocus });
            } else {
              if (typeof body.id !== "string") throw new Error("请选择有效的草稿。");
              const previous = store.read().tasks[body.id];
              if (!previous) throw new Error("草稿不存在。");
              // Keep the workspace stable between history validation, the Pi
              // fork and delivery. Other edits still use the revision gate.
              const updateDraft = patch => {
                if (patch.workspace && patch.workspace.project !== previous.workspace.project &&
                    (versions.pending?.editingTask === body.id ||
                     (conversation.activeRequest && conversation.receipts.get(conversation.activeRequest)?.focus === body.id)))
                  throw new Error("对话尚未结束，请稍后再更改草稿工作区。");
                return store.updateDraft(body.id, body.expectedRevision, patch);
              };
              if (url.pathname.endsWith("/update")) task = updateDraft(draftInput(body.patch, runtime, previous));
              else if (url.pathname.endsWith("/rebind")) {
                const current = inspectWorkspace(previous.workspace.cwd, previous.mode);
                if (!body.binding || ["project", "branch", "commit", "dirty"].some(key => current[key] !== body.binding[key]))
                  throw new Error("工作位置再次变化，请重新核对。");
                task = updateDraft({ workspace: current });
              } else {
                if (previous.status === "draft") {
                  verifySelectedSkills(previous.selectedSkills, runtime);
                  const current = inspectWorkspace(previous.workspace.cwd, previous.mode);
                  if (["project", "branch", "commit"].some(key => current[key] !== previous.workspace[key]) ||
                      (previous.mode === "write" && previous.workspace.dirty !== current.dirty)) {
                    json(409, { error: "项目分支、版本或工作区状态已变化。", code: "BINDING_CHANGED", binding: current });
                    return;
                  }
                }
                task = store.publishDraft(body.id, body.expectedRevision, { source: "web" });
              }
            }
            json(200, publicTask(task));
          } catch (error) { throw new HttpError(409, error.message); }
        } else if (url.pathname === "/api/voice/start") json(200, await voice.start());
        else if (url.pathname === "/api/voice/stop") json(200, await voice.stop({ recordingId: body.recordingId }));
        else if (url.pathname === "/api/voice/cancel") json(200, await voice.cancel({ recordingId: body.recordingId }));
        else throw new HttpError(404, "找不到该操作。");
      } else throw new HttpError(404, "找不到该页面。");
    } catch (error) {
      if (!res.headersSent) json(error.status || 502, { error: error.status ? error.message : "工作台请求失败。请查看本机状态并重试。", ...(error.code && { code: error.code }) });
      else res.destroy();
      if (!error.status) console.error("Pi workbench request failed:", error.name || "Error");
    }
  });

  try {
    await new Promise((resolveListen, rejectListen) => { server.once("error", rejectListen); server.listen(port, "127.0.0.1", resolveListen); });
    origin = "http://127.0.0.1:" + server.address().port;
    child = startWorkbench(runtime, { rpc: true, web: true, stdio: ["pipe", "pipe", "pipe"] });
    conversation = new PiConversation(child, "", store.db, store, models);
  } catch (error) {
    voice.close(); server.close(); store.releaseFrontend(process.pid); store.close(); throw error;
  }

  let closing;
  const close = () => closing ??= (async () => {
    probe?.abort();
    voice.close();
    const closed = new Promise(resolveClose => server.close(resolveClose));
    server.closeAllConnections(); await closed;
    const stopped = await stopFrontend(child);
    conversation.reader.close();
    if (stopped) store.releaseFrontend(process.pid);
    else {
      // Keep the admission lock owned by the still-unconfirmed child instead of allowing a second foreground process.
      store.db.prepare("UPDATE frontend SET pid=? WHERE id=1 AND pid=?").run(child.pid, process.pid);
      console.error("Pi 前台进程未确认停止；已保留入口占用记录，请在本机核对该进程。");
      child.unref();
    }
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); store.close();
    return { frontendStopped: stopped };
  })();
  return { origin, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const port = Number(process.env.PI_WORKBENCH_PORT ?? "4173");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PI_WORKBENCH_PORT 必须是有效端口。");
    const app = await openWebWorkbench(workbenchRuntime(), port);
    console.log("Pi 工作台 · " + app.origin);
    process.once("SIGINT", () => void app.close()); process.once("SIGTERM", () => void app.close());
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
