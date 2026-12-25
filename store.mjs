import { Decisions } from "./decisions.mjs";
import { Projects } from "./projects.mjs";
import { compareExecutionOrder, needsReviewReason } from "./web/task-rules.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkoutRoot, isolateWorkspace, inspectWorkspace, isBranchBlock } from "./workspace.mjs";
import { saveSources } from "./paper-sources.mjs";
import { captureArtifacts } from "./artifacts.mjs";

const unfinished = new Set(["draft", "queued", "running", "paused", "interrupted", "blocked", "ready", "decision"]);
const resumable = new Set(["paused", "interrupted", "blocked", "ready", "decision"]);
const hideable = new Set(["draft", "paused", "interrupted", "blocked", "decision", "ready", "done"]);

export function visibilityVersion(task) {
  return JSON.stringify([task.status, task.revision ?? 1, task.run?.id ?? null,
    task.report?.at ?? null, task.notes?.length ?? 0, Boolean(task.run?.stopUnconfirmed)]);
}

export function isTaskHidden(task) {
  return hideable.has(task.status) && !task.run?.stopUnconfirmed && task.hiddenAtVersion === visibilityVersion(task);
}

// Stable across focus/presentation updates; changes whenever the reviewed evidence or
// requirements change. The opaque token also covers notes omitted from public slices.
export function reviewToken(task) {
  return createHash("sha256").update(JSON.stringify([
    task.status, task.revision ?? 1, task.run?.id ?? null, Boolean(task.run?.stopUnconfirmed),
    task.report ?? null, task.notes ?? [],
  ])).digest("hex");
}

// Remember the destination at authorization time, including across restarts.
// Older tasks without a recorded destination keep the existing launch policy.
export function enqueueTask(state, task, activity) {
  task.status = "queued";
  if (state.webModel) task.queuedModel = state.webModel;
  else delete task.queuedModel;
  task.activity = activity;
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function text(value, name, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new Error(name + " is required and must be at most " + limit + " characters.");
  }
  return value.trim();
}

function list(values, name, limit, {required = false, ordered = false} = {}) {
  if (!Array.isArray(values) || values.length > 12 || (required && !values.length)) {
    throw new Error(name + " must contain " + (required ? "1" : "0") + " to 12 items.");
  }
  const items = values.map(value => text(value, name, limit));
  return ordered ? items : [...new Set(items)];
}

function optionalText(value, name, limit) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || value.length > limit) throw new Error(name + " 内容无效或过长。");
  return value.trim();
}

function revision(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("需要有效的草稿版本。请刷新后重试。");
  return value;
}

function selectedSkills(values = []) {
  if (!Array.isArray(values) || values.length > 3) throw new Error("单个任务最多选择 3 个已有技能。");
  const seen = new Set();
  return values.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("技能记录无效。");
    const id = text(value.id, "Skill id", 200);
    if (seen.has(id)) throw new Error("同一技能不能重复选择。");
    seen.add(id);
    const file = text(value.path, "Skill path", 2000);
    if (!isAbsolute(file) || !/^[0-9a-f]{64}$/i.test(value.hash ?? "")) throw new Error("技能路径或版本无效，请重新选择。");
    return { id, path: file, hash: value.hash.toLowerCase(), name: text(value.name, "Skill name", 200) };
  });
}

function savedWorkspace(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要已核对的项目目录。");
  const result = {};
  for (const key of ["cwd", "root", "project"]) {
    result[key] = text(value[key], "Workspace " + key, 2000);
    if (!isAbsolute(result[key])) throw new Error("项目目录必须是绝对路径。");
  }
  if (value.branch !== null && typeof value.branch !== "string") throw new Error("项目分支信息无效。");
  if (value.commit !== null && typeof value.commit !== "string") throw new Error("项目版本信息无效。");
  return { ...result, branch: value.branch, commit: value.commit, ...(typeof value.dirty === "boolean" && { dirty: value.dirty }), isolated: false };
}

function draftFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("草稿内容无效。");
  if (!["read", "write"].includes(input.mode)) throw new Error("请选择只读或可写权限。");
  const checks = list(input.checks ?? [], "Verification commands", 1000);
  if (input.mode === "read" && checks.length) throw new Error("只读任务不能包含命令执行检查。");
  return {
    title: text(input.title, "Task title", 120),
    objective: optionalText(input.objective, "目标", 8000),
    acceptance: list(input.acceptance ?? [], "Acceptance criteria", 1000),
    checks,
    steps: list(input.steps ?? [], "Execution steps", 1600, {ordered:true}),
    constraints: list(input.constraints ?? [], "Task constraints", 1200),
    deliverables: list(input.deliverables ?? [], "Deliverables", 1000),
    unresolved: list(input.unresolved ?? [], "Unresolved questions", 1000),
    selectedSkills: selectedSkills(input.selectedSkills),
    mode: input.mode, workspace: savedWorkspace(input.workspace), needsReview: true,
  };
}

function requirePublishable(task) {
  text(task.objective, "任务目标", 8000);
  list(task.acceptance, "验收条件", 1000, {required:true});
  list(task.steps, "执行步骤", 1600, {required:true});
  list(task.deliverables, "交付内容", 1000, {required:true});
  if (task.unresolved.length) throw new Error("还有需要讨论的问题，请先解决后再发布。");
}

function noDuplicate(state, candidate, exceptId) {
  const duplicate = Object.values(state.tasks).find(task => task.id !== exceptId &&
    unfinished.has(task.status) && task.workspace.project === candidate.workspace.project &&
    task.title.toLowerCase() === candidate.title.toLowerCase());
  if (duplicate) throw new Error("同一项目已有同名未完成任务：" + duplicate.id);
}

function isolateWriter(state, task, directory) {
  const conflict = Object.values(state.tasks).some(other => other.id !== task.id &&
    other.status !== "draft" && unfinished.has(other.status) && other.mode === "write" &&
    other.workspace.project === task.workspace.project && checkoutRoot(other.workspace) === checkoutRoot(task.workspace));
  if (task.mode === "write" && conflict) {
    task.workspace = isolateWorkspace(task.workspace, join(directory, "worktrees", task.id));
  }
}

export class TaskStore {
  constructor(directory) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, "tasks.sqlite"));
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("CREATE TABLE IF NOT EXISTS paper_excerpts (task TEXT, source TEXT, excerpt TEXT NOT NULL, PRIMARY KEY(task, source))");
    this.db.exec("CREATE TABLE IF NOT EXISTS report_text (task TEXT, run TEXT, content BLOB NOT NULL, PRIMARY KEY(task, run))");
    this.db.exec("CREATE TABLE IF NOT EXISTS artifact_versions (task TEXT, run TEXT, position INTEGER, content BLOB NOT NULL, PRIMARY KEY(task, run, position))");
    this.db.exec("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)");
    this.db.exec("CREATE TABLE IF NOT EXISTS prompt_focus (id INTEGER PRIMARY KEY CHECK(id=1), prompt TEXT NOT NULL, focus TEXT)");
    this.db.exec("CREATE TABLE IF NOT EXISTS frontend (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, kind TEXT NOT NULL)");
    this.db.prepare("INSERT OR IGNORE INTO state VALUES (1, ?)").run(JSON.stringify({ version: 1, focus: null, tasks: {} }));
    this.projects = new Projects(this.db);
    this.decisions = new Decisions(this);
    this.select = this.db.prepare("SELECT body FROM state WHERE id=1");
    this.save = this.db.prepare("UPDATE state SET body=:body WHERE id=1 AND body IS NOT :body");
  }

  close() { this.db.close(); }

  // The web server and the native Pi extension run in separate processes.
  bindPromptFocus(text, focus) {
    return this.db.prepare("INSERT OR REPLACE INTO prompt_focus SELECT 1, ?, ? FROM state WHERE id=1 AND json_extract(body,'$.focus') IS ?")
      .run(text, focus, focus).changes === 1;
  }

  pinPromptFocus(text, focus) {
    this.db.prepare("INSERT OR REPLACE INTO prompt_focus VALUES(1,?,?)").run(text, focus);
  }

  takePromptFocus(text) {
    return this.db.prepare("DELETE FROM prompt_focus WHERE id=1 AND prompt=? RETURNING focus").get(text)?.focus;
  }

  clearPromptFocus() {
    this.db.exec("DELETE FROM prompt_focus");
  }

  claimFrontend(pid, kind) {
    const updating = () => existsSync(join(this.directory, "updates", "PI-WB-002", "install.lock"));
    if (updating()) throw new Error("正在更新工作台，完成后再启动。");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (updating()) throw new Error("正在更新工作台，完成后再启动。");
      const current = this.db.prepare("SELECT pid, kind FROM frontend WHERE id=1").get();
      if (current && processAlive(current.pid)) {
        throw new Error("Pi 工作台的" + (current.kind === "web" ? "网页" : "终端") + "入口正在使用。请先关闭该工作台入口。");
      }
      this.db.prepare("INSERT OR REPLACE INTO frontend VALUES (1, ?, ?)").run(pid, kind);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  releaseFrontend(pid) {
    this.db.prepare("DELETE FROM frontend WHERE id=1 AND pid=?").run(pid);
  }

  read() {
    const state = JSON.parse(this.select.get().body);
    if (state.version !== 1) throw new Error("Unsupported Pi Workbench state version.");
    return state;
  }

  update(edit) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.read();
      const result = edit(state);
      this.save.run({ body: JSON.stringify(state) });
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(input) {
    return this.update(state => {
      const title = text(input.title, "Task title", 120);
      const objective = text(input.objective, "Task objective", 8000);
      const acceptance = list(input.acceptance, "Acceptance criteria", 500, {required:true});
      const checks = list(input.checks ?? [], "Verification commands", 500);
      const needsReview = input.needsReview ?? false;
      if (!["read", "write"].includes(input.mode)) throw new Error("Choose read or write access.");
      if (input.mode === "read" && checks.length) throw new Error("Verification commands require an execution task.");
      const duplicate = Object.values(state.tasks).find(task =>
        unfinished.has(task.status) && task.workspace.project === input.workspace.project &&
        task.title.toLowerCase() === title.toLowerCase());
      if (duplicate) throw new Error("An open task already has that title: " + duplicate.id);

      const id = randomUUID().slice(0, 12);
      const workspace = { ...input.workspace };
      const now = Date.now();
      const task = {
        id, title, objective, acceptance, checks, needsReview, workspace, mode: input.mode,
        status: "queued", priority: 0, createdAt: now, updatedAt: now,
        notes: [], evidence: [], report: null, run: null, activity: "",
      };
      isolateWriter(state, task, this.directory);
      state.tasks[id] = task;
      state.focus = id;
      return task;
    });
  }

  setVisibility(id, hidden, expectedVersion) {
    return this.update(state => {
      if (!Object.hasOwn(state.tasks,id)) throw new Error("任务不存在。");
      const task = state.tasks[id];
      if (expectedVersion !== visibilityVersion(task)) throw new Error("任务已有更新，请刷新后再整理。");
      if (hidden) {
        if (!hideable.has(task.status) || task.run?.stopUnconfirmed) throw new Error("正在执行或停止待确认的任务需保持可见。");
        task.hiddenAtVersion = expectedVersion;
      } else delete task.hiddenAtVersion;
      return task;
    });
  }

  createDraft(input, { expectedFocus, draftOrigin } = {}) {
    return this.update(state => {
      const fields = draftFields(input);
      noDuplicate(state, fields);
      const now = Date.now();
      const task = {
        ...fields, id: randomUUID().slice(0, 12), workflowVersion: 2, revision: 1,
        status: "draft", priority: 0, createdAt: now, updatedAt: now,
        notes: [], evidence: [], report: null, reportHistory: [], run: null, activity: "等待讨论与发布",
      };
      if (expectedFocus === null && draftOrigin) task.draftOrigin = {...draftOrigin, project:task.workspace.project};
      if (input.sources?.length) task.sources = saveSources(this.db, task.id, input.sources);
      state.tasks[task.id] = task;
      // Persist the draft even if its originating discussion has since changed.
      if (expectedFocus === undefined || state.focus === expectedFocus) state.focus = task.id;
      return task;
    });
  }

  updateDraft(id, expectedRevision, input) {
    return this.update(state => {
      revision(expectedRevision);
      const task = state.tasks[id];
      if (!task || task.status !== "draft") throw new Error("只能编辑尚未发布的草稿。");
      if (task.revision !== expectedRevision) throw new Error("草稿已经更新，请刷新后再保存。");
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("草稿内容无效。");
      const fields = draftFields({ ...task, ...input });
      noDuplicate(state, fields, id);
      if (input.sources !== undefined) task.sources = saveSources(this.db, task.id, input.sources, task.sources);
      Object.assign(task, fields, { revision: task.revision + 1, updatedAt: Date.now() });
      return task;
    });
  }

  publishDraft(id, expectedRevision, authorization) {
    return this.update(state => {
      revision(expectedRevision);
      // Only the server's user-action route calls this method; no model tool exposes it.
      if (authorization?.source !== "web") throw new Error("请在工作台中确认并发布草稿。");
      const task = state.tasks[id];
      if (!task) throw new Error("找不到该草稿。");
      if (task.status !== "draft") {
        if (task.publishedRevision === expectedRevision) return task;
        throw new Error("该草稿已发布，请刷新任务状态。");
      }
      if (task.revision !== expectedRevision) throw new Error("草稿版本已变化，请查看当前内容后发布。");
      requirePublishable(task);
      noDuplicate(state, task, task.id);
      isolateWriter(state, task, this.directory);
      task.publishedRevision = task.revision;
      task.publication = { source: "web", at: Date.now(), revision: task.revision };
      enqueueTask(state, task, "已确认，等待执行");
      task.updatedAt = Date.now();
      return task;
    });
  }

  control(action, id, value, options = {}) {
    return this.update(state => {
      const target = id || state.focus;
      if (!target || !Object.hasOwn(state.tasks, target)) throw new Error("Choose a task from /tasks.");
      const task = state.tasks[target];
      const expectedReview = options?.expectedReview, clientActionId = options?.clientActionId;
      if (expectedReview !== undefined && (typeof expectedReview !== "string" || !/^[a-f0-9]{64}$/.test(expectedReview) || !["accept", "note"].includes(action))) throw new Error("审核版本无效，请重新打开结果页面。");
      if (clientActionId !== undefined && (typeof clientActionId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(clientActionId) || !["accept", "note", "priority"].includes(action))) throw new Error("操作编号无效，请重新打开表单。");
      const expectedRun = options?.expectedRun;
      const identity = [action, value, expectedReview ?? null];
      if (expectedRun !== undefined) identity.push(expectedRun);
      const fingerprint = clientActionId ? createHash("sha256").update(JSON.stringify(identity)).digest("hex") : null;
      const receipt = clientActionId && (task.controlReceipts || []).find(item => item.id === clientActionId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new Error("同一操作编号不能提交不同内容，请核对上次提交结果。");
        return task;
      }
      // A repeated receipt remains valid after a focus or run change. A fresh
      // live instruction must still belong to the exact run shown in chat.
      if (expectedRun !== undefined && ((action !== "pause" && (action !== "note" || !clientActionId)) || !expectedRun ||
          state.focus !== id || task.status !== "running" || task.run?.id !== expectedRun || task.run.stopRequested))
        throw new Error("当前关注或执行轮次已变化。请核对任务，本次操作未执行。");
      if (expectedReview !== undefined) {
        if (task.run?.stopUnconfirmed) throw new Error("工具进程尚未确认停止，不能提交审核。");
        if (task.status !== "ready" || reviewToken(task) !== expectedReview) throw new Error("审核结果或要求已经更新，请查看最新结果后重新选择结论。");
      }
      switch (action) {
        case "focus":
        case "unfocus":
          if ((action === "unfocus" && id !== state.focus) ||
              (options.expectedFocus !== undefined && options.expectedFocus !== state.focus))
            throw new Error("讨论任务已切换，请核对当前关注后重试。");
          state.focus = action === "focus" ? task.id : null;
          return task;
        case "resume":
          if (task.status === "draft") throw new Error("草稿尚未发布，请先确认内容并发布。");
          if (task.run?.stopUnconfirmed) throw new Error("上次工具进程尚未确认停止，不能重新执行。请先核对进程状态。");
          if (isBranchBlock(task)) {
            let actual;
            try { actual = inspectWorkspace(task.workspace.cwd,task.mode); } catch {}
            if (!actual || actual.project !== task.workspace.project || actual.branch !== task.workspace.branch ||
              (task.requireInitialCheck && !task.workspace.isolated && typeof task.workspace.dirty === "boolean" && actual.dirty !== task.workspace.dirty) ||
              ((task.mode === "write" || actual.branch === "HEAD (detached)") && actual.commit !== task.workspace.commit))
              throw new Error("请从任务详情核对并选择续做位置。");
          }
          if (resumable.has(task.status)) {
            enqueueTask(state, task, "等待从已保存的工作区继续。");
          } else if (["queued", "running"].includes(task.status)) {
            return task;
          } else {
            throw new Error("This task is already complete. Start a follow-up task for new work.");
          }
          break;
        case "pause":
          if (task.status === "running") {
            task.run.stopRequested = true;
            task.activity = "已请求暂停，等待执行器确认停止。";
          } else if (task.status === "queued") {
            task.status = "paused";
            delete task.queuedModel;
            task.activity = "排队已暂停。";
          } else {
            throw new Error("Only a queued or running task can be paused.");
          }
          break;
        case "priority":
          if (!Number.isInteger(value) || value < -10 || value > 10) throw new Error("Priority must be an integer from -10 to 10.");
          if (task.status !== "queued" && !resumable.has(task.status)) throw new Error("Priority applies to waiting tasks.");
          task.priority = value;
          break;
        case "note":
          if (!unfinished.has(task.status)) throw new Error("Start a follow-up task for new work.");
          if (task.status === "draft") throw new Error("请编辑当前草稿，不要把新要求追加为执行补充。");
          task.notes.push(text(value, "Task update", 4000));
          // Only a version-checked review submission carries a decision.
          if (expectedReview !== undefined && task.report) task.report.reviewStatus = "changes_requested";
          break;
        case "accept":
          if (!["ready", "decision"].includes(task.status)) throw new Error("This task has no result to accept.");
          if (task.workflowVersion === 2 && task.status !== "ready") throw new Error("需要先回答未决问题并继续任务，不能把待决定状态验收为完成。");
          if (task.workflowVersion === 2 && (task.report?.notesDelivered ?? 0) < task.notes.length) {
            throw new Error("还有补充指令未进入本次执行，请继续处理后再验收。");
          }
          if (task.run?.stopUnconfirmed) throw new Error("工具进程尚未确认停止，不能验收。");
          if (needsReviewReason(task) && value?.trim?.() === "人工审核：通过并结项。")
            throw new Error("验收依据不完整，请记录仍然通过的理由。");
          task.accepted = { at: Date.now(), note: text(value, "Acceptance decision", 2000) };
          if (task.report) task.report.reviewStatus = "accepted";
          task.status = "done";
          break;
        default:
          throw new Error("Unknown task action.");
      }
      if (clientActionId) task.controlReceipts = [...(task.controlReceipts || []), { id: clientActionId, fingerprint, at: Date.now() }];
      if (task.hiddenAtVersion && !isTaskHidden(task)) delete task.hiddenAtVersion;
      task.updatedAt = Date.now();
      return task;
    });
  }

  setDispatchPaused(paused, expectedVersion, expectedQueue) {
    if (typeof paused !== "boolean" || !Number.isSafeInteger(expectedVersion))
      throw new Error("请从案头选择全局派发操作。");
    return this.update(state => {
      const current = state.dispatch ?? {paused:false, version:0};
      if (current.version !== expectedVersion || current.paused === paused)
        throw new Error("全局派发状态已变化，请核对案头。");
      if (!paused) {
        const queue = Object.values(state.tasks).filter(t => t.status === "queued").sort(compareExecutionOrder);
        if (!Array.isArray(expectedQueue) || expectedQueue.length !== queue.length ||
            queue.some((task,i) => task.id !== expectedQueue[i]))
          throw new Error("排队任务或顺序已变化，请核对全局队列后再恢复。");
      }
      state.dispatch = {paused, version:current.version + 1};
      return state.dispatch;
    });
  }

  reserve(canDispatch, model) {
    const snapshot = this.read();
    if (snapshot.dispatch?.paused) return undefined;
    const current = Object.values(snapshot.tasks);
    if (!current.some(task => task.status === "queued") || current.some(task => task.status === "running" || task.run?.stopUnconfirmed)) return undefined;
    if (canDispatch && !canDispatch()) return undefined;
    return this.update(state => {
      // The desk may have paused dispatch after the scheduler's initial read.
      if (state.dispatch?.paused) return undefined;
      if (model !== undefined && state.webModel !== undefined && state.webModel !== model) return undefined;
      const tasks = Object.values(state.tasks);
      if (tasks.some(task => task.status === "running" || task.run?.stopUnconfirmed)) return undefined;
      const task = tasks.filter(task => task.status === "queued")
        .sort(compareExecutionOrder)[0];
      if (!task) return undefined;
      if (task.queuedModel && task.queuedModel !== (model || state.webModel)) return undefined;
      // Pre-upgrade queues can contain overlapping writers which have never been dispatched.
      if (!task.run && task.mode === "write" && !task.workspace.isolated) isolateWriter(state, task, this.directory);
      const now = Date.now();
      task.requireInitialCheck ??= !task.run || task.report?.blockReason === "workspace_changed";
      if (task.report) {
        task.reportHistory ??= [];
        task.reportHistory.push({ ...task.report, runId: task.report.runId ?? task.run?.id ?? null,
          specRevision: task.report.specRevision ?? task.revision ?? 1 });
        task.resumeCheckpoint = task.recovery?.blockedRun && task.recovery.blockedRun === task.run?.id
          ? task.reportHistory.slice(0,-1).findLast(report => report.summary && report.outcome !== "blocked") || task.report
          : task.report;
        task.report = null;
      }
      task.status = "running";
      delete task.queuedModel;
      task.activity = "正在启动 Pi 执行器。";
      task.updatedAt = now;
      task.run = { id: randomUUID(), startedAt: now, pid: null, stopRequested: false,
        specRevision: task.revision ?? 1, notesAtStart: task.notes.length };
      return task;
    });
  }

  withRun(id, runId, edit) {
    return this.update(state => {
      const task = state.tasks[id];
      if (!task || task.status !== "running" || task.run.id !== runId) return false;
      const result = edit(task);
      if (result === false) return false;
      task.updatedAt = Date.now();
      return true;
    });
  }

  claim(id, runId, pid) {
    return this.withRun(id, runId, task => {
      if (task.run.pid !== null) return false;
      task.run.pid = pid;
      task.activity = "Preparing the project workspace.";
    });
  }

  processState(id, runId, values) {
    return this.withRun(id, runId, task => {
      if (values.launching) { task.requireInitialCheck = false; task.run.launching = true; task.run.host = values.host; }
      if (values.jobAttached) task.run.jobAttached = true;
      if (values.model) task.run.model = values.model;
      for (const key of ["notesQueued", "notesDelivered"]) {
        const count = values[key];
        if (Number.isInteger(count) && count >= 0 && count <= task.notes.length)
          task.run[key] = Math.max(task.run[key] ?? 0, count);
      }
      if (Number.isInteger(values.piPid) && values.piPid > 0) task.run.piPid = values.piPid;
      if (Array.isArray(values.skillsLoaded)) task.run.skillsLoaded = values.skillsLoaded.map(({ id, path, hash, name, selectedHash, read, at }) =>
        ({ id, path, name, selectedHash, hash: read?.complete && read.version === "verified" ? hash : null,
          read: read ? { fromLine: read.fromLine, toLine: read.toLine, limit: read.limit, truncated: read.truncated,
            complete: read.complete, version: read.version } : undefined, at, transport: "read" }));
      if (values.stopUnconfirmed === true) task.run.stopUnconfirmed = true;
      if (values.activity) task.activity = String(values.activity).slice(0, 500);
    });
  }

  progress(id, runId, { activity, check, passed = true, callId, starting = false, invalidate = false }) {
    return this.withRun(id, runId, task => {
      if (activity && !task.run.stopRequested) task.activity = activity;
      if (invalidate) {
        for (const item of task.evidence) {
          if (item.runId === runId) item.superseded = true;
        }
      }
      if (task.checks.includes(check)) {
        const attempt = !starting && callId && task.evidence.findLast(item =>
          item.runId === runId && item.command === check && item.callId === callId && item.pending);
        if (attempt) {
          Object.assign(attempt, { pending: false, passed, at: Date.now() });
        } else {
          for (const item of task.evidence) {
            if (item.runId === runId && item.command === check) item.superseded = true;
          }
          task.evidence.push({ runId, command: check, passed: !starting && passed, at: Date.now(),
            ...(starting && { callId, pending: true, startedAt: Date.now() }) });
        }
      }
    });
  }

  finish(id, runId, report) {
    return this.withRun(id, runId, task => {
      const missingChecks = task.checks.filter(command => !task.evidence.some(item =>
        item.runId === runId && item.command === command && item.passed !== false && !item.superseded));
      const verified = task.checks.length > 0 && missingChecks.length === 0;
      const delivered = report.notesDelivered ?? task.run.notesDelivered ?? task.run.notesAtStart ?? 0;
      const pendingNotes = delivered < task.notes.length;
      task.report = {
        outcome: report.outcome, ...(report.blockReason === "workspace_changed" && {blockReason:report.blockReason}), summary: report.summary ?? "", next: report.next ?? "",
        artifacts: report.artifacts ?? [], at: Date.now(), runId, specRevision: task.run.specRevision ?? task.revision ?? 1,
        ...(task.run.model && { model:task.run.model }),
        reviewStatus: "pending", notesDelivered: delivered, notesQueued: report.notesQueued ?? delivered,
        reportedChecks: report.reportedChecks ?? [], limitations: report.limitations ?? [],
      };
      // Save the full result in the same transaction. Polling, review tokens
      // and subsequent model prompts only need a bounded preview.
      if (task.report.summary.length > 4000) {
        this.db.prepare("INSERT INTO report_text(task, run, content) VALUES(?,?,?)")
          .run(id, runId, Buffer.from(task.report.summary));
        task.report.summary = task.report.summary.slice(0,3999).replace(/[\uD800-\uDBFF]$/, "") + "…";
        task.report.fullText = true;
      }
      if (task.sources?.length) task.report.sourceReads = [...(task.run.sourceReads ?? [])];
      if (report.stopUnconfirmed) task.run.stopUnconfirmed = true;
      if (pendingNotes) task.report.next = "有补充要求尚未进入本轮执行，请核对后继续任务。";
      if (task.run.stopUnconfirmed) {
        task.status = "blocked";
        task.report.next = "工具进程未确认停止，执行槽保持锁定。请核对本次 Pi 进程及其子进程后再处理。";
      }
      else if (task.run.stopRequested) task.status = "paused";
      else if (report.outcome === "interrupted") task.status = "interrupted";
      else if (report.outcome === "blocked") task.status = "blocked";
      else if (report.outcome === "decision") task.status = "decision";
      else if (task.workflowVersion !== 2 && report.outcome === "complete" && verified && !task.needsReview && !pendingNotes) task.status = "done";
      else task.status = "ready";
      if (task.status === "ready" && missingChecks.length) {
        task.report.limitations = [...task.report.limitations,
          ...missingChecks.map(command => "缺少本轮最后一次改动后按原命令成功执行的回执：" + command)];
      }
      if (task.status === "ready" && task.sources?.some(source => !task.report.sourceReads.includes(source.id))) {
        task.report.limitations = [...task.report.limitations, "本次执行未读取全部指定论文摘录，请核对改动依据。"];
      }
      if (["ready", "done"].includes(task.status) && task.report.artifacts.length)
        task.report.artifactStates = captureArtifacts(this.db, task);
      task.activity = "";
      task.run.endedAt = task.report.at;
    });
  }

  confirmStopped(id, runId, proof) {
    return this.update(state => {
      const task = state.tasks[id], run = task?.run;
      if (!run || run.id !== runId) throw Error("运行记录已变化，请刷新后重试。");
      if (run.stopConfirmation) return task;
      if (task.status !== "blocked" || !run.stopUnconfirmed) throw Error("本轮没有待核对的停止记录。");
      if (!["system-restarted","windows-job-empty"].includes(proof?.method) || !Number.isFinite(proof.checkedAt)
          || proof.checkedAt < run.startedAt || proof.checkedAt > Date.now()) throw Error("尚未取得本轮停止证据。");
      run.stopConfirmation = { method: proof.method, checkedAt: proof.checkedAt };
      run.stopUnconfirmed = false;
      if (run.stopRequested) task.status = "paused";
      task.activity = "已核实本轮进程停止，队列已释放。";
      task.updatedAt = Date.now();
      return task;
    });
  }

  reconcile(alive = processAlive) {
    const task = Object.values(this.read().tasks).find(item => item.status === "running");
    if (!task) return;
    if (task.run.pid ? alive(task.run.pid) : Date.now() - task.run.startedAt < 20_000) return;
    this.withRun(task.id, task.run.id, current => {
      if (current.run.pid !== task.run.pid) return false;
      current.status = current.run.stopRequested ? "paused" : "interrupted";
      if (current.run.piPid || current.run.launching) {
        current.run.stopUnconfirmed = true;
        current.status = "blocked";
      }
      current.activity = "The worker stopped. Review the saved workspace before continuing.";
      current.run.endedAt = Date.now();
    });
  }
}
