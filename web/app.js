import { deskPlan, compareAttention, stopHeld, needsAttention, createModelView, createSearchView, createDecisionView, projectLabels, reviewRows, needsReviewReason, missingDeliverableFiles, compareExecutionOrder, combineTranscript, currentReport, changesRequested, reportReviewLabel, draftPayload, fieldsFromTask, missingDraftFields, renderMarkdown, safeExternalUrl } from "./ui-core.js";

const byId = id => document.getElementById(id);
const ui = Object.fromEntries([
  "connection", "connection-label", "workspace", "show-tasks", "hide-tasks", "sidebar", "task-count", "new-task",
  "composer-owner-hint", "workspace-title", "main-workspace", "task-search", "reading-toggle", "margin-notes", "overview-tab", "overview-panel", "overview-body",
  "task-list", "filter-all", "filter-attention", "filter-hidden", "attention-count", "project-dir", "chat-tab", "task-tab",
  "chat-panel", "task-panel", "pane-hint", "detail-body", "scrim", "conversation", "timeline", "earlier", "new-messages",
  "composer", "prompt", "composer-caption", "new-submission", "send", "stop", "notice", "notice-message", "notice-close", "notice-action", "activity", "activity-label",
  "correction-banner", "correction-label", "cancel-correction", "restore-draft", "message-edits-return", "voice-button", "voice-cancel",
  "voice-status", "voice-help", "voice-help-message", "voice-help-toggle", "voice-help-close", "voice-recheck", "transcript-pending", "insert-transcript", "discard-transcript",
].map(id => [id, byId(id)]));
const labels = { draft: "草稿", queued: "排队中", running: "执行中", paused: "已暂停", interrupted: "已中断", blocked: "遇到阻塞", ready: "待审核", decision: "待决定", done: "已完成" };
const canResume = new Set(["paused", "interrupted", "blocked", "ready", "decision"]);
const canNote = new Set(["running", "queued", ...canResume]);
const mobile = matchMedia("(max-width: 720px)");
const formatTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const CHAT_KEY = "pi-workbench:composer:v2";
const EDIT_KEY = "pi-workbench:message-edits:v1";
const messageEdits = new Map();
let editingMessageId = null, inlineEditor = null, inlineSending = false;
let switchingFocus = false, switchingVersion = false, versionAnchor = null, refreshSequence = 0;
let timelineRows = new Map();
const draftRecords = new Map();
const actionRecords = new Map(), openTaskActions = new Map(), pendingTaskActions = new Map(), taskFeedback = new Map();
let state = { focus: null, tasks: [], messages: [], connection: "starting", busy: false };
let view = "chat", viewTaskId = null, filter = "all", sidebarOpen = false, newDraft = false;
let sidebarReturnFocus = null;
let sending = false, correction = null, composerBackup = null, composerRevision = 0, pendingSubmission = null;
let noticeKind = "", connectionLost = false, sidebarKey = "", timelineKey = "", timelineActivity = null, detailKey = "", overviewKey = "", pollTimer;
let noticeText = "", noticeReturnFocus = null, dismissedNotice = "";
let voiceHelpOpen = false, voiceChecking = false, voiceCheckMessage = "";
let actionForm = null, draftUI = null, draftSaving = false, catalog = [], catalogLoaded = false, catalogError = "";
let editingDraftId = null, taskSearch = "", readingMode = stored("pi-workbench:reading-mode") === true;
const voice = { phase: "idle", recordingId: null, operation: 0, baseText: "", baseRevision: 0, pendingText: "", stopFailed: false, cancelUnconfirmed: false, available: null, serverState: "idle", message: "" };

function el(tag, className = "", text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(className, text, action) {
  const node = el("button", className, text); node.type = "button"; node.addEventListener("click", action); return node;
}
function updateText(node, text) { if (node.textContent !== text) node.textContent = text; }
function stored(key) { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; } }
function saveLocal(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } }
function removeLocal(key) { try { localStorage.removeItem(key); } catch {} }
function showNotice(text = "", kind = "general", { passive = false } = {}) {
  const signature = kind + ":" + text;
  if (passive && text && dismissedNotice === signature) return;
  if (!text || !passive) dismissedNotice = "";
  if (!ui.notice.contains(document.activeElement)) noticeReturnFocus = document.activeElement;
  noticeText = text; noticeKind = text ? kind : "";
  if (ui["notice-message"].textContent !== text) ui["notice-message"].textContent = text;
  ui["notice-action"].hidden = kind !== "voice" || !text;
  ui.notice.hidden = !text;
}
function dismissNotice() {
  dismissedNotice = noticeKind + ":" + noticeText;
  const returnFocus = ui.notice.contains(document.activeElement);
  ui.notice.hidden = true;
  if (returnFocus) {
    let usable = Boolean(noticeReturnFocus && noticeReturnFocus.isConnected !== false && !noticeReturnFocus.disabled);
    for (let node = noticeReturnFocus; node; node = node.parentElement) if (node.hidden || node.inert) usable = false;
    const target = usable ? noticeReturnFocus : ui[view + "-tab"];
    target.focus({ preventScroll: true });
  }
}
function openVoiceHelp() {
  voiceHelpOpen = true; setView("chat"); renderVoice();
  ui["voice-help-close"].focus({ preventScroll: true });
}
function closeVoiceHelp() {
  voiceHelpOpen = false; renderVoice();
  if (!ui["voice-button"].disabled) ui["voice-button"].focus({ preventScroll: true });
  else ui.prompt.focus({ preventScroll: true });
}
let composerOwner, focusLoaded = false, composerDirty = false;
const slot = owner => owner === null ? "global" : "task:" + owner;
function hasDraft(draft) {
  return Boolean(draft?.text || draft?.backup || draft?.correction || draft?.pendingSubmission || draft?.pendingTranscript);
}
function saveComposer() {
  composerDirty = true;
  const previous = stored(CHAT_KEY) || {};
  const { byFocus = {}, owner, ...formerDraft } = previous;
  const parked = { ...byFocus };
  if (owner !== undefined && owner !== composerOwner && hasDraft(formerDraft)) parked[slot(owner)] = formerDraft;
  delete parked[slot(composerOwner)];
  if (!saveLocal(CHAT_KEY, { owner: composerOwner, byFocus: parked, text: ui.prompt.value, correction, backup: composerBackup, pendingSubmission, pendingTranscript: voice.pendingText })) {
    showNotice("当前文字仍保留在输入框，浏览器暂时无法保存草稿。", "storage");
    return false;
  }
  composerDirty = false;
  return true;
}
function composerSnapshot() { return { text: ui.prompt.value, correction, pendingSubmission }; }
function canSwapComposerDraft() { return Boolean(composerBackup && !correction && ui.prompt.value.trim()); }
function waitForComposerSend() {
  if (!sending && !inlineSending) return false;
  showNotice("消息正在发送，请等发送结果返回后再切换草稿。");
  return true;
}
function changedComposer() { composerRevision += 1; const saved = saveComposer(); renderComposer(); return saved; }
function loadComposer(savedComposer = {}) {
  correction = null; composerBackup = null; pendingSubmission = null; voice.pendingText = ""; ui.prompt.value = "";
  if (typeof savedComposer.text !== "string") return;
  ui.prompt.value = savedComposer.text.slice(0, 24000);
  if (savedComposer.correction && typeof savedComposer.correction.text === "string") correction = savedComposer.correction;
  if (savedComposer.backup && typeof savedComposer.backup.text === "string") {
    const legacyCorrection = typeof savedComposer.backup.correction?.text === "string" ? savedComposer.backup.correction : null;
    if (savedComposer.backup.text.trim() || legacyCorrection) composerBackup = { ...savedComposer.backup, correction: legacyCorrection };
  }
  if (savedComposer.pendingSubmission && typeof savedComposer.pendingSubmission.id === "string") pendingSubmission = savedComposer.pendingSubmission;
  if (typeof savedComposer.pendingTranscript === "string") voice.pendingText = savedComposer.pendingTranscript;
}
const initialComposer = stored(CHAT_KEY) || {};
composerOwner = initialComposer.owner;
loadComposer(initialComposer);
function syncComposerOwner(voiceBusy) {
  if (!focusLoaded) return false;
  const target = state.focus ?? null;
  if (composerOwner === undefined) {
    composerOwner = target;
    // A historical draft has no recorded task. Adopt it once, on the first successful state read.
    if ((ui.prompt.value || composerBackup || pendingSubmission || voice.pendingText) && !correction && !composerBackup?.correction) saveComposer();
  }
  if (target === composerOwner) return true;
  if (sending || voiceBusy || (composerDirty && !saveComposer())) return false;
  const saved = stored(CHAT_KEY) || {};
  loadComposer(saved.owner === target ? saved : saved.byFocus?.[slot(target)]);
  composerOwner = target; composerRevision++;
  migrateLegacyMessageEdits();
  return true;
}
const savedEdits = stored(EDIT_KEY);
if (Array.isArray(savedEdits?.drafts)) {
  for (const item of savedEdits.drafts) {
    if (!item || typeof item.id !== "string" || typeof item.original !== "string" || typeof item.text !== "string") continue;
    messageEdits.set(item.id, { id: item.id, sourceId: item.sourceId, original: item.original.slice(0,24000), text: item.text.slice(0,24000), at: item.at,
      pendingSubmission: typeof item.pendingSubmission?.id === "string" ? item.pendingSubmission : null, error: "" });
  }
  if (messageEdits.has(savedEdits.activeId)) editingMessageId = savedEdits.activeId;
}
function saveMessageEdits() {
  const saved = saveLocal(EDIT_KEY, { activeId: editingMessageId, drafts: [...messageEdits.values()] });
  if (!saved) showNotice("修改仍保留在原消息处，浏览器暂时无法保存。请暂时不要关闭页面。", "storage");
  return saved;
}
function migrateLegacyMessageEdits() {
  // Move old correction drafts without losing empty edits, ordinary backups,
  // or the client ID of a request whose acknowledgement may have been lost.
  if (!correction && !composerBackup?.correction) return;
  const add = snapshot => {
    const source = snapshot.correction;
    if (!source || typeof source.text !== "string") return null;
    let id = typeof source.id === "string" ? source.id : "recovered-" + crypto.randomUUID();
    const existing = messageEdits.get(id);
    if (existing && (existing.text !== snapshot.text || existing.original !== source.text)) id += "-recovered-" + crypto.randomUUID();
    if (!messageEdits.has(id)) messageEdits.set(id, { id, sourceId: source.id, original: source.text, text: snapshot.text, at: source.at, pendingSubmission: snapshot.pendingSubmission || null, error: "" });
    return id;
  };
  const active = correction ? add(composerSnapshot()) : null;
  if (composerBackup?.correction) add(composerBackup);
  if (active) editingMessageId = active;
  if (!saveMessageEdits()) return;
  if (correction) {
    const ordinary = composerBackup && !composerBackup.correction ? composerBackup : null;
    ui.prompt.value = ordinary?.text || ""; pendingSubmission = ordinary?.pendingSubmission || null;
    correction = null; composerBackup = null; composerRevision += 1;
  } else if (composerBackup?.correction) composerBackup = null;
  saveComposer();
}
migrateLegacyMessageEdits();
function taskLabel(task) { return changesRequested(task) ? "已要求修改" : labels[task.status] || task.status; }
function statusPill(task) { const hold = Boolean(task.run?.stopUnconfirmed); const node = el("span", "status-pill", hold ? "停止待确认" : task.branchBlocked ? "待选择续做位置" : task.stopping ? "暂停中" : taskLabel(task)); node.dataset.status = hold ? "blocked" : task.status; return node; }
function focusedTask() { return state.tasks.find(task => task.id === (viewTaskId || state.focus)); }
function folder(path) { return String(path ?? "").split(/[\\/]/).filter(Boolean).at(-1) || ""; }
function date(value) { return Number.isFinite(value) ? formatTime.format(value) : ""; }
async function copyText(text, trigger) {
  try { await navigator.clipboard.writeText(text); const label = trigger?.textContent; if (trigger) { trigger.textContent = "已复制"; setTimeout(() => { if (trigger.isConnected) trigger.textContent = label; }, 1400); } }
  catch { showNotice("复制失败，请选中内容手动复制。"); }
}
function markdown(text) { return renderMarkdown(document, text, { onCopy: copyText }); }
async function post(path, data) {
  if (["/api/chat", "/api/chat/edit", "/api/chat/compact", "/api/drafts/publish", "/api/tasks/recover"].includes(path) ||
      (path === "/api/tasks/control" && data.action === "resume")) data = { expectedModel: state.modelKey, ...data };
  let response;
  try { response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }); }
  catch { throw new Error("连接中断，操作结果尚未确认。当前输入已保留。"); }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(result.error || "操作未完成，请查看当前状态。"); error.status = response.status; error.code = result.code; error.binding = result.binding; throw error; }
  return result;
}
function replaceTask(task) {
  if (!task || typeof task.id !== "string") throw new Error("工作台未返回有效任务，已保留当前草稿。");
  const index = state.tasks.findIndex(item => item.id === task.id);
  if (index >= 0 && task.projectId === undefined && task.workspace?.projectRoot === state.tasks[index].workspace?.projectRoot)
    task.projectId = state.tasks[index].projectId;
  if (index < 0) state.tasks.push(task); else state.tasks[index] = task;
  return task;
}
function setView(next, id) {
  const changedTask = id && id !== viewTaskId;
  const leavingSidebar = mobile.matches && sidebarOpen;
  view = next; sidebarOpen = false;
  if (id) { viewTaskId = id; newDraft = false; }
  else if (next === "task" && !viewTaskId) viewTaskId = state.focus;
  layout(); renderSidebar(); if (next === "task") renderTask(); if (next === "overview") renderOverview();
  if (changedTask) ui["task-panel"].scrollTop = 0;
  if (leavingSidebar) {
    sidebarReturnFocus = null;
    ui[next + "-tab"].focus({ preventScroll: true });
  }
}
function layout() {
  for (const name of ["overview", "chat", "task"]) {
    ui[name + "-panel"].hidden = view !== name;
    ui[name + "-tab"].setAttribute("aria-selected", String(view === name));
    ui[name + "-tab"].tabIndex = view === name ? 0 : -1;
  }
  ui.workspace.classList.toggle("show-sidebar", sidebarOpen);
  ui.workspace.classList.toggle("reading-mode", readingMode && !mobile.matches);
  ui["reading-toggle"].setAttribute("aria-pressed", String(readingMode && !mobile.matches));
  ui["reading-toggle"].textContent = readingMode && !mobile.matches ? "退出专注" : "专注阅读"; ui["show-tasks"].setAttribute("aria-expanded", String(sidebarOpen));
  const drawerOpen = mobile.matches && sidebarOpen;
  ui.scrim.hidden = !drawerOpen;
  if (ui["main-workspace"]) ui["main-workspace"].inert = drawerOpen;
  ui.sidebar.inert = mobile.matches && !sidebarOpen;
  const task = newDraft ? null : focusedTask(), focus = state.tasks.find(item => item.id === state.focus);
  ui["task-tab"].textContent = newDraft || task?.status === "draft" ? "简报" : task ? "结果" : "任务";
  if (ui["workspace-title"]) ui["workspace-title"].textContent = view === "overview" ? "工作概览" : view === "chat" ? "工作台对话" : task?.title || (newDraft ? "新建任务简报" : "任务");
  ui["pane-hint"].textContent = view === "overview" ? "按项目统筹任务 · 已发布的工作共用一个队列" : view === "chat"
    ? (focus ? taskOrigin(focus) + " · " + focus.title : "全局对话 · 讨论清楚后再发布任务")
    : task?.run?.stopUnconfirmed ? "停止尚未确认 · 请先核实进程状态"
    : (newDraft || task?.status === "draft") ? "尚未发布 · 确认简报后再执行"
    : task?.status === "queued" ? queueHint(task)
    : changesRequested(task) ? "已要求修改 · 继续执行后再审核"
    : task?.status === "ready" ? "待你审核 · 先检查交付物与未完成事项" : "任务结果、交付物与执行证据";
  ui["pane-hint"].title = ui["pane-hint"].textContent;
  byId("global-discussion").hidden = view !== "chat" || !focus;
}
function sidebarFocusable() {
  return Array.from(ui.sidebar.querySelectorAll("button, summary, a[href], input, select, textarea, [tabindex]"))
    .filter(node => !node.disabled && !node.hidden && node.getAttribute("tabindex") !== "-1" && (!node.getClientRects || node.getClientRects().length));
}
function closeSidebar(restoreFocus = true) {
  const wasOpen = sidebarOpen, returnFocus = sidebarReturnFocus;
  sidebarOpen = false; sidebarReturnFocus = null; layout();
  if (wasOpen && restoreFocus) {
    const target = returnFocus && returnFocus.isConnected !== false ? returnFocus : ui["show-tasks"];
    target.focus({ preventScroll: true });
  }
}
function toggleSidebar() {
  if (sidebarOpen) { closeSidebar(); return; }
  sidebarReturnFocus = ui["show-tasks"]; sidebarOpen = true; layout();
  if (mobile.matches) (sidebarFocusable()[0] || ui.sidebar).focus({ preventScroll: true });
}
function rememberFeedback(task, text) {
  taskFeedback.set(task.id, { status:task.status, run:task.run?.id, text });
}
async function control(task, action, value, record = null, expectedRun) {
  const mutation = action !== "focus" && action !== "unfocus";
  if (!mutation) {
    if (switchingFocus || waitForComposerSend() || (composerDirty && !saveComposer())) return false;
    switchingFocus = true; renderComposer();
  }
  let applied = false, restoreActionFocus = false;
  if (mutation && pendingTaskActions.has(task.id)) return false;
  if (mutation) pendingTaskActions.set(task.id, action);
  if (record) { record.pending = true; record.error = ""; }
  if (mutation) renderTask();
  try {
    let payload = { id: task.id, action, value, expectedRun };
    if (!mutation) payload.expectedFocus = state.focus ?? null;
    if (record) {
      const expectedReview = record.kind === "accept" ? record.reviewToken : undefined;
      const signature = JSON.stringify([action, value, expectedReview]);
      if (!record.submission || record.submission.signature !== signature) record.submission = { id: crypto.randomUUID(), action, value, expectedReview, signature };
      record.awaitingConfirmation = true; persistAction(record);
      payload = { ...payload, clientActionId: record.submission.id, expectedReview: record.submission.expectedReview };
    }
    const result = await post("/api/tasks/control", payload);
    const changed = replaceTask(result.task || result);
    if (!mutation) state.focus = action === "focus" ? changed.id : null;
    if (record) {
      restoreActionFocus = actionForm === record && view === "task" && focusedTask()?.id === task.id;
      closeAction(record, true);
    }
    if (action === "note") rememberFeedback(changed, "补充已保存。" + (["running", "queued"].includes(changed.status) ? "请根据执行进度和结果核对是否落实。" : "任务尚未继续执行；准备好后可点击“继续执行任务”。"));
    if (action === "accept") rememberFeedback(changed, "审核结论已保存，任务已结项。");
    if (action === "priority") rememberFeedback(changed, "优先级已保存。");
    if (action === "resume" && changed.status === "queued") rememberFeedback(changed, "任务已进入队列，派发状态可在案头查看。");
    if (action === "pause") rememberFeedback(changed, changed.status === "paused" ? "任务已暂停。" : "暂停请求已发送，请等待停止确认。");
    applied = true; detailKey = ""; render();
    return true;
  } catch (error) {
    if (record) {
      record.uncertain = !Number.isInteger(error.status) || error.status >= 500; record.awaitingConfirmation = record.uncertain;
      record.error = error.message + (record.uncertain ? " 请用“核对提交结果”确认本次操作，不会重复追加相同内容。" : " 当前选择与备注已保留。");
      persistAction(record);
    }
    else showNotice(error.message);
    return false;
  } finally {
    if (!mutation) { switchingFocus = false; renderComposer(); }
    if (mutation) pendingTaskActions.delete(task.id);
    if (record) record.pending = false;
    if (mutation) { detailKey = ""; render(); }
    if (applied && restoreActionFocus && view === "task" && focusedTask()?.id === task.id && !currentAction(task)) {
      const feedback = ui["detail-body"].querySelector(".task-feedback"); feedback?.setAttribute("tabindex", "-1"); feedback?.focus({preventScroll:true});
    }
  }
}
function openTask(task) { setView("task", task.id); }
function appendDiscussionHistory(actions, task) {
  if (task && !task.hidden) actions.append(button("text-button", "回看讨论", () => reviewDiscussion(task, taskOrigin(task))));
}
function discussionButton(task) {
  const trigger = button("text-button", state.focus === task.id ? "回到对话" : "转到对话讨论此任务", async () => {
    trigger.disabled = true;
    try {
      if (state.focus !== task.id && !await control(task, "focus")) return;
      if (view === "task" && focusedTask()?.id === task.id) { setView("chat"); ui.prompt.focus(); }
    } finally { trigger.disabled = false; }
  });
  return trigger;
}
function withVisibilityControl(task, row, source) {
  if (task.run?.stopUnconfirmed || ["running","queued"].includes(task.status)) return row;
  const wrap = el("div","visibility-row"), label = task.hidden ? "恢复" : "隐藏";
  const toggle = button("text-button visibility-toggle",label, async () => {
    toggle.disabled = true;
    try {
      const result = await post("/api/tasks/visibility", { id:task.id, hidden:!task.hidden, expectedVersion:task.visibilityVersion });
      replaceTask(result);
      void refresh();
      if (filter === "hidden" && !state.tasks.some(t => t.hidden)) filter = "all";
      render();
      if (source === "overview" && view === "overview") (ui["overview-body"].querySelector(".visibility-toggle") || ui["overview-tab"]).focus({preventScroll:true});
      else if (source === "sidebar") ui["filter-" + (filter === "all" && result.hidden ? "hidden" : filter)].focus({preventScroll:true});
    } catch(error) { showNotice(error.message); }
    finally { toggle.disabled = false; }
  });
  toggle.dataset.visibilityTask=task.id;
  toggle.setAttribute("aria-label",label+"任务「"+task.title+"」");
  toggle.title=task.hidden ? "恢复到工作目录、案头和对话成果卡" : "隐藏任务和成果卡，保留对话原文，可在「已隐藏」恢复";
  wrap.append(row,toggle); return wrap;
}

function taskGroup(title, key, hasHold, className) {
  if (!key || hasHold) {
    const group = el("section",className); group.append(el("h3","task-group-label",title)); return group;
  }
  const group=el("details",className), summary=el("summary","task-group-label",title);
  const storageKey="pi-workbench:fold:"+key;
  group.open=stored(storageKey)!==true;
  group.addEventListener("toggle",()=>{ if (group.isConnected) saveLocal(storageKey,!group.open); });
  group.append(summary); return group;
}
let labelsByRoot = new Map(), discussionLabels = new Map();
function projectName(task) { return labelsByRoot.get(task.workspace?.projectRoot) || task.workspace?.projectName || folder(task.workspace?.cwd); }
function taskOrigin(task, owner = state.projects?.find(p => p.id === task.projectId)?.name) {
  return [...new Set([owner, projectName(task)].filter(Boolean))].join(" / ") || "未指定目录";
}
function renderSidebar() {
  const selectedId = view === "overview" ? null : view === "task" ? viewTaskId || state.focus : state.focus;
  const owners = new Map((state.projects || []).map(p => [p.id,p.name]));
  const key = JSON.stringify([filter, taskSearch, selectedId, newDraft, state.tasks.map(t => [t.id, t.title, owners.get(t.projectId), t.status, t.stopping, Boolean(t.run?.stopUnconfirmed), t.updatedAt,t.hidden,t.priority,t.createdAt,t.workspace?.projectRoot,projectName(t)])]);
  if (key === sidebarKey) return; sidebarKey = key;
  const visible = state.tasks.filter(t => !t.hidden), hidden = state.tasks.filter(t=>t.hidden);
  const count = visible.filter(needsAttention).length;
  ui["task-count"].textContent = visible.length; ui["attention-count"].textContent = count || "";
  ui["filter-hidden"].hidden = !hidden.length && filter !== "hidden";
  ui["filter-hidden"].setAttribute("aria-pressed",String(filter==="hidden"));
  ui["filter-all"].setAttribute("aria-pressed", String(filter === "all")); ui["filter-attention"].setAttribute("aria-pressed", String(filter === "attention"));
  const rank = task => task.run?.stopUnconfirmed ? 1 : ["running", "queued"].includes(task.status) ? 0 : needsAttention(task) ? 1 : task.status === "done" ? 2 : 3;
  const tasks = (filter==="hidden" ? hidden : visible).filter(t => (filter !== "attention" || needsAttention(t)) && (!taskSearch || [t.title, owners.get(t.projectId), projectName(t), t.workspace?.projectRoot, folder(t.workspace?.cwd), t.run?.stopUnconfirmed ? "停止待确认" : taskLabel(t)].some(v => String(v || "").toLowerCase().includes(taskSearch)))).sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? compareExecutionOrder(a, b) : rank(a) === 1 ? compareAttention(a, b) : b.updatedAt - a.updatedAt));
  const rows = []; let previousGroup = -1, section;
  for (const task of tasks) {
    const group = rank(task);
    if (group !== previousGroup) {
      section = taskGroup(["进行中","需要处理","最近完成","其他任务"][group],
        (filter==="hidden" || taskSearch) ? null : [null,"sidebar-needs","sidebar-done",null][group],
        group===1 && tasks.some(t=>t.run?.stopUnconfirmed),"task-group");
      rows.push(section);
      previousGroup = group;
    }
    const row = button("task-row", "", () => openTask(task)); row.dataset.taskId = task.id;
    row.setAttribute("aria-current", String(!newDraft && task.id === selectedId)); row.title = task.title;
    const meta = el("span", "task-row-meta"); meta.append(statusPill(task), el("span", "task-dir", taskOrigin(task, owners.get(task.projectId))));
    row.append(el("span", "task-row-title", task.title || "未命名草稿"), meta); section.append(withVisibilityControl(task,row,"sidebar"));
  }
  if (!rows.length) rows.push(el("p", "empty-list", taskSearch ? "没有匹配的任务。试试其他关键词。" : filter === "all" ? "可以先聊一个想法，或写一份任务草稿。" : "暂时没有待处理事项。"));
  const active = document.activeElement?.dataset; ui["task-list"].replaceChildren(...rows);
  if (active?.taskId || active?.visibilityTask) Array.from(ui["task-list"].querySelectorAll("button")).find(row =>
    (active.taskId && row.dataset.taskId === active.taskId) || (active.visibilityTask && row.dataset.visibilityTask === active.visibilityTask))?.focus({ preventScroll:true });
}
let projectFilter = stored("pi-workbench:desk-project") || "", projectEditor = null, projectMenuKey = "";
function openProjectEditor(project) {
  projectEditor = project ? { id: project.id, revision: project.revision } : {};
  byId("project-heading").textContent = project ? "编辑项目" : "新建项目";
  byId("project-name").value = project?.name || "";
  byId("project-goal").value = project?.goal || "";
  byId("project-paths").value = project?.directories.join("\n") || "";
  const candidates = byId("project-candidates");
  candidates.replaceChildren();
  const available = new Set(state.tasks.filter(task => !task.projectId && !task.hidden).map(task => task.workspace.projectRoot));
  for (const directory of available) {
    if (!directory) continue;
    const add = button("text-button", "＋ " + (labelsByRoot.get(directory) || folder(directory)), () => {
      const input = byId("project-paths");
      const paths = input.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
      if (!paths.includes(directory)) input.value = [...paths, directory].join("\n");
    });
    add.title = directory;
    candidates.append(add);
  }
  byId("project-error").hidden = true;
  byId("project-dialog").showModal();
}
function renderProjectMenu() {
  const projects = state.projects || [];
  const selected = projects.find(item => item.id === projectFilter);
  if (!selected && state.projects) projectFilter = "";
  const menu = byId("project-filter"), key = JSON.stringify(projects.map(p => [p.id,p.name]));
  if (key !== projectMenuKey) {
    projectMenuKey = key;
    menu.replaceChildren();
    for (const project of [{id:"",name:"全部项目"}, ...projects]) {
      const option = el("option", "", project.name);
      option.value = project.id; menu.append(option);
    }
  }
  menu.value = projectFilter;
  byId("project-edit").hidden = !selected;
  return selected;
}
function selectDeskProject(id) {
  projectFilter = id;
  saveLocal("pi-workbench:desk-project", projectFilter);
  renderOverview();
  ui["overview-panel"].scrollTop = 0;
  byId("project-filter").focus({preventScroll:true});
}
byId("project-filter").addEventListener("change", event => selectDeskProject(event.target.value));
byId("project-create").addEventListener("click", () => openProjectEditor(null));
byId("project-edit").addEventListener("click", () => openProjectEditor(renderProjectMenu()));
byId("project-cancel").addEventListener("click", () => byId("project-dialog").close());
byId("project-form").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = byId("project-save"), error = byId("project-error");
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const { id } = await post("/api/projects/save", { ...projectEditor, name: byId("project-name").value,
      goal: byId("project-goal").value, directories: byId("project-paths").value.split(/\r?\n/).map(path => path.trim()).filter(Boolean) });
    byId("project-dialog").close();
    projectFilter = id;
    saveLocal("pi-workbench:desk-project", projectFilter);
    await refresh();
  } catch (problem) {
    error.textContent = problem.message; error.hidden = false;
  } finally { submit.disabled = false; }
});

const decisions = createDecisionView({ el, button, disclosure, date, post, refresh, openTask, byId });
const modelView = createModelView({ byId, el, fetch, post, refresh, getState: () => state, showNotice });
function connectionSummary() {
  if (connectionLost) return ["已断开", "浏览器无法连接工作台"];
  if (state.connection !== "online") return state.connection === "starting"
    ? ["正在连接", "正在启动本机 Pi"] : ["已断开", "本机 Pi 已断开"];
  if (state.modelKey === null) return ["Pi 已连接", "请选择模型"];
  if (state.modelHealth === "unavailable") return ["Pi 已连接", "模型暂不可用"];
  if (state.modelHealth === "checking") return ["Pi 已连接", "正在检查模型服务"];
  const response = state.modelResponse;
  if (response?.status === "retrying") return ["Pi 已连接", "正在重试模型请求"];
  if (state.modelHealth === "reachable") return ["Pi 已连接", response?.status === "failed" ? "服务可达 · 上次请求失败" : response?.status === "responded" ? "服务可达 · 上次已响应" : "服务可达 · 尚未验证回复"];
  if (response?.status === "failed") return ["Pi 已连接", "上次请求 · " + response.reason];
  return ["Pi 已连接", response?.status === "responded" ? "上次请求已收到模型响应" : "尚未收到当前模型的对话回复"];
}

function queueHint(task) {
  return deskPlan(state.tasks, state.projects, "", state).hints.get(task.id) || "等待执行";
}

function dispatchPanel(project, queue, held) {
  const {paused, version} = state.dispatch ?? {paused:false, version:0};
  const panel = el("div", "desk-dispatch");
  const waiting = state.modelHealth === "unavailable" || state.modelKey === null;
  const summary = paused ? "全局派发已暂停" : held ? "全局队列" :
    state.modelKey === null ? "等待选择模型" : waiting ? "模型恢复后按顺序执行" : "全局队列";
  panel.append(el("span","",summary + " · " + queue.size + " 项排队"));
  if (project) {
    panel.append(button("text-button","查看全局队列 ↗",()=>selectDeskProject("")));
    return panel;
  }
  const change = button("text-button",paused ? "恢复全局派发" : "暂停全局派发",async()=>{
    if (change.disabled) return;
    change.disabled = true;
    try {
      await post("/api/dispatch",{paused:!paused,expectedVersion:version,expectedQueue:paused ? [...queue.keys()] : undefined});
    } catch (error) { showNotice(error.message); }
    finally { await refresh(); change.disabled = false; }
  });
  if (!paused) {
    panel.append(change,el("span","muted small","不影响正在执行的任务"));
  } else {
    const review = el("details","dispatch-review");
    review.dataset.order = JSON.stringify([version,...queue.keys()]);
    const previous = byId("overview-body").querySelector(".dispatch-review");
    review.open = previous?.open === true && previous.dataset.order === review.dataset.order;
    review.append(el("summary","","核对并恢复"));
    const ordered = el("ol","");
    const byTask = new Map(state.tasks.map(task=>[task.id,task]));
    for (const id of queue.keys()) {
      const task = byTask.get(id);
      ordered.append(el("li","",task.title + " · " + taskOrigin(task)));
    }
    if (queue.size) review.append(ordered);
    review.append(el("p","muted small",held ? "恢复后仍须核实停止状态。" : waiting ?
      "恢复后，模型服务一旦可用就会自动派发。" : "恢复后，执行器空闲时会自动领取排队任务。"),change);
    panel.append(review);
  }
  return panel;
}

function renderOverview() {
  if (view !== "overview") return;
  const project = renderProjectMenu();
  const {needs, active, done, outside, held, hints, groups, queue} = deskPlan(state.tasks, state.projects, project?.id, state);
  const tasks = [...needs, ...active, ...done];
  const key = JSON.stringify([project, connectionSummary(), state.dispatch, queue.size, state.focus, outside, held?.id, held?.title,
    state.projects?.map(p => [p.id,p.name]), tasks.map(t => [t.id,t.title,t.status,t.updatedAt,t.stopping,stopHeld(t),
      t.branchBlocked,t.projectId,projectName(t),t.priority,t.createdAt,hints.get(t.id)])]);
  if (key === overviewKey) return; overviewKey = key;
  const sorted = [...tasks].sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const root = el("div", "desk-spread");
  const header = el("header", "desk-masthead"), title = el("div", "desk-title"), edition = el("div", "desk-edition");
  title.append(el("p", "desk-kicker", "PI / 工作目录"), el("h2", "", project?.name || "案头"));
  const lead = tasks[0];
  if (project) title.append(el("p","desk-deck",project.goal || project.directories.join(" · ")));
  else if (lead) {
    const label = needs.length ? "先看" : active.length ? "跟进" : "最近完成";
    const jump = button("desk-first", "", () => openTask(lead));
    jump.append(el("span","",label + " · " + (lead.title || "未命名草稿") + " ↗"), el("span","desk-hint",hints.get(lead.id)));
    title.append(jump);
  }
  const [label, detail] = connectionSummary();
  edition.append(el("span", "desk-edition-label", "工作台状态"), el("strong", "", label), el("span", "", detail));
  header.append(title, edition); root.append(header);
  const counts = el("div", "desk-counts");
  for (const [n,label,sub] of [[needs.length,"需要你处理","草稿、审核、暂停与异常"],[active.length,"进行中",active.filter(t=>t.status==="running").length + " 执行 · " + active.filter(t=>t.status==="queued").length + " 排队"],[done.length,"已完成","已确认结项"]]) {
    const metric = el("div", "desk-count"); metric.append(el("strong", "desk-number", String(n).padStart(2,"0")), el("span", "desk-count-label", label), el("span", "desk-count-sub", sub)); counts.append(metric);
  }
  root.append(counts);
  const columns = el("div", "desk-columns"), main = el("div", "desk-primary"), side = el("aside", "desk-secondary");
  if (held) {
    const warning = el("div","desk-warning");
    warning.append(el("strong","","停止尚未确认 · 全局队列暂不派发"),
      button("text-button", "核实进程 · " + held.title + " ↗", () => openTask(held)));
    root.append(warning);
  }
  if (queue.size || state.dispatch?.paused) root.append(dispatchPanel(project,queue,held));
  if (outside) root.append(button("text-button desk-outside", "其他项目还有 " + outside + " 项待处理 · 查看全部", () => selectDeskProject("")));
  const names = new Map((state.projects || []).map(p => [p.id,p.name]));
  const rowFor = (task, detail = true) => {
    const row = button("desk-task", "", () => openTask(task)); row.dataset.overviewTask = task.id;
    const copy = el("span", "desk-task-copy"), meta = el("span", "desk-task-meta");
    copy.append(el("strong", "", task.title || "未命名草稿"));
    const hint = detail && hints.get(task.id);
    if (hint) copy.append(el("span", "desk-hint", hint));
    meta.append(el("span", "", taskOrigin(task, project ? null : names.get(task.projectId))));
    if (date(task.updatedAt)) meta.append(el("span", "", "更新 " + date(task.updatedAt)));
    copy.append(meta); row.append(copy,statusPill(task),el("span","desk-arrow","→"));
    return row;
  };
  const group = (name, list, empty, number, limit) => {
    const section = taskGroup(name,number==="02" ? null : "desk-"+number,list.some(stopHeld),"desk-section");
    if (!list.length) section.append(el("p","desk-empty",empty)); else section.append(...list.slice(0,limit).map(t=>withVisibilityControl(t,rowFor(t),"overview")));
    if (list.length > limit) section.append(el("p","desk-empty","另有 " + (list.length - limit) + " 项，可从工作目录查找。"));
    return section;
  };
  main.append(group("需要你处理",needs,"暂时没有需要你确认的工作。","01",Infinity),group("进行中的工作",active,"当前没有排队或执行中的任务。","02",Infinity),group("最近完成",done,"尚无已确认结项的任务。","03",5));
  const current = tasks.find(t => t.id === state.focus);
  if (project) {
    side.append(decisions.panel(project, tasks));
    side.append(el("p","desk-kicker","项目进展"),el("h3","","最近更新"));
    for (const task of sorted.slice(0, 3)) {
      const progress = currentReport(task)?.summary || hints.get(task.id) || task.objective || "";
      side.append(rowFor(task, false), el("p","",progress.length > 180 ? progress.slice(0, 180) + "…" : progress));
    }
    if (!sorted.length) side.append(el("p","","关联目录中暂无可见任务。"));
    side.append(disclosure("关联目录", plainList(project.directories)));
  } else if (groups.length) {
    const panel = el("details", "desk-projects");
    const foldKey = "pi-workbench:fold:projects";
    const initialOpen = !(stored(foldKey) ?? mobile.matches);
    panel.open = initialOpen;
    panel.addEventListener("toggle", () => { if (panel.isConnected && (panel.open !== initialOpen || stored(foldKey) !== null)) saveLocal(foldKey, !panel.open); });
    panel.append(el("summary","","项目一览 · " + groups.length), el("div","muted small","有任务在执行或排队时显示进度"));
    for (const {project:owner, lead, waiting, active:working, done:finished, execution} of groups) {
      const item = el("div","desk-project");
      const counts = [waiting && waiting + " 项待处理", working && working + " 项进行中", finished && finished + " 项已完成"].filter(Boolean);
      item.append(owner ? button("text-button desk-project-link", owner.name + " ↗", () => selectDeskProject(owner.id)) :
        el("strong","",projectName(lead) || "未指定目录"), el("span","desk-project-count",counts.join(" · ")));
      const itemTask = stopHeld(lead) ? lead : execution || lead;
      const jump = button("desk-lead","",() => openTask(itemTask));
      jump.dataset.lead = itemTask.id;
      const hint = execution || stopHeld(lead) ? hints.get(itemTask.id) : taskLabel(itemTask) + " · " + date(itemTask.updatedAt);
      jump.append(el("span","",itemTask.title || "未命名草稿"),el("span","desk-hint",hint));
      item.append(jump);
      panel.append(item);
    }
    columns.append(panel);
  } else side.append(el("h3","","从一次讨论开始"),el("p","","在对话中说明想做的事，确认范围后再发布任务。"));
  if (project && !current && state.focus) side.append(el("p","muted small","当前讨论关注其他任务。打开本项目的任务后，可选择继续讨论。"));
  if (current && !project) {const focusBlock = el("div","desk-current"); focusBlock.append(el("span","desk-kicker","当前讨论关注"),rowFor(current, false)); side.append(focusBlock);}
  side.append(button("detail-button primary desk-chat","打开工作台对话",() => setView("chat")));
  columns.append(main,side); root.append(columns);
  const focused = document.activeElement?.dataset.overviewTask, leadId = document.activeElement?.dataset.lead;
  ui["overview-body"].replaceChildren(root);
  if (leadId) Array.from(ui["overview-body"].querySelectorAll(".desk-lead")).find(n => n.dataset.lead === leadId)?.focus({preventScroll:true});
  if (focused) Array.from(ui["overview-body"].querySelectorAll(".desk-task")).find(n => n.dataset.overviewTask === focused)?.focus({preventScroll:true});
}
function canReplaceComposer(nextCorrection = null) {
  if (waitForComposerSend() || (focusLoaded && composerOwner !== (state.focus ?? null))) return false;
  const hasCurrent = Boolean(ui.prompt.value.trim() || correction);
  // Only successive correction targets belong to the same replacement flow.
  // A retained draft must not displace independently written input after that flow ends.
  if (composerBackup && hasCurrent && !(correction && nextCorrection)) {
    showNotice("当前文字尚未发送，另一份草稿也已保留。请先处理当前文字，或用下方草稿按钮查看保留内容。");
    setView("chat"); ui.prompt.focus();
    return false;
  }
  return true;
}
function replaceComposer(text, nextCorrection = null) {
  if (!canReplaceComposer(nextCorrection)) return false;
  if (!composerBackup && (ui.prompt.value.trim() || correction) && (ui.prompt.value !== text || nextCorrection)) composerBackup = composerSnapshot();
  ui.prompt.value = text.slice(0, 24000); correction = nextCorrection; pendingSubmission = null;
  changedComposer(); setView("chat"); ui.prompt.focus();
  return true;
}
function restoreComposerDraft() {
  if (!composerBackup || waitForComposerSend()) return;
  const restored = composerBackup;
  // Keep independently written input (and an uncertain send's retry identity)
  // available when looking at the older draft. Restoring during a correction
  // retains the existing meaning: leave that correction and return to its draft.
  const current = canSwapComposerDraft() ? composerSnapshot() : null;
  ui.prompt.value = restored.text; correction = restored.correction || null;
  pendingSubmission = restored.pendingSubmission || null; composerBackup = current;
  const saved = changedComposer(); ui.prompt.focus();
  if (saved) showNotice(current ? "已切换草稿，刚才的文字也已保留；可再次点击下方按钮切回。" : "已恢复原草稿。");
}
function correctMessage(message) {
  if (sending || inlineSending || switchingVersion) return;
  if (!messageEdits.has(message.id)) {
    messageEdits.set(message.id, { id: message.id, original: message.text,
      text: correctionPresentation(message.text)?.text ?? message.text, at: message.at, pendingSubmission: null, error: "" });
  }
  editingMessageId = message.id;
  saveMessageEdits(); setView("chat"); renderTimeline(); renderComposer();
  inlineEditor?.input.focus({ preventScroll: true });
  inlineEditor?.input.scrollIntoView?.({ block: "nearest" });
}
function discussionLabel(message) {
  const binding = message?.discussion;
  if (binding?.kind === "task") {
    return discussionLabels.get(binding.taskId) || "原任务";
  }
  if (binding?.kind === "global") return "全局讨论";
  if (binding?.kind === "changed") return "原工作区已变更或无法确认";
  return binding ? "早期记录 · 全局讨论" : "";
}
function refreshInlineEditor() {
  if (!inlineEditor || inlineEditor.id !== editingMessageId) return;
  const { record, submit, cancel, stash, input, status, context, copy } = inlineEditor;
  const message = state.messages.find(m=>m.id === record.id) ?? inlineEditor.source;
  const changed = message.discussion?.kind === "changed";
  updateText(context, discussionLabel(message) || "发送前将核对原消息归属");
  copy.hidden = !changed;
  const voiceBusy = ["starting", "recording", "transcribing", "cancelling"].includes(voice.phase);
  const pending = record.pendingSubmission;
  const oldDelivery = pending && pending.kind !== "branch";
  submit.disabled = changed || inlineSending || sending || switchingVersion || state.busy || voiceBusy || state.connection !== "online" || !record.text.trim();
  updateText(submit, inlineSending ? "正在重发…" : oldDelivery ? "作为新版本发送" : pending ? "重试发送" : "从这里重发");
  cancel.disabled = stash.disabled = inlineSending;
  input.readOnly = inlineSending;
  const feedback = changed ? "无法沿用原工作区。请复制文字，核对目标后另发新消息。" : record.error || (oldDelivery ? "旧版发送结果未确认。请核对历史，再决定是否从这里重发。" :
    state.connection !== "online" ? "连接恢复后可以重发，修改已保留。" :
    state.busy ? "回复结束后可以重发。" : voiceBusy ? "录音或转写结束后可以重发。" : "");
  status.hidden = !feedback;
  updateText(status, feedback); status.classList.toggle("inline-edit-error", Boolean(record.error));
}
function closeMessageEditor(discard = false) {
  if (inlineSending) return;
  const id = editingMessageId, record = messageEdits.get(id);
  if (discard || (!record?.pendingSubmission && record?.text === (correctionPresentation(record?.original)?.text ?? record?.original))) messageEdits.delete(id);
  editingMessageId = null; inlineEditor = null;
  saveMessageEdits(); renderTimeline(); renderComposer();
  const trigger = Array.from(ui.timeline.querySelectorAll("button")).find(node => node.dataset.editMessage === id);
  (trigger || ui.prompt).focus({ preventScroll: true });
}
async function sendMessageEdit(record) {
  refreshInlineEditor();
  if (record.id !== editingMessageId || !inlineEditor || inlineEditor.submit.disabled || inlineSending) return;
  const text = record.text;
  if (record.pendingSubmission?.kind !== "branch" || record.pendingSubmission.input !== text) {
    record.pendingSubmission = { id: crypto.randomUUID(), input: text, kind: "branch" };
  }
  record.error = ""; inlineSending = true; saveMessageEdits(); renderComposer();
  const oldNode = inlineEditor.node;
  try {
    const result = await post("/api/chat/edit", { messageId: record.sourceId || record.id, text, clientMessageId: record.pendingSubmission.id });
    anchorVersionChange(result, oldNode);
    messageEdits.delete(record.id); editingMessageId = null; inlineEditor = null; saveMessageEdits();
    await refresh();
  } catch (error) { record.error = error.message + " 修改已保留，可在这里重试。"; saveMessageEdits(); }
  finally { inlineSending = false; renderTimeline(); renderComposer(); }
}
function messageEditor(message, node, content, top) {
  const record = messageEdits.get(message.id), form = el("form", "message-edit-form");
  const field = formField("message-edit-input", "编辑消息", record.text, { rows: 3, maxLength: 24000 });
  const status = el("p", "inline-edit-status"); status.id = "message-edit-status"; status.setAttribute("role", "status");
  field.wrapper.querySelector("label").className = "sr-only";
  field.input.setAttribute("aria-describedby", "message-edit-status");
  field.input.addEventListener("input", () => {
    record.text = field.input.value; record.error = "";
    if (record.pendingSubmission?.input !== record.text) record.pendingSubmission = null;
    saveMessageEdits(); refreshInlineEditor();
  });
  field.input.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!inlineEditor.submit.disabled) form.requestSubmit(); }
    if (event.key === "Escape") { event.preventDefault(); closeMessageEditor(); }
  });
  const actions = el("div", "inline-edit-actions"), submit = el("button", "detail-button primary", "从这里重发"); submit.type = "submit";
  submit.title = "基于这条消息之前的对话重新回答（Ctrl / ⌘ + Enter）";
  submit.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
  const stash = button("text-button edit-stash", "稍后再改", () => closeMessageEditor());
  stash.title = "保留文字并收起（Esc）";
  const cancel = button("detail-button", "取消", () => closeMessageEditor(true)); cancel.title = "取消本条修改";
  const copy = button("text-button", "复制文字", event => void copyText(field.input.value,event.currentTarget));
  actions.append(stash, cancel, copy, submit);
  form.append(field.wrapper, status, actions);
  form.addEventListener("submit", event => { event.preventDefault(); return sendMessageEdit(record); });
  const context = el("span", "message-edit-label");
  top.append(context); content.append(top, form); node.append(content); node.classList.add("is-editing");
  inlineEditor = { id: message.id, record, node, input: field.input, status, submit, cancel, stash, context, copy, source:message };
  refreshInlineEditor(); return node;
}
function anchorVersionChange(result, node) {
  if (result.messageId) versionAnchor = { messageId: result.messageId, top: node.getBoundingClientRect?.().top,
    restoreFocus: node.contains(document.activeElement) || document.activeElement === document.body };
}
async function switchMessageVersion(message, versionId, node) {
  if (state.busy || state.connection !== "online" || inlineSending || sending || switchingVersion || versionId === message.versionId) return;
  const previousFocus = document.activeElement;
  const versions = message.versions.map(version => version.id);
  const direction = versions.indexOf(versionId) < versions.indexOf(message.versionId) ? "上一版本" : "下一版本";
  let nextId;
  switchingVersion = true; renderComposer();
  try {
    const result = await post("/api/chat/version", { messageId: message.id, versionId });
    nextId = result.messageId || message.id;
    anchorVersionChange({ messageId: nextId }, node);
    const anchor = versionAnchor;
    if (editingMessageId) { editingMessageId = null; inlineEditor = null; saveMessageEdits(); }
    await refresh();
    if (!state.messages.some(m => m.id === nextId) && state.more) {
      const branch = state.branch;
      await loadEarlier(nextId);
      if (state.branch === branch && state.messages.some(m => m.id === nextId)) {
        versionAnchor = anchor;
        renderTimeline();
      }
    }
  } catch (error) { showNotice(error.message); }
  finally {
    switchingVersion = false; renderComposer();
    const target = timelineRows.get("msg:" + nextId)?.node, active = document.activeElement;
    if (view === "chat" && node.contains(previousFocus) && target &&
        (active === target || active === document.body || active === previousFocus)) {
      const steps = Array.from(target.querySelectorAll(".version-step")).filter(step => !step.disabled);
      (steps.find(step => step.getAttribute("aria-label") === direction) || steps[0])?.focus({ preventScroll: true });
    }
  }
}
function versionPicker(message, node) {
  const versions = message.versions || [], index = versions.findIndex(version => version.id === message.versionId);
  if (versions.length < 2 || index < 0) return null;
  const picker = el("div", "message-versions");
  picker.setAttribute("role", "group"); picker.setAttribute("aria-label", "消息版本");
  for (const [offset, label, glyph] of [[-1, "上一版本", "‹"], [1, "下一版本", "›"]]) {
    const target = versions[index + offset];
    const control = button("version-step", glyph, () => target && switchMessageVersion(message, target.id, node));
    control.dataset.versionAvailable = String(Boolean(target));
    control.setAttribute("aria-label", label); control.title = label;
    if (offset === 1) {
      const count = el("span", "version-count", (index + 1) + " / " + versions.length);
      count.setAttribute("aria-label", "第 " + (index + 1) + " 版，共 " + versions.length + " 版"); picker.append(count);
    }
    picker.append(control);
  }
  return picker;
}
function correctionPresentation(text) {
  text = String(text ?? "");
  const prefix = "更正我此前的一条消息：\n\n原消息：", separator = "\n\n更正后的内容：\n\n";
  const suffix = "\n\n这是一条保留历史的新更正。已经发布的任务范围如需变化，请先明确对应任务的补充内容。";
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return null;
  const split = text.indexOf(separator, prefix.length);
  if (split < 0 || split - prefix.length > 601) return null;
  return { original: text.slice(prefix.length, split), text: text.slice(split + separator.length, -suffix.length) };
}
function welcome() {
  const node = el("section", "welcome"); node.append(el("span", "welcome-mark", "π"), el("h2", "", "从一个想法开始"), el("p", "", "讨论项目、读一篇论文，或处理一份材料。需要执行时，再一起明确范围和交付内容。"));
  const starters = el("div", "starter-list");
  for (const [title, prompt] of [["继续上次工作", "先查看已有任务，告诉我上次做到哪里，以及接下来需要做什么。"], ["先讨论思路", "我想先讨论一个想法。请先帮我明确目标和需要决定的问题，暂不发布任务。"]]) starters.append(button("starter", title + " ↗", () => replaceComposer(prompt)));
  node.append(starters); return node;
}
function chatMessage(message, local = false) {
  if (message.id === editingMessageId && inlineEditor?.id === message.id) return inlineEditor.node;
  const node = el("article", "chat-item " + message.role + (message.error ? " error" : ""));
  node.dataset.messageId = message.id;
  const content = el("div", "chat-content"), top = el("div", "chat-message-top");
  top.append(el("span", "chat-author", message.role === "user" ? "你" : "Pi"));
  if (message.role === "user" && editingMessageId === message.id && messageEdits.has(message.id)) return messageEditor(message, node, content, top);
  const tools = el("div", "chat-tools");
  if (message.role === "user") {
    const origin = discussionLabel(message);
    if (origin) {
      const label = el("span","message-origin",origin); label.title = origin; top.append(label);
    }
    const picker = versionPicker(message, node); if (picker) tools.append(picker);
    if (local) top.append(el("span", "message-edit-label", "本地修改草稿"));
    const dirty = messageEdits.has(message.id);
    const edit = button("text-button chat-action" + (dirty ? " has-edit" : ""), dirty ? "继续编辑" : "编辑", () => correctMessage(message));
    edit.dataset.editMessage = message.id; tools.append(edit);
  } else tools.append(button("text-button chat-action", "复制", event => {
    const current = state.messages.find(item => item.id === message.id);
    void copyText(current?.text ?? message.text, event.currentTarget);
  }));
  top.append(tools);
  const corrected = message.role === "user" && correctionPresentation(message.text);
  if (corrected) {
    top.append(el("span", "message-edit-label", "更正后的消息"));
    const history = el("details", "message-original"); history.append(el("summary", "", "查看更正记录"), el("p", "user-text", message.text));
    content.append(top, el("p", "user-text", corrected.text), history);
  } else content.append(top, message.role === "user" ? el("p", "user-text", message.text) : markdown(message.text));
  node.append(content); return node;
}
const artifactLabels = {saved:"已留存本次版本", directory:"工作区目录", external:"外部链接", missing:"提交时缺失", restricted:"无法读取该位置", unreadable:"提交时无法读取", oversize:"超出留存额度"};
function artifactLink(task, path, index, report = task.report) {
  const remote = safeExternalUrl(path);
  const name = remote ? new URL(remote).hostname + new URL(remote).pathname : folder(path) || path;
  const warning = report.artifactWarnings?.[index];
  const link = el("a","artifact-name",warning ? name + "（需核对）" : name);
  const version = report.runId ?? report.at ?? "";
  link.href = remote || "/api/tasks/"+encodeURIComponent(task.id)+"/artifacts/"+index+"/open?v="+encodeURIComponent(version);
  link.target="_blank"; link.rel="noopener noreferrer";
  link.title=warning || "在新标签页打开 "+path;
  return link;
}
function appendReportLink(parent, task, report) {
  if (!report.fullText || !report.runId) return;
  const link = el("a", "artifact-name", "查看结果全文 ↗");
  link.href = "/api/tasks/" + encodeURIComponent(task.id) + "/reports/" + encodeURIComponent(report.runId) + "/open";
  link.target = "_blank"; link.rel = "noopener noreferrer";
  parent.append(link);
}
function reportCard(task) {
  const report = currentReport(task), node = el("article", "report-card"), top = el("div", "report-top");
  top.append(el("h3", "", task.title), statusPill(task));
  const preview = markdown(report.summary || ""); preview.classList.add("report-excerpt");
  node.append(el("p","report-origin",taskOrigin(task)),top, preview);
  appendReportLink(node, task, report);
  if (report.artifacts?.length) {
    const links=el("ul","report-links");
    report.artifacts.forEach((path,index)=>{ if(typeof path==="string" && path){ const li=el("li"); li.append(artifactLink(task,path,index)); links.append(li); } });
    node.append(links);
  }
  node.append(button("text-button", "查看结果与证据 ↗", () => openTask(task))); return node;
}
let loadingEarlier = false, expandedHistory = false;
function mergeWindow(next) {
  if (expandedHistory && next.branch && next.branch === state.branch) {
    const overlap = state.messages.findIndex(m => m.id === next.messages[0]?.id);
    if (overlap >= 0) {
      next.messages = [...state.messages.slice(0, overlap), ...next.messages];
      next.more = state.more;
      return;
    }
  }
  expandedHistory = false;
}

const reviewDiscussion = createSearchView({byId, el, button, post, getState:() => state, getProject:() => projectFilter, openTask, labels,
  async reveal(id, current) {
    if (!state.messages.some(m => m.id === id)) await loadEarlier(id, current);
    const target = timelineRows.get("msg:" + id)?.node;
    if (!target || !state.messages.some(m => m.id === id)) return;
    return () => {
      setView("chat");
      target.setAttribute("tabindex", "-1");
      target.focus({preventScroll:true});
      target.scrollIntoView?.({block:"center"});
      ui["new-messages"].hidden = false;
    };
  },
});
ui.earlier.onclick = () => loadEarlier();
async function loadEarlier(untilId, current = () => true) {
  if (loadingEarlier || !state.more || !state.messages.length) return;
  const branch = state.branch, before = state.messages[0].id;
  loadingEarlier = true;
  ui.earlier.disabled = true;
  ui.earlier.textContent = "正在读取…";
  try {
    const pages = [];
    let cursor = before, more;
    do {
      const response = await fetch("/api/chat/history?branch=" + encodeURIComponent(branch) + "&before=" + encodeURIComponent(cursor));
      const page = await response.json();
      if (!current() || state.branch !== branch || state.messages[0]?.id !== before) return;
      if (!response.ok || page.branch !== branch) throw new Error(page.error || "暂时无法读取更早的对话。");
      pages.push(page.messages);
      more = page.more;
      cursor = page.messages[0]?.id;
      if (!untilId || page.messages.some(m => m.id === untilId)) break;
    } while (more && cursor);
    const anchor = timelineRows.get("msg:" + before)?.node;
    const top = anchor?.getBoundingClientRect?.().top;
    const unread = ui["new-messages"].hidden;
    state.messages = pages.reverse().flat().concat(state.messages);
    state.more = more;
    expandedHistory = true;
    renderTimeline();
    if (Number.isFinite(top)) ui.conversation.scrollTop += anchor.getBoundingClientRect().top - top;
    ui["new-messages"].hidden = unread;
  } catch (error) {
    if (state.branch === branch) showNotice(error.message || "读取失败，请重试。");
  } finally {
    loadingEarlier = false;
    ui.earlier.disabled = false;
    ui.earlier.textContent = "查看更早的对话 ↑";
  }
}
function renderTimeline() {
  ui.earlier.hidden = !state.more || !state.messages.length;
  const results = state.tasks.filter(t => currentReport(t)?.summary);
  const reports = results.filter(t => !t.hidden || stopHeld(t)).sort((a,b) => b.report.at - a.report.at).slice(0,12);
  const reportKey = t => [t.id, t.title, taskOrigin(t), t.status, t.report.at, t.report.runId,
    t.report.summary, t.report.artifacts, t.report.artifactWarnings, t.report.fullText, t.report.reviewStatus, t.branchBlocked, stopHeld(t), t.stopping];
  const last = state.messages.at(-1);
  // A card can change labels or reappear after hiding without any new delivery.
  // Remember versions outside the visible twelve so backfilling a slot stays quiet.
  const versions = new Map(results.map(t => [t.id, t.report.runId ?? t.report.at]));
  const tail = last && JSON.stringify([last.id,last.text,last.error]);
  const firstPaint = !timelineActivity;
  const incoming = !firstPaint && ((last && tail !== timelineActivity.tail && state.branch === timelineActivity.branch) ||
    reports.some(t => versions.get(t.id) !== timelineActivity.versions.get(t.id)));
  timelineActivity = {versions, tail, branch:state.branch};
  const retrySource = last?.role === "assistant" && last.error && !editingMessageId &&
    !state.busy && !state.deliveryUnknown && state.connection === "online"
    ? state.messages.findLast(message => message.role === "user") : null;
  const key = JSON.stringify([state.messages, reports.map(reportKey), editingMessageId, [...messageEdits.keys()], retrySource?.id,
    [...discussionLabels]]);
  if (key === timelineKey && !versionAnchor) return;
  timelineKey = key;
  const distance = ui.conversation.scrollHeight - ui.conversation.scrollTop - ui.conversation.clientHeight;
  const selection = document.getSelection?.();
  const readingSelection = selection && !selection.isCollapsed && selection.containsNode(ui.timeline, true);
  const atBottom = !editingMessageId && !versionAnchor && !readingSelection && (firstPaint || distance < 24);
  const items = [];
  const addMessage = (message, local = false) => {
    const editing = message.id === editingMessageId;
    items.push({ id: "msg:" + message.id, message, at: message.at,
      signature: JSON.stringify([message, editing, messageEdits.has(message.id), local, discussionLabel(message)]),
      draw: () => chatMessage(message, local) });
  };
  const visible = new Set();
  for (const message of state.messages) { visible.add(message.id); addMessage(message); }
  // Reuse the version editor. A failed turn may already have called tools,
  // so opening this action must never submit the prompt or repeat work.
  if (retrySource) {
    const label = retrySource.discussion?.kind === "changed" ? "查看原消息" : messageEdits.has(retrySource.id) ? "检查已保存的修改" : "检查原消息并重发";
    items.push({ id: "retry:" + last.id, at: last.at, signature: JSON.stringify([retrySource, label]),
      draw: () => button("text-button review-failed", label, () => correctMessage(retrySource)) });
  }
  for (const record of messageEdits.values()) if (!visible.has(record.id)) {
    addMessage({ id: record.id, at: record.at || 0, role: "user", text: record.original }, true);
  }
  for (const task of reports) items.push({ id: "report:" + task.id, at: task.report.at,
    signature: JSON.stringify(reportKey(task)), draw: () => reportCard(task) });
  if (!items.length) items.push({ id: "welcome", at: 0, signature: "", draw: welcome });
  items.sort((a,b) => a.at - b.at);
  const next = new Map();
  for (const item of items) {
    let row = timelineRows.get(item.id);
    if (!row || row.signature !== item.signature) {
      // Keep selected prose in the live reply selectable until the reader releases it.
      if (row && item.message?.role === "assistant") {
        const body = row.node.querySelector(".prose");
        if (body.contains(document.activeElement) || (selection && !selection.isCollapsed && selection.containsNode(body, true))) {
          timelineKey = "";
        } else {
          const blocks = Array.from(markdown(item.message.text).children);
          for (let index = 0; index < blocks.length; index++) {
            const old = body.children[index], block = blocks[index];
            if (old?.isEqualNode?.(block)) continue;
            body.insertBefore(block, old || null);
            if (old) body.removeChild(old);
          }
          while (body.children.length > blocks.length) body.removeChild(body.children[body.children.length - 1]);
          row.node.classList.toggle("error", Boolean(item.message.error));
          row.signature = item.signature;
        }
      } else row = { signature: item.signature, node: item.draw() };
    }
    next.set(item.id, row);
  }
  for (const [id, row] of timelineRows) if (next.get(id)?.node !== row.node) ui.timeline.removeChild(row.node);
  let index = 0;
  for (const { node } of next.values()) {
    const current = ui.timeline.children[index++];
    if (node !== current) ui.timeline.insertBefore(node, current || null);
  }
  timelineRows = next;
  if (versionAnchor) {
    const target = next.get("msg:" + versionAnchor.messageId)?.node;
    if (target && visible.has(versionAnchor.messageId)) {
      if (view === "chat") {
        if (Number.isFinite(versionAnchor.top)) ui.conversation.scrollTop += target.getBoundingClientRect().top - versionAnchor.top;
        if (versionAnchor.restoreFocus && (document.activeElement === document.body || !ui.timeline.contains(document.activeElement))) {
          target.setAttribute("tabindex", "-1"); target.focus({preventScroll:true});
        }
      }
      ui["new-messages"].hidden = true; versionAnchor = null;
    } else if (!state.busy && state.connection === "online") versionAnchor = null;
  } else if (atBottom) { ui.conversation.scrollTop = ui.conversation.scrollHeight; ui["new-messages"].hidden = true; }
  else if (incoming) ui["new-messages"].hidden = false;
}
function section(title, ...content) { const node = el("section", "detail-section"); node.append(el("h3", "", title), ...content); return node; }
function disclosure(title, ...content) { const node = el("details", "detail-section disclosure"); node.append(el("summary", "", title), ...content); return node; }
function plainList(items, ordered = false) { const list = el(ordered ? "ol" : "ul", "plain-list"); for (const item of items || []) list.append(el("li", "", typeof item === "string" ? item : JSON.stringify(item))); return list; }
function formField(id, title, value, { rows = 3, maxLength, placeholder = "", single = false } = {}) {
  const wrapper = el("div", "field"), label = el("label", "", title), input = el(single ? "input" : "textarea");
  label.htmlFor = id; input.id = id; input.value = value ?? ""; input.placeholder = placeholder;
  // List fields validate each item. A total maxlength silently clips pasted text.
  if (maxLength !== undefined) input.maxLength = maxLength;
  if (single) input.type = "text"; else input.rows = rows;
  wrapper.append(label, input);
  if (id.startsWith("draft-")) {
    const error = el("p", "draft-field-error"); error.id = id + "-error"; error.hidden = true;
    input.setAttribute("aria-describedby", error.id); wrapper.append(error);
  }
  return { wrapper, input };
}
function recordFor(task) {
  const id = task?.id || "NEW";
  if (draftRecords.has(id)) return draftRecords.get(id);
  const saved = stored("pi-workbench:draft:" + id);
  const base = fieldsFromTask(task, state.directory || "");
  const record = { id, revision: task?.revision ?? 1, fields: base, dirty: false, savedAt: null };
  if (saved?.fields && typeof saved.fields === "object" && saved.dirty) {
    for (const key of Object.keys(base)) {
      if (key === "sourceIds" && Array.isArray(saved.fields[key])) record.fields[key] = base.sourceIds.filter(id => saved.fields[key].includes(id));
      else if (key === "selectedSkills" && Array.isArray(saved.fields[key])) record.fields[key] = saved.fields[key].filter(item => item && typeof item.id === "string");
      else if (typeof base[key] === "string" && typeof saved.fields[key] === "string") record.fields[key] = saved.fields[key];
    }
    record.revision = Number.isInteger(saved.revision) ? saved.revision : record.revision; record.dirty = true;
  }
  draftRecords.set(id, record); return record;
}
function persistDraft(record) { if (!saveLocal("pi-workbench:draft:" + record.id, { fields: record.fields, revision: record.revision, dirty: record.dirty })) showNotice("当前表单仍保留，浏览器暂时无法保存本地草稿。", "storage"); }
function draftBase(record) { return state.tasks.find(t => t.id === record.id && t.revision === record.revision); }
function draftIsStale(record) { const task = state.tasks.find(t => t.id === record.id); return Boolean(task && task.revision !== record.revision); }
function draftIssueTargets(message) {
  if (message.startsWith("只读任务")) return ["checks", "mode"];
  if (message.includes("技能")) return ["selectedSkills"];
  if (/待讨论|尚待讨论/.test(message)) return ["unresolved"];
  for (const [key, label] of [["title", "任务名称"], ["objective", "目标"], ["directory", "工作目录"], ["deliverables", "交付内容"], ["steps", "执行步骤"], ["acceptance", "验收条件"], ["checks", "检查命令"], ["constraints", "范围与停止条件"]]) {
    if (message.includes(label)) return [key];
  }
  return [];
}
function renderDraftRequirements(record, missing, stale) {
  const key = JSON.stringify([missing, stale]);
  if (draftUI.requirementsKey !== key) {
    draftUI.requirementsKey = key;
    const heading = el("p", "draft-readiness-heading", stale ? "这份草稿已有新版本。当前编辑已保留，请载入最新版本后再发布。" : missing.length ? "发布前还需要：点击下列事项即可修改。" : "范围已齐备，可以发布。保存草稿不会启动执行。");
    heading.setAttribute("role", "status");
    const nodes = [heading];
    if (!stale && missing.length) {
      const list = el("ul", "draft-issue-list");
      for (const message of missing) {
        const item = el("li"), targets = draftIssueTargets(message);
        if (targets.length) {
          const link = button("draft-issue-link", message, () => editDraftField(record, targets[0]));
          link.dataset.draftTarget = targets[0]; item.append(link);
          if (targets.length > 1) {
            const alternative = button("draft-issue-link alternative", "调整任务权限", () => editDraftField(record, targets[1]));
            alternative.dataset.draftTarget = targets[1]; item.append(alternative);
          }
        } else item.append(el("span", "", message));
        list.append(item);
      }
      nodes.push(list);
    }
    draftUI.requirements.replaceChildren(...nodes);
  }
  if (draftUI.fields) for (const key of Object.keys(record.fields)) {
    const input = draftUI.fields.querySelector("#draft-" + key), error = draftUI.fields.querySelector("#draft-" + key + "-error");
    if (!input || !error) continue;
    const messages = missing.filter(message => draftIssueTargets(message).includes(key));
    input.setAttribute("aria-invalid", String(messages.length > 0));
    error.textContent = messages.join("；"); error.hidden = !messages.length;
  }
}
function refreshDraftReadiness() {
  if (!draftUI) return;
  const record = draftUI.record, missing = missingDraftFields(record.fields, draftBase(record)), stale = draftIsStale(record);
  if (catalogLoaded && record.fields.selectedSkills.some(item => !catalog.some(current => current.id === item.id && current.available !== false))) missing.push("移除已失效技能并按需重新选择");
  renderDraftRequirements(record, missing, stale);
  draftUI.requirements.classList.toggle("ready", !missing.length && !stale);
  if (draftUI.fields) draftUI.fields.disabled = draftSaving;
  if (draftUI.save) draftUI.save.disabled = draftSaving || stale;
  draftUI.publish.disabled = draftSaving || stale || missing.length > 0;
  if (draftUI.save) draftUI.save.textContent = draftSaving ? "正在保存…" : "保存草稿";
  draftUI.publish.textContent = record.dirty || record.id === "NEW" ? "保存并发布" : "发布任务";
  draftUI.reload.hidden = !stale;
  draftUI.caption.textContent = (draftUI.brief ? "任务简报 · " : "") + (record.dirty ? "尚有未发布的修改 · 本机草稿已保留" : "草稿已保存 · 尚未发布");
}
function buildSkills(record) {
  const details = disclosure("使用现有技能"), note = el("p", "muted small", "先看常用技能，也可以按用途查找。只选本次需要的方法，最多 3 个；Pi 可在讨论中解释推荐原因。"), search = el("input", "skill-search"), list = el("div", "skill-list");
  details.id = "draft-selectedSkills"; details.setAttribute("tabindex", "-1");
  const error = el("p", "draft-field-error"); error.id = "draft-selectedSkills-error"; error.hidden = true;
  details.setAttribute("aria-describedby", error.id);
  let showAll = false;
  const browse = button("text-button", "浏览全部技能", () => { showAll = !showAll; render(); });
  search.type = "search"; search.placeholder = "按名称或用途查找"; search.setAttribute("aria-label", "查找已有技能");
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const selected = new Set(record.fields.selectedSkills.map(item => item.id));
    details.querySelector("summary").textContent = "使用现有技能" + (selected.size ? " · 已选 " + selected.size + " 项" : " · 未指定");
    if (!catalogLoaded) { list.replaceChildren(el("p", "muted small", catalogError || "正在读取现有技能…")); return; }
    const obsolete = record.fields.selectedSkills.filter(item => !catalog.some(current => current.id === item.id)).map(item => {
      const row = el("div", "skill-choice"), copy = el("span", "skill-description");
      copy.append(el("span", "skill-title", item.name || folder(item.path) || item.id), el("span", "skill-unavailable", "已失效：文件已更新、移除或不在当前清单中。请移除后重新选择。"), el("span", "skill-path", item.path || ""));
      const remove = button("text-button", "移除失效项", () => {
        record.fields.selectedSkills = record.fields.selectedSkills.filter(value => value.id !== item.id);
        record.dirty = true; persistDraft(record); refreshDraftReadiness(); render();
      });
      row.append(copy, remove); return row;
    });
    const groups = new Map();
    for (const item of catalog) {
      const key = item.name || item.id;
      if (!groups.has(key)) groups.set(key, []); groups.get(key).push(item);
    }
    const hasFrequent = catalog.some(item => item.frequent);
    const rows = [...groups.values()].filter(items => query
      ? items.some(item => [item.title, item.name, item.purpose, item.description].some(value => String(value || "").toLowerCase().includes(query)))
      : showAll || !hasFrequent || items.some(item => item.frequent || selected.has(item.id))).map(items => {
      let item = items.find(value => selected.has(value.id)) || items.find(value => value.available !== false) || items[0];
      const row = el("div", "skill-choice"), input = el("input"), copy = el("div", "skill-description"), label = el("label", "skill-title", item.title || item.name || folder(item.path));
      input.id = "skill-choice-" + item.id; label.htmlFor = input.id;
      input.type = "checkbox"; input.checked = selected.has(item.id); input.disabled = !input.checked && (item.available === false || selected.size >= 3);
      const purpose = el("span", "muted small"), unavailable = el("span", "skill-unavailable");
      copy.append(label, purpose, unavailable);
      const source = disclosure(items.length > 1 ? "说明与来源 · " + items.length + " 个版本" : "说明与来源"), location = el("span", "skill-path", item.path || "");
      const description = el("p", "muted small"); source.append(description, location);
      const showSource = () => {
        label.textContent = item.title || item.name || folder(item.path);
        purpose.textContent = item.purpose || item.description?.slice(0, 220) || item.reason || "用途说明待核对";
        description.textContent = item.description || "用途说明待核对"; location.textContent = item.path || "";
        unavailable.hidden = item.available !== false; unavailable.textContent = item.reason || "当前不可用";
        input.disabled = !input.checked && (item.available === false || selected.size >= 3);
      };
      showSource();
      if (items.length > 1) {
        const variants = el("select"); variants.setAttribute("aria-label", "选择 " + item.name + " 的来源版本");
        for (const variant of items) { const option = el("option", "", variant.source + " · " + folder(variant.path.replace(/[\\/]SKILL\.md$/, ""))); option.value = variant.id; option.disabled = variant.available === false; variants.append(option); }
        variants.value = item.id;
        variants.addEventListener("change", () => {
          const previous = item; item = items.find(value => value.id === variants.value);
          showSource();
          if (selected.has(previous.id)) {
            record.fields.selectedSkills = record.fields.selectedSkills.map(value => value.id === previous.id ? { id: item.id, name: item.name, path: item.path, hash: item.hash } : value);
            selected.delete(previous.id); selected.add(item.id);
            record.dirty = true; persistDraft(record); refreshDraftReadiness();
          }
        }); source.append(variants);
      }
      copy.append(source);
      input.addEventListener("change", () => {
        record.fields.selectedSkills = record.fields.selectedSkills.filter(value => value.id !== item.id);
        if (input.checked) record.fields.selectedSkills.push({ id: item.id, path: item.path, hash: item.hash, name: item.name || item.title || "" });
        record.dirty = true; persistDraft(record); refreshDraftReadiness(); render();
      });
      row.append(input, copy); return row;
    });
    const notices = catalogError ? [el("p", "skill-unavailable", catalogError + " 当前显示上次清单，可再次刷新。")] : [];
    browse.textContent = showAll ? "只看常用技能" : "浏览全部技能（" + groups.size + "）";
    list.replaceChildren(...notices, ...obsolete, ...(rows.length ? rows : [el("p", "muted small", query ? "没有匹配的已有技能。" : "当前没有可选择的技能，普通任务仍可按明确步骤执行。") ]));
  };
  const reload = button("text-button", "刷新技能清单", async () => {
    reload.disabled = true; reload.textContent = "正在刷新…";
    await loadSkills(); reload.disabled = false; reload.textContent = "刷新技能清单"; render(); refreshDraftReadiness();
  });
  search.addEventListener("input", render); details.append(note, error, search, browse, reload, list); render(); return { node: details, render };
}
function appendSources(parent, task, { selected, change } = {}) {
  const group = el("div", "paper-sources");
  for (const source of task?.sources ?? []) {
    if (selected && !change && !selected.includes(source.id)) continue;
    const row = el("div", "source-row"), link = el("a", "artifact-link", source.name + " · 第 " + source.page + " 页");
    link.href = "/api/tasks/" + encodeURIComponent(task.id) + "/sources/" + encodeURIComponent(source.id) + "/excerpt";
    link.target = "_blank"; link.rel = "noopener noreferrer";
    if (change) {
      const box = el("input"); box.type = "checkbox"; box.checked = selected.includes(source.id);
      box.setAttribute("aria-label", "附上" + link.textContent);
      box.addEventListener("change", () => change(source.id, box.checked)); row.append(box);
    }
    row.append(link);
    if (task.report?.sourceReads) row.append(el("span", "muted small",
      task.report.sourceReads.includes(source.id) ? "本轮已读取" : "本轮暂无读取记录"));
    group.append(row);
  }
  if (group.children.length) parent.append(section("论文依据", group));
}

function bindingLabel(workspace, mode) {
  if (!workspace) return "尚未登记";
  const details = [workspace.cwd, mode === "write" ? "可写" : "只读", workspace.branch, workspace.commit?.slice(0, 12)];
  if (mode === "write") details.push(workspace.dirty == null ? "改动状态待核对" : workspace.dirty ? "有未提交改动" : "工作区干净");
  return details.filter(Boolean).join(" · ");
}
function bindingSummary(record) {
  const task = state.tasks.find(item => item.id === record.id);
  return el("p", "brief-path", "登记位置 · " + bindingLabel(task?.workspace, task?.mode));
}

function buildDraft(record) {
  const root = el("div", "task-content draft-content"), top = el("div", "task-heading");
  top.append(statusPill({ status: "draft" }), el("h2", "", record.id === "NEW" ? "写一份任务草稿" : "确认本次任务"));
  const caption = el("p", "muted small"); root.append(top, caption, bindingSummary(record));
  const form = el("form", "draft-form"), fields = el("fieldset", "draft-fields"); form.dataset.editorId = record.id;
  const bind = (key, title, options) => {
    const field = formField("draft-" + key, title, record.fields[key], options);
    field.input.addEventListener("input", () => { record.fields[key] = field.input.value; record.dirty = true; persistDraft(record); refreshDraftReadiness(); }); return field.wrapper;
  };
  fields.append(bind("title", "任务名称", { single: true, maxLength: 120, placeholder: "用一句话说明要做什么" }), bind("objective", "目标", { rows: 3, maxLength: 8000, placeholder: "希望得到什么结果，当前已决定哪些做法？" }));
  const pair = el("div", "form-grid");
  pair.append(bind("deliverables", "交付内容", { rows: 3, placeholder: "每行一项。指定文件可写「文件：成果/报告.docx」" }), bind("acceptance", "验收条件", { rows: 3, placeholder: "每行一项，写出怎样确认结果正确" }));
  fields.append(pair, bind("steps", "执行步骤", { rows: 4, placeholder: "每行一步，按实际执行顺序填写" }));
  appendSources(fields, state.tasks.find(task => task.id === record.id), {
    selected: record.fields.sourceIds, change(id, checked) {
      const ids = new Set(record.fields.sourceIds);
      if (checked) ids.add(id); else ids.delete(id);
      record.fields.sourceIds = [...ids]; record.dirty = true; persistDraft(record); refreshDraftReadiness();
    },
  });
  const boundaries = disclosure("工作范围与检查方式");
  boundaries.append(bind("directory", "工作目录", { single: true, maxLength: 2000, placeholder: "绝对路径" }));
  const modeField = el("div", "field"), modeLabel = el("label", "", "本次权限"), mode = el("select");
  mode.id = "draft-mode"; modeLabel.htmlFor = mode.id;
  for (const [value, title] of [["read", "只读查阅材料"], ["write", "允许修改文件或运行命令"]]) { const option = el("option", "", title); option.value = value; mode.append(option); }
  mode.value = record.fields.mode; mode.addEventListener("change", () => { record.fields.mode = mode.value; record.dirty = true; persistDraft(record); refreshDraftReadiness(); });
  const modeError = el("p", "draft-field-error"); modeError.id = "draft-mode-error"; modeError.hidden = true;
  mode.setAttribute("aria-describedby", modeError.id); modeField.append(modeLabel, mode, modeError);
  boundaries.append(modeField, bind("constraints", "范围与停止条件", { rows: 3, placeholder: "例如：只改指定段落；输入缺失时停止并报告" }), bind("checks", "固定检查命令", { rows: 2, placeholder: "仅在已明确允许执行命令时填写；每行一条，不让执行器自行猜测" }));
  const questions = disclosure("尚待讨论的问题"); questions.append(bind("unresolved", "发布前要解决的事项", { rows: 3, placeholder: "每行一个问题；未解决时保持草稿" }));
  questions.open = Boolean(record.fields.unresolved.trim());
  const skills = buildSkills(record); fields.append(boundaries, questions, skills.node);
  const requirements = el("div", "draft-readiness"); requirements.setAttribute("aria-label", "发布前检查");
  const actions = el("div", "form-actions"), publish = button("detail-button primary", "保存并发布", () => void saveDraft(record, true)), save = button("detail-button", "保存草稿", () => void saveDraft(record, false));
  const reload = button("text-button", "载入最新草稿", () => {
    if (record.dirty && !confirm("载入最新版本会放弃当前表单中的未保存修改。是否继续？")) return;
    draftRecords.delete(record.id); removeLocal("pi-workbench:draft:" + record.id); draftUI = null; detailKey = ""; renderTask();
  });
  actions.append(publish, save, button("text-button", "预览任务简报", () => { editingDraftId = null; draftUI = null; detailKey = ""; renderTask(); ui["task-panel"].scrollTop = 0; }), button("text-button", "回到对话讨论", () => discussDraft(record)), reload);
  form.append(fields, requirements, actions); form.addEventListener("submit", event => { event.preventDefault(); void saveDraft(record, false); }); root.append(form);
  draftUI = { record, fields, caption, requirements, publish, save, reload, refreshSkills: skills.render }; refreshDraftReadiness(); return root;
}
async function discussDraft(record) {
  const task = state.tasks.find(item => item.id === record.id);
  if (task && task.id !== state.focus) {
    if (waitForComposerSend() || !await control(task, "focus")) return;
    if (view !== "task" || focusedTask()?.id !== task.id) return;
  }
  if (task && !record.dirty && ui.prompt.value.trim()) {
    setView("chat"); ui.prompt.focus(); return;
  }
  const payload = draftPayload(record.fields, draftBase(record));
  const parts = ["继续讨论任务草稿 " + record.id + "：" + payload.title + "，暂不发布。以下包含本机尚未保存的修改。",
    "目标：\n" + payload.objective, "工作目录：" + payload.directory + "\n权限：" + (payload.mode === "write" ? "可修改文件或运行命令" : "只读")];
  for (const [key, title] of [["deliverables", "交付内容"], ["steps", "执行步骤"], ["acceptance", "验收条件"], ["constraints", "范围与停止条件"], ["checks", "固定检查命令"], ["unresolved", "未决问题"]]) parts.push(title + "：\n" + (payload[key].map((text, i) => (i + 1) + ". " + text).join("\n") || "未指定"));
  parts.push("已选技能：" + (payload.selectedSkills.map(skill => skill.name + "（" + skill.id + "）").join("、") || "未指定"),
    "先解决未决问题；讨论完成后更新同一份草稿，并说明所需技能及用途。");
  const message = parts.join("\n\n");
  if (message.length > 24000) { showNotice("本次要求超过单条消息长度。请先保存草稿，再在对话中引用任务编号继续讨论。"); return; }
  replaceComposer(message);
}
function editDraftField(record, key) {
  editingDraftId = record.id;
  if (draftUI?.record !== record || draftUI.brief) { draftUI = null; detailKey = ""; renderTask(); }
  const input = key ? ui["detail-body"].querySelector("#draft-" + key) : null;
  if (!input) { ui["task-panel"].scrollTop = 0; return; }
  if (input.tagName.toLowerCase() === "details") input.open = true;
  let ancestor = input.parentElement;
  while (ancestor && ancestor !== ui["detail-body"]) { if (ancestor.tagName.toLowerCase() === "details") ancestor.open = true; ancestor = ancestor.parentElement; }
  input.focus({preventScroll:true}); input.scrollIntoView?.({block:"center",behavior:"auto"});
}
function editableBriefSection(record, key, title, ...content) {
  const node = section(title, ...content), edit = button("section-edit", "修改", () => editDraftField(record,key));
  edit.setAttribute("aria-label", "修改" + title); node.classList.add("editable-section"); node.append(edit); return node;
}
function draftBrief(record) {
  const root = el("div", "task-content task-brief"), spec = draftPayload(record.fields, draftBase(record)), top = el("div", "task-heading");
  top.append(statusPill({ status: "draft" }), el("h2", "", spec.title || "待讨论的工作")); root.append(top);
  const intro = el("p", "brief-caption", "任务简报 · " + (record.dirty ? "含本机未保存的修改" : "讨论确认后由你发布")); root.append(intro, bindingSummary(record));
  const requirements = el("div", "draft-readiness brief-readiness"); requirements.setAttribute("aria-label", "发布前检查"); root.append(requirements);
  root.append(editableBriefSection(record,"objective","要完成什么", markdown(spec.objective || "目标尚待讨论")));
  appendSources(root, state.tasks.find(task => task.id === record.id), { selected: record.fields.sourceIds });
  if (spec.unresolved.length) { const questions = editableBriefSection(record,"unresolved","发布前需要讨论", plainList(spec.unresolved)); questions.classList.add("report-limitations"); root.append(questions); }
  const outcomes = el("div", "brief-grid");
  for (const [key, title] of [["deliverables", "你会收到"], ["acceptance", "怎样判断完成"]]) if (spec[key].length) outcomes.append(editableBriefSection(record,key,title,plainList(spec[key])));
  root.append(outcomes);
  if (spec.steps.length) root.append(editableBriefSection(record,"steps","如何完成", plainList(spec.steps, true)));
  if (spec.constraints.length) root.append(editableBriefSection(record,"constraints","范围与停止条件", plainList(spec.constraints)));
  const methods = spec.selectedSkills.map(skill => { const item = catalog.find(candidate => candidate.id === skill.id); return (item?.title || skill.name) + (item?.purpose ? "：" + item.purpose : ""); });
  root.append(section("本次技能", methods.length ? plainList(methods) : el("p", "muted", "尚未选择；可先让 Pi 说明本任务是否需要技能，再由你调整。")));
  const range = disclosure("工作目录与检查方式", el("p", "brief-path", spec.directory), el("p", "muted small", spec.mode === "write" ? "允许修改文件或运行命令" : "只读查阅材料"));
  if (spec.checks.length) range.append(plainList(spec.checks)); root.append(range);
  const actions = el("div", "form-actions"), publish = button("detail-button primary", "发布任务", () => void saveDraft(record, true));
  const edit = button("detail-button", "编辑要求", () => editDraftField(record));
  const reload = button("text-button", "载入最新草稿", () => {
    if (record.dirty && !confirm("载入最新版本会放弃本机修改，是否继续？")) return;
    draftRecords.delete(record.id); removeLocal("pi-workbench:draft:" + record.id); draftUI = null; detailKey = ""; renderTask();
  });
  actions.append(publish, edit, button("text-button", "回到对话讨论", () => discussDraft(record)), reload);
  appendDiscussionHistory(actions, state.tasks.find(t=>t.id===record.id));
  root.append(actions);
  draftUI = { record, caption: intro, requirements, publish, reload, brief: true };
  refreshDraftReadiness(); return root;
}
async function saveDraft(record, publish) {
  if (draftSaving) return;
  if (draftIsStale(record)) { refreshDraftReadiness(); return; }
  if (publish && missingDraftFields(record.fields, draftBase(record)).length) { refreshDraftReadiness(); return; }
  draftSaving = true; refreshDraftReadiness(); let saved = false;
  try {
    let task = state.tasks.find(item => item.id === record.id);
    const newBinding = !task || record.fields.directory !== task.workspace.cwd || record.fields.mode !== task.mode;
    if (record.id === "NEW" || record.dirty || !publish) {
      const payload = draftPayload(record.fields, draftBase(record));
      const response = record.id === "NEW" ? await post("/api/drafts/create", { ...payload, expectedFocus: state.focus ?? null }) : await post("/api/drafts/update", { id: record.id, expectedRevision: record.revision, patch: payload });
      task = replaceTask(response.task || response); saved = true;
      removeLocal("pi-workbench:draft:" + record.id); draftRecords.delete(record.id);
      record.id = task.id; record.revision = task.revision; record.fields = fieldsFromTask(task, state.directory); record.dirty = false;
      draftRecords.set(task.id, record); persistDraft(record); newDraft = false; viewTaskId = task.id;
      // The saved revision owns the binding shown on every exit, including cancellation.
      editingDraftId = null; draftUI = null; detailKey = ""; setView("task", task.id);
    }
    if (!task) throw new Error("未找到当前草稿，请保留输入并刷新任务列表。");
    if (publish && newBinding && saved && task.mode === "write" && !window.confirm("确认在以下位置发布可写任务？\n" + bindingLabel(task.workspace, task.mode))) {
      showNotice("草稿已按新位置保存，尚未发布。请在简报中核对登记位置。");
      return;
    }
    if (publish) {
      const response = await post("/api/drafts/publish", { id: task.id, expectedRevision: task.revision });
      task = replaceTask(response.task || response); removeLocal("pi-workbench:draft:" + task.id); draftRecords.delete(task.id);
      showNotice(state.dispatch?.paused ? "任务已排队。全局派发已暂停，请在案头核对后恢复。" : "任务已发布，执行器将按本次规格处理。");
    } else showNotice("草稿已保存，尚未启动执行。");
    editingDraftId = null; draftUI = null; detailKey = ""; setView("task", task.id); ui["task-panel"].scrollTop = 0;
  } catch (error) {
    if (error.code === "BINDING_CHANGED" && error.binding) {
      const task = state.tasks.find(item => item.id === record.id);
      if (task && window.confirm("登记位置与当前工作区不同。\n原登记：" + bindingLabel(task.workspace, task.mode) + "\n当前：" + bindingLabel(error.binding, task.mode) + "\n将当前工作位置登记到草稿？确认后仍需重新发布。")) {
        try {
          replaceTask(await post("/api/drafts/rebind", { id: task.id, expectedRevision: record.revision, binding: error.binding }));
          draftRecords.delete(task.id); removeLocal("pi-workbench:draft:" + task.id); draftUI = null; detailKey = ""; renderTask();
          showNotice("已更新登记位置，请核对后发布。");
        } catch (rebindError) { showNotice(rebindError.message); }
      }
    } else showNotice((saved && publish ? "草稿已保存，但发布未完成：" : "") + error.message); }
  finally { draftSaving = false; refreshDraftReadiness(); render(); }
}
const reviewReasons = [
  ["content", "内容或结论需要修正"], ["incomplete", "交付内容不完整"],
  ["evidence", "缺少验证或证据"], ["format", "格式或排版需要调整"], ["requirements", "没有按任务要求完成"],
];
function actionStorageKey(taskId, kind) { return "pi-workbench:action:" + taskId + ":" + kind; }
function reviewBasis(task) {
  return task.reviewToken || JSON.stringify([task.revision, task.run?.id, currentReport(task), task.notes || []]);
}
function actionRecord(task, kind) {
  const key = actionStorageKey(task.id, kind);
  if (actionRecords.has(key)) return actionRecords.get(key);
  const saved = stored(key), record = { taskId: task.id, kind, value: kind === "priority" ? String(task.priority ?? 0) : "", decision: "", reasons: [], basis: reviewBasis(task), reviewToken: task.reviewToken, pending: false, error: "", uncertain: false, submission: null };
  if (saved && saved.taskId === task.id && saved.kind === kind) {
    if (typeof saved.value === "string") record.value = saved.value.slice(0, kind === "accept" ? 1800 : 4000);
    if (["approve", "changes", "later"].includes(saved.decision)) record.decision = saved.decision;
    if (Array.isArray(saved.reasons)) record.reasons = saved.reasons.filter(id => reviewReasons.some(reason => reason[0] === id));
    if (typeof saved.basis === "string") record.basis = saved.basis;
    if (typeof saved.reviewToken === "string") record.reviewToken = saved.reviewToken;
    if (saved.submission && typeof saved.submission.id === "string" && typeof saved.submission.signature === "string" && ["accept", "note", "priority"].includes(saved.submission.action)) record.submission = saved.submission;
    record.uncertain = Boolean(saved.uncertain && record.submission);
  }
  actionRecords.set(key, record); return record;
}
function persistAction(record) {
  if (!saveLocal(actionStorageKey(record.taskId, record.kind), { taskId: record.taskId, kind: record.kind, value: record.value, decision: record.decision, reasons: record.reasons, basis: record.basis, reviewToken: record.reviewToken, submission: record.submission, uncertain: Boolean(record.uncertain || record.awaitingConfirmation) })) record.storageError = "浏览器暂时无法保存草稿，请保持此页面打开。";
  else record.storageError = "";
}
function currentAction(task) {
  if (!openTaskActions.has(task.id)) {
    const saved = stored("pi-workbench:action-open:" + task.id);
    openTaskActions.set(task.id, ["accept", "note", "priority"].includes(saved) ? saved : null);
  }
  const kind = openTaskActions.get(task.id); return kind ? actionRecord(task, kind) : null;
}
function openAction(task, kind) {
  if (pendingTaskActions.has(task.id)) return;
  actionForm = actionRecord(task, kind); openTaskActions.set(task.id, kind);
  saveLocal("pi-workbench:action-open:" + task.id, kind);
  detailKey = ""; renderTask();
  const form = ui["detail-body"].querySelector(".detail-form");
  (actionForm.uncertain ? form?.querySelector(".primary") : byId(kind === "accept" ? "review-approve" : "action-value"))?.focus({ preventScroll: true });
  form?.scrollIntoView?.({ block: "nearest" });
}
function closeAction(record, clear = false) {
  if (openTaskActions.get(record.taskId) === record.kind) {
    openTaskActions.set(record.taskId, null); removeLocal("pi-workbench:action-open:" + record.taskId);
  }
  if (clear) { actionRecords.delete(actionStorageKey(record.taskId, record.kind)); removeLocal(actionStorageKey(record.taskId, record.kind)); }
  if (actionForm === record) actionForm = null;
  detailKey = "";
}
function actionBlock(task, record) {
  if (!task) return "这项任务已不存在，当前草稿已保留。";
  if (record.pending || pendingTaskActions.has(task.id)) return "正在提交，请等待结果。";
  if (state.connection !== "online") return "工作台连接已断开，恢复连接后可以提交。";
  if (record.kind === "accept") {
    if (task.run?.stopUnconfirmed) return "上次工具进程尚未确认停止，暂时不能提交审核。";
    if (task.status !== "ready") return "任务状态已变化，请先查看最新结果。当前审核草稿已保留。";
    if (record.basis !== reviewBasis(task)) return "结果或补充要求已有更新。请载入新结果后重新选择审核结论。";
    if (record.decision === "approve" && task.pendingNoteCount > 0) return "还有 " + task.pendingNoteCount + " 条补充要求未进入本次执行。请先继续执行任务，核对新结果后再结项。";
  }
  if (record.kind === "note" && !canNote.has(task.status)) return "当前任务不能再追加补充，可回到对话讨论后续工作。";
  if (record.kind === "priority" && task.status !== "queued" && !canResume.has(task.status)) return "当前任务状态不能调整优先级。";
  return "";
}
function refreshResultControls(task) {
  const busy = pendingTaskActions.has(task.id), offline = state.connection !== "online";
  for (const node of ui["detail-body"].querySelectorAll("button")) {
    const kind = node.dataset.taskAction;
    if (kind === "resume") node.disabled = busy || offline || Boolean(task.run?.stopUnconfirmed) || !canResume.has(task.status);
    if (kind === "pause") node.disabled = busy || offline || Boolean(task.stopping) || !["running", "queued"].includes(task.status);
    if (kind === "accept") node.disabled = busy || task.status !== "ready" || Boolean(task.run?.stopUnconfirmed);
    if (kind === "note") node.disabled = busy || !canNote.has(task.status);
    if (kind === "priority") node.disabled = busy || (task.status !== "queued" && !canResume.has(task.status));
  }
}
function actionEditor(task) {
  const record = actionForm, kind = record.kind, form = el("form", "detail-form" + (kind === "accept" ? " review-form" : ""));
  form.dataset.actionKey = actionStorageKey(task.id, kind);
  const fields = el("fieldset", "action-fields"), title = el("legend", "action-title", { note: "补充或更正要求", accept: "审核这次结果", priority: "调整优先级" }[kind]);
  fields.append(title);
  let reasonGroup = null, choiceInputs = [], reasonInputs = [];
  if (kind === "accept") {
    fields.append(el("p", "review-intro", "先查看交付物与未完成事项，再选择结论。备注选填，执行器自报通过不会替你结项。"));
    const choices = el("fieldset", "review-choices"); choices.append(el("legend", "review-legend", "你的审核结论"));
    for (const [id, label, help] of [["approve", "通过并结项", "确认本次结果可以接受，结束这项任务。"], ["changes", "需要修改", "保存修改意见，由你决定何时继续执行。"], ["later", "稍后再看", "暂不提交结论，保留当前选择与备注。"]]) {
      const option = el("label", "review-option"), radio = el("input"), text = el("span", "review-option-copy");
      radio.type = "radio"; radio.name = "review-decision"; radio.id = "review-" + id; radio.value = id; radio.checked = record.decision === id;
      text.append(el("strong", "", label), el("span", "", help)); option.append(radio, text); choices.append(option); choiceInputs.push(radio);
      radio.addEventListener("change", () => { if (!radio.checked) return; record.decision = id; record.error = ""; persistAction(record); refresh(); });
    }
    fields.append(choices);
    reasonGroup = el("fieldset", "review-reasons"); reasonGroup.append(el("legend", "review-legend", "哪里需要修改？"), el("p", "muted small", "选一项或多项，也可以只在备注中补充具体要求。"));
    for (const [id, label] of reviewReasons) {
      const option = el("label", "review-reason"), input = el("input"); input.type = "checkbox"; input.id = "review-reason-" + id; input.checked = record.reasons.includes(id);
      option.append(input, el("span", "", label)); reasonGroup.append(option); reasonInputs.push(input);
      input.addEventListener("change", () => { record.reasons = record.reasons.filter(value => value !== id); if (input.checked) record.reasons.push(id); record.error = ""; persistAction(record); refresh(); });
    }
    fields.append(reasonGroup);
  }
  if (kind === "note") fields.append(el("p", "review-intro", "补充会保留原要求和执行历史。保存后不会自动恢复暂停或待审核的任务。"));
  const field = formField("action-value", kind === "accept" ? "备注（选填）" : kind === "priority" ? "优先级（-10 至 10）" : "补充内容", record.value, { rows: kind === "accept" ? 3 : 4, maxLength: kind === "accept" ? 1800 : 4000, single: kind === "priority", placeholder: kind === "accept" ? "例如：需要调整的段落、仍需补充的内容。" : "" });
  field.input.required = kind !== "accept";
  if (kind === "priority") { field.input.type = "number"; field.input.min = "-10"; field.input.max = "10"; field.input.step = "1"; }
  field.input.addEventListener("input", () => { record.value = field.input.value; record.error = ""; persistAction(record); refresh(); }); fields.append(field.wrapper);
  const status = el("p", "action-status"), error = el("p", "action-error"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); error.setAttribute("role", "alert");
  const latest = button("detail-button", "载入新结果", () => {
    const current = state.tasks.find(item => item.id === task.id); if (!current || record.pending) return;
    record.basis = reviewBasis(current); record.reviewToken = current.reviewToken; record.decision = ""; record.reasons = []; record.error = ""; record.submission = null; record.uncertain = false; persistAction(record);
    ui["detail-body"].querySelector(".detail-form")?.setAttribute("data-rebuild", "true"); detailKey = ""; renderTask();
    byId("review-approve")?.focus({preventScroll:true});
  });
  const actions = el("div", "form-actions"), submit = el("button", "detail-button primary", "提交审核结论"); submit.type = "submit";
  const close = button("detail-button", "收起并保留", () => { if (record.pending) return; persistAction(record); closeAction(record); renderTask(); ui["detail-body"].querySelector(".detail-actions button")?.focus({preventScroll:true}); });
  actions.append(submit, close, latest); form.append(fields, status, error, actions);
  function refresh() {
    const current = state.tasks.find(item => item.id === task.id), block = actionBlock(current, record);
    fields.disabled = Boolean(record.pending || record.uncertain); close.disabled = Boolean(record.pending);
    if (reasonGroup) reasonGroup.hidden = record.decision !== "changes";
    for (const input of choiceInputs) input.checked = input.value === record.decision;
    for (let index = 0; index < reasonInputs.length; index++) reasonInputs[index].checked = record.reasons.includes(reviewReasons[index][0]);
    const exception = kind === "accept" && record.decision === "approve" && current && needsReviewReason(current);
    const incomplete = kind === "accept" ? !record.decision || (exception && !record.value.trim()) || (record.decision === "changes" && !record.reasons.length && !record.value.trim()) : kind === "priority" ? !record.value.trim() || !Number.isInteger(Number(record.value)) || Number(record.value) < -10 || Number(record.value) > 10 : !record.value.trim();
    const later = kind === "accept" && record.decision === "later";
    submit.disabled = record.uncertain ? Boolean(record.pending || state.connection !== "online") : Boolean(record.pending || (!later && block) || incomplete);
    submit.textContent = record.pending ? "正在提交…" : record.uncertain ? "核对提交结果" : kind === "accept" ? ({ approve: "确认通过并结项", changes: "保存修改要求", later: "稍后审核" }[record.decision] || "提交审核结论") : kind === "priority" ? "保存优先级" : "保存补充";
    let nextStatus = (record.uncertain ? "提交结果尚未确认，选择与备注暂时锁定。请先核对本次操作结果。" + (record.storageError ? "" : " 关闭页面也会保留本次操作编号。") : block) || record.storageError || (kind === "accept" ? !record.decision ? "请选择审核结论。" : record.decision === "changes" ? (incomplete ? "请选择需要修改的地方，或填写具体备注。" : "保存后不会自动继续执行。你可以在确认要求后点击“继续执行任务”。") : record.decision === "later" ? "只收起审核区域，不改变任务状态。" : "点击确认后，任务将结项。" : "输入会保留在此浏览器，切换任务或刷新后可以继续。");
    if (exception && !block && !record.uncertain) nextStatus = "验收依据不完整。如决定结项，请在备注中填写理由。";
    if (record.storageError && !nextStatus.includes(record.storageError)) nextStatus += " " + record.storageError;
    updateText(status, nextStatus);
    updateText(error, record.error); error.hidden = !record.error;
    latest.hidden = kind !== "accept" || !current || current.status !== "ready" || record.basis === reviewBasis(current); latest.disabled = Boolean(record.pending || record.uncertain);
  }
  form.refreshFromTask = refresh;
  form.addEventListener("submit", async event => {
    event.preventDefault(); if (record.pending) return;
    const current = state.tasks.find(item => item.id === task.id); refresh();
    if (submit.disabled) return;
    if (record.uncertain && record.submission) { await control(current || task, record.submission.action, record.submission.value, record); return; }
    if (kind === "accept" && record.decision === "later") { record.decision = ""; persistAction(record); closeAction(record); rememberFeedback(task, "已收起审核，任务状态保持不变。备注已保留，可稍后继续。"); renderTask(); ui["detail-body"].querySelector(".detail-actions button")?.focus({preventScroll:true}); return; }
    if (actionBlock(current, record)) return;
    const selectedReasons = reviewReasons.filter(([id]) => record.reasons.includes(id)).map(([, label]) => label);
    const value = kind === "priority" ? Number(record.value) : kind === "accept" ? (record.decision === "approve" ? "人工审核：通过并结项。" : "人工审核：需要修改。\n" + selectedReasons.map(label => "- " + label).join("\n")) + (record.value.trim() ? "\n备注：" + record.value.trim() : "") : record.value.trim();
    const action = kind === "accept" && record.decision === "changes" ? "note" : kind;
    await control(current, action, value, record);
  });
  refresh(); return form;
}
function handoffPanel(task) {
  const blocked = task.branchBlocked, content = el("div","handoff-content");
  const panel = section(blocked ? "选择续做位置" : "交付核对",content);
  const inspect = button("detail-button",blocked ? "查看分支和上次成果" : "核对文件与项目位置",load);
  content.append(inspect);
  async function load() {
    inspect.disabled = true;
    try {
      const data = await post(blocked ? "/api/tasks/recovery-options" : "/api/tasks/inspect-delivery",{id:task.id});
      const box = el("div","");
      if (blocked) {
        box.append(el("p","","登记分支："+data.registered+"。当前分支："+data.current+"。"));
        const last = (task.reportHistory || []).findLast(r=>r.summary && r.outcome !== "blocked");
        if (last) box.append(disclosure("上次执行成果",markdown(last.summary),...((last.artifacts||[]).map((path,i)=>
          last.artifactStates?.[i] === "saved" ? artifactLink(task,path,i,last) : el("p","brief-path",path)))));
        box.append(el("p","muted small","将在所选提交的独立工作树继续执行。原目录的未提交改动保留在原处。"));
        for (const choice of data.options) {
          const label = choice.label+" · "+choice.revision.slice(0,9);
          box.append(button("detail-button",label,async event=>{
            if (!confirm("从"+label+"创建独立工作树并继续执行这项任务？")) return;
            const trigger=event.currentTarget; trigger.disabled=true;
            try { await post("/api/tasks/recover",{id:task.id,token:choice.token}); await refresh(); }
            catch(error) { showNotice(error.message); await load(); }
            finally { trigger.disabled=false; }
          }));
        }
      } else {
        for (const file of data) {
          const item=el("div","detail-section");
          item.append(el("strong","",file.name),el("p","",file.status + (file.lines == null ? "" : " · "+file.lines+" 行")));
          if (file.target) item.append(el("p","brief-path",file.target));
          if (file.detail || file.difference) item.append(el("p","muted small",file.detail || file.difference));
          if (file.token) item.append(button("detail-button","交付此文件",async event=>{
            if (!confirm("将此文件交付到分支 "+file.branch+" 的以下位置？\n"+file.target)) return;
            const trigger=event.currentTarget; trigger.disabled=true;
            try { await post("/api/tasks/deliver",{id:task.id,index:file.index,token:file.token}); await load(); }
            catch(error) { showNotice(error.message); await load(); }
            finally { trigger.disabled=false; }
          }));
          box.append(item);
        }
        const texts=data.filter(file=>file.lines!=null);
        if (task.acceptance?.length) {
          const claims=el("ul","");
          for (const [i,criterion] of task.acceptance.entries()) {
            const range=criterion.match(/(\d+)\s*[-–—至]\s*(\d+)\s*行/);
            const count=texts.length===1 ? texts[0].lines : null;
            const location=data.find(file=>file.target && criterion.toLowerCase().includes(file.target.toLowerCase()) && file.token !== undefined);
            const status=location ? "指定路径尚无文件" : range && count!==null ? "行数"+(count>=+range[1] && count<=+range[2] ? "符合" : "超出范围")+"（"+count+" 行）" : "待核对";
            claims.append(el("li","","第 "+(i+1)+" 项 · "+status+" · "+criterion));
          }
          box.append(disclosure("逐项核对要求",claims));
        }
      }
      content.replaceChildren(inspect,box);
    } catch(error) { showNotice(error.message); }
    finally { inspect.disabled=false; }
  }
  return panel;
}
function resultView(task) {
  const root = el("div", "task-content"), top = el("div", "task-heading"); top.append(statusPill(task), el("h2", "", task.title)); root.append(top);
  const objective = String(task.objective || ""); root.append(el("p", "task-objective", objective.length > 300 ? objective.slice(0, 300) + "…" : objective));
  const report = currentReport(task), actions = el("div", "detail-actions");
  const add = (text, kind, primary = false) => { const trigger = button("detail-button" + (primary ? " primary" : ""), text, () => openAction(task, kind)); trigger.dataset.taskAction = kind; actions.append(trigger); };
  if (task.status === "ready" && !task.run?.stopUnconfirmed) add("审核结果", "accept", actionForm?.taskId !== task.id);
  if (["running", "queued"].includes(task.status)) { const pause = button("detail-button", task.stopping ? "正在暂停…" : "暂停任务", () => void control(task, "pause")); pause.dataset.taskAction = "pause"; pause.disabled = task.stopping || pendingTaskActions.has(task.id) || state.connection !== "online"; actions.append(pause); }
  else if (canResume.has(task.status) && !task.branchBlocked) { const resume = button("detail-button", "继续执行任务", () => void control(task, "resume")); resume.dataset.taskAction = "resume"; resume.disabled = Boolean(task.run?.stopUnconfirmed) || pendingTaskActions.has(task.id) || state.connection !== "online"; actions.append(resume); }
  if (canNote.has(task.status)) add("补充或更正", "note");
  actions.append(discussionButton(task));
  appendDiscussionHistory(actions, task);
  root.append(actions);
  const lastAction = taskFeedback.get(task.id);
  if (lastAction?.status === task.status && lastAction.run === task.run?.id) {
    const feedback = el("p", "task-feedback", lastAction.text);
    feedback.setAttribute("role", "status");
    root.append(feedback);
  } else taskFeedback.delete(task.id);
  const checks = report ? reviewRows(task.acceptance || [], report.reportedChecks || []) : [];
  if (task.status === "ready" || task.status === "done") {
    const ledger = el("div","review-ledger");
    const matched = checks.filter(row => row.criterion && row.matches.length === 1).length;
    const states = report?.artifactStates || [], receipts = task.evidence || [];
    const missing = states.filter(state => state === "missing").length;
    const warnings = Object.keys(report?.artifactWarnings ?? {}).length;
    const outstanding = missingDeliverableFiles(task);
    const retained = !report?.artifacts?.length ? (outstanding.length ? "未返回文件" : "未列出文件") :
      states.filter(state => state === "saved").length + " / " + (report?.artifacts || []).length + " 已留存";
    const pending = receipts.filter(item => item.pending).length;
    const passed = receipts.filter(item => !item.pending && item.passed !== false).length;
    const checksSummary = receipts.length ? passed + " 通过，" + (receipts.length - pending - passed) + " 未通过"
      : task.checks?.length ? "未收到检查回执" : "未指定检查命令";
    for (const [label,value] of [
      ["交付文件", retained + (missing ? "，" + missing + " 缺失" : "") + (warnings ? "，" + warnings + " 需核对" : "")],
      ["本轮实际检查", checksSummary + (pending ? "，" + pending + " 无结束回执" : "")],
      ["执行器自报验收", matched + " / " + (task.acceptance?.length || 0) + " 项有明确回报"],
      ["人工审核", reportReviewLabel(task)],
    ]) {
      const entry = el("div","review-ledger-entry"); entry.append(el("span","",label),el("strong","",value)); ledger.append(entry);
    }
    root.append(ledger);
    if (outstanding.length) root.append(section("简报要求但尚未留存的文件", plainList(outstanding)));
  }
  if (task.branchBlocked || (["ready","done"].includes(task.status) && report?.artifacts?.length)) root.append(handoffPanel(task));
  if (actionForm?.taskId === task.id) root.append(actionEditor(task));
  if (task.run?.stopUnconfirmed) {
    const hold = section("需要处理", el("p", "", "工具进程尚未确认停止。核实后，队列中的下一项可以开始执行。"));
    const recheck = button("text-button", "重新核对停止状态", async () => {
      recheck.disabled = true;
      try {
        await post("/api/tasks/recheck-stop", { id: task.id, runId: task.run.id });
        await refresh();
        showNotice("已确认本轮停止，执行槽已释放。");
      } catch (error) { showNotice(error.message); }
      finally { recheck.disabled = false; }
    });
    hold.append(recheck); hold.classList.add("result-limitations"); root.append(hold);
  } else if (task.run?.stopConfirmation) {
    root.append(section("停止核对", el("p", "", "已核实本轮工具停止 · " + date(task.run.stopConfirmation.checkedAt))));
  }
  const executing = ["running", "queued"].includes(task.status);
  if (task.activity && (executing || !report?.summary)) root.append(section("当前进展", markdown(task.activity)));
  if (task.noteCount && (task.status === "running" || task.pendingNoteCount))
    root.append(el("p", "muted small", noteProgress(task)));
  else if (task.status === "queued") root.append(section("当前进展", el("p", "", queueHint(task))));
  if (report?.artifacts?.length) {
    const artifacts = el("ul", "artifacts");
    report.artifacts.forEach((path, index) => {
      if (typeof path !== "string") return;
      const item = el("li"), row = el("div", "artifact-row");
      row.append(artifactLink(task,path,index), el("span","muted small",report.artifactWarnings?.[index] || artifactLabels[report.artifactStates?.[index]] || "原报告链接"));
      const detail = el("details", "artifact-path"); detail.append(el("summary", "", "位置"), el("code", "", path)); item.append(row, detail); artifacts.append(item);
    }); const delivered = section("交付物", artifacts); delivered.classList.add("result-deliverables"); root.append(delivered);
  }
  if (task.deliverables?.length && report && !report.artifacts?.length && !missingDeliverableFiles(task).length)
    root.append(el("p","muted small","简报要求 · " + task.deliverables.join("、")));
  if (report?.summary) { const summary = section("本次结果", markdown(report.summary)); summary.classList.add("result-summary"); appendReportLink(summary,task,report); root.append(summary); }
  if (report?.limitations?.length) { const limitations = section("未完成或未核实事项", plainList(report.limitations)); limitations.classList.add("report-limitations"); limitations.classList.add("result-limitations"); root.append(limitations); }
  if (report?.next) root.append(section(task.status === "decision" ? "需要你决定" : "下一步", markdown(report.next)));
  if (checks.length) {
    const wrapper = el("div", "prose"), scroll = el("div", "table-wrap"), table = el("table"), head = el("thead"), header = el("tr"), body = el("tbody");
    for (const title of ["验收项", "执行器回报", "证据"]) { const cell = el("th", "", title); cell.scope = "col"; header.append(cell); }
    head.append(header);
    for (const check of checks) {
      const row = el("tr"), item = el("td"), status = el("td"), evidence = el("td");
      item.append(el("span", "check-id", check.id));
      if (check.criterion) item.append(el("div", "", check.criterion));
      const statuses = { PASS: "通过", FAIL: "未通过", NOT_RUN: "未执行", missing: "未回报", duplicate: "重复回报", unknown: "未列入简报" };
      const label = el("span", "check-status", statuses[check.status] || check.status); label.dataset.status = check.status;
      status.append(label);
      for (const claim of check.matches) evidence.append(markdown((["duplicate","unknown"].includes(check.status) ? statuses[claim.status] + " · " : "") + (claim.evidence || "未提供证据")));
      row.append(item, status, evidence); body.append(row);
    }
    table.append(head, body); scroll.append(table); wrapper.append(scroll);
    root.append(section("逐项验收回报", el("p", "muted small", "以下为执行器自报结果。审核时请结合交付物和实际检查记录核对。"), wrapper));
  }
  if (task.accepted?.note) root.append(section("审核记录", markdown(task.accepted.note)));
  if (report?.rawSummary) root.append(disclosure("原始执行回报", markdown(report.rawSummary)));
  if (task.activity && !executing && report?.summary) root.append(disclosure("执行进展记录", markdown(task.activity)));
  appendSources(root, task);
  const spec = disclosure("完整要求与执行步骤", markdown(task.objective));
  for (const [key, title, ordered] of [["deliverables", "交付内容"], ["steps", "执行步骤", true], ["acceptance", "验收条件"], ["constraints", "范围与停止条件"], ["checks", "固定检查命令"]]) {
    if (task[key]?.length) spec.append(el("h4", "", title), plainList(task[key], ordered));
  }
  if (task.selectedSkills?.length) { spec.append(el("h4", "", "已选技能"), plainList(task.selectedSkills.map(item => item.name || folder(item.path) || item.id))); spec.append(el("p", "muted small", "所选清单不等于技能已完成，实际装载与执行以运行证据为准。")); }
  root.append(spec);
  const evidence = disclosure("执行说明与证据");
  const facts = el("dl", "facts");
  for (const [label, value] of [["工作目录", task.workspace?.cwd], ["分支", task.workspace?.branch], ["权限", task.mode === "read" ? "只读" : "可写"], ["任务编号", task.id], ["执行模型", task.run?.model], ["规格版本", task.revision], ["优先级", task.priority]]) {
    if (value !== undefined && value !== null && value !== "") facts.append(el("dt", "", label), el("dd", "", String(value)));
  }
  evidence.append(facts);
  if (task.run?.skillsLoaded?.length) {
    const reads = task.run.skillsLoaded.map(item => {
      const name = item.name || folder(item.path) || item.id;
      if (item.transport !== "read") return name + " · 历史提示词提供";
      const read = item.read;
      const extent = read?.complete ? "完整说明已读取" : read && read.toLine === null ? "未核实到说明正文" : read?.truncated || read?.limit || read?.fromLine > 1 ? "已读取部分说明" : "有读取记录，完整性未核实";
      const range = read?.fromLine && read?.toLine ? " · 第 " + read.fromLine + "–" + read.toLine + " 行" : "";
      return name + " · " + extent + range + (read?.truncated ? " · 输出截断" : "")
        + (read?.version === "verified" && read.complete ? " · 返回内容与所选版本一致" : " · 版本未核实");
    });
    evidence.append(el("h4", "", "本轮技能读取记录"), plainList(reads), el("p", "muted small", "每项展示最近一次成功读取；读取说明不代表技能步骤已落实。"));
  }
  else if (task.run && task.selectedSkills?.length) evidence.append(el("p", "muted small", "本轮尚无技能读取记录。"));
  if (task.evidence?.length) { const list = el("ul", "evidence"); for (const item of task.evidence) { const li = el("li"); li.append(el("span", "", item.pending ? "无结束回执 " : item.passed === false ? "未通过 " : "通过 "), el("code", "", item.command || item.summary || "检查记录"), el("time", "", date(item.at))); list.append(li); } evidence.append(el("h4", "", "检查记录"), list); }
  if (task.status === "queued" || canResume.has(task.status)) {
    const priority = button("text-button", "调整优先级", () => openAction(task, "priority")); priority.dataset.taskAction = "priority"; evidence.append(priority);
  }
  if (task.notes?.length) evidence.append(el("h4", "", "补充记录"), ...task.notes.map(item => markdown(typeof item === "string" ? item : item.text || JSON.stringify(item))));
  if (task.reports?.length || task.reportHistory?.length) {
    evidence.append(el("h4", "", "历史运行"));
    for (const item of task.reports || task.reportHistory) {
      const previous = disclosure((date(item.at) || "历史报告") + " · " + reportReviewLabel(task, item), markdown(item.summary), markdown(item.next));
      if (item.model) previous.append(el("p", "muted small", "执行模型 · " + item.model));
      appendReportLink(previous, task, item);
      if (item.evidence?.length) previous.append(plainList(item.evidence.map(check => (check.passed === false ? "未通过 · " : "通过 · ") + check.command)));
      item.artifacts?.forEach((path,index) => {
        if (item.artifactStates?.[index] === "saved") previous.append(artifactLink(task,path,index,item));
      });
      evidence.append(previous);
    }
  }
  root.append(evidence); return root;
}
function renderMarginNotes(task) {
  const rail = ui["margin-notes"], page = ui["detail-body"];
  const status = task?.status || (newDraft ? "draft" : "");
  const hold = Boolean(task?.run?.stopUnconfirmed);
  const heading = el("div", "margin-kicker", "工作札记");
  const rule = el("div", "margin-rule");
  const lead = el("h3", "margin-title", hold ? "停止尚未确认" : ({draft:"先确认要求",queued:"等待执行",running:"正在执行",paused:"任务已暂停",interrupted:"需要恢复",blocked:"需要处理",ready:changesRequested(task) ? "已要求修改" : "轮到你审核",decision:"等待你的判断",done:"已经结项"}[status] || "从目录开始"));
  const info = el("p", "margin-copy", hold ? "先确认残留进程状态。不要继续执行任务或审核结项。" : ({draft:"在发布之前检查目标、交付内容和验收条件。讨论中的草稿不会自动执行。",queued:status === "queued" ? queueHint(task) : "",running:"可以查看当前进展；需要调整时，先明确范围。",paused:"恢复前确认上次进展与要求。",interrupted:"核对执行记录，再决定如何继续。",blocked:"检查阻塞信息与未完成事项。",ready:changesRequested(task) ? "修改意见已保存。继续执行任务后，再审核新成果。" : "先读交付物与未核实事项，再选择审核结论；备注选填。",decision:"查看需要你决定的事项。",done:"可回看交付物与审核依据。"}[status] || "选择左侧的一项工作，查看当前简报或成果。"));
  const notes = [heading, rule, lead, info];
  if (task) { const meta = el("dl", "margin-meta"); meta.append(el("dt", "", "任务状态"), el("dd", "", taskLabel(task)), el("dt", "", "规格版本"), el("dd", "", String(task.revision ?? "—")), el("dt", "", "权限"), el("dd", "", task.mode === "write" ? "可写" : "只读")); notes.push(meta); }
  const toc = el("nav", "margin-toc"); toc.setAttribute("aria-label", "本页目录");
  const items = Array.from(page.querySelectorAll(".detail-section")).filter(node => { if (!["section", "details"].includes(node.tagName.toLowerCase())) return false; let parent = node.parentElement; while (parent && parent !== page) { if (parent.className?.split?.(/\s+/).includes("detail-section")) return false; parent = parent.parentElement; } return true; });
  if (items.length) { toc.append(el("h4", "margin-kicker", "本页目录")); items.forEach((node, index) => { const title = node.querySelector("h3, summary"); if (!title || !title.textContent) return; const link = button("toc-link", String(index+1).padStart(2,"0") + "  " + title.textContent, () => { if (node.tagName.toLowerCase() === "details") node.open = true; node.setAttribute("tabindex", "-1"); node.focus({preventScroll:true}); node.scrollIntoView?.({block:"start", behavior:"auto"}); }); toc.append(link); }); notes.push(toc); }
  rail.replaceChildren(...notes);
}
function renderTask() {
  if (view !== "task") return;
  const task = newDraft ? null : focusedTask();
  if (newDraft || task?.status === "draft") {
    let record = recordFor(task);
    if (task && task.revision !== record.revision && !record.dirty && !draftSaving) {
      draftRecords.delete(record.id); draftUI = null; record = recordFor(task);
    }
    const editing = newDraft || editingDraftId === record.id;
    if (draftUI?.record === record && !draftUI.brief && editing && ui["detail-body"].querySelector(".draft-form")) {
      refreshDraftReadiness(); return;
    }
    const current = recordFor(task);
    const key = JSON.stringify([task, state.focus, current.fields, current.revision, current.dirty, editing, catalogLoaded]);
    if (!editing && detailKey === key) { refreshDraftReadiness(); return; }
    ui["detail-body"].replaceChildren(editing ? buildDraft(current) : draftBrief(current)); renderMarginNotes(task); detailKey = key; return;
  }
  draftUI = null;
  if (!task) { if (detailKey !== "empty") ui["detail-body"].replaceChildren(section("还没有选择任务", el("p", "muted", "从左侧选择一项任务，或先在对话里讨论。"))); detailKey = "empty"; renderMarginNotes(null); return; }
  actionForm = currentAction(task);
  const key = JSON.stringify([task, state.focus, actionForm, taskFeedback.get(task.id), pendingTaskActions.get(task.id), state.connection, task.status === 'queued' && queueHint(task)]);
  if (key === detailKey) return;
  const existingForm = ui["detail-body"].querySelector(".detail-form");
  if (actionForm && existingForm?.dataset.actionKey === actionStorageKey(task.id, actionForm.kind) && existingForm.getAttribute("data-rebuild") !== "true") {
    existingForm.refreshFromTask?.(); refreshResultControls(task);
    const heading = ui["detail-body"].querySelector(".task-heading .status-pill");
    if (heading) { const next = statusPill(task); heading.textContent = next.textContent; heading.dataset.status = next.dataset.status; }
    detailKey = key; return;
  }
  detailKey = key;
  const scroll = ui["task-panel"].scrollTop;
  const opened = Array.from(ui["detail-body"].querySelectorAll("details[open] summary")).map(item => item.textContent);
  ui["detail-body"].replaceChildren(resultView(task)); renderMarginNotes(task);
  for (const item of ui["detail-body"].querySelectorAll("details")) if (opened.includes(item.querySelector("summary")?.textContent)) item.open = true;
  ui["task-panel"].scrollTop = scroll; refreshResultControls(task);
}

function renderVoice() {
  const busy = ["starting", "recording", "transcribing", "cancelling"].includes(voice.phase);
  const unavailable = voice.available === false && !busy;
  ui["voice-button"].textContent = voice.phase === "recording" ? "结束并转写" : voice.stopFailed ? "取回转写" : voice.phase === "starting" ? "正在准备…" : voice.phase === "transcribing" ? "正在转写…" : unavailable ? "语音未连接" : "语音输入";
  ui["voice-button"].disabled = voice.cancelUnconfirmed || voice.phase === "cancelling" || voice.phase === "starting" || (voice.phase === "transcribing" && !voice.stopFailed);
  ui["voice-button"].dataset.recording = String(voice.phase === "recording");
  ui["voice-button"].dataset.unavailable = String(unavailable);
  ui["voice-button"].setAttribute("aria-expanded", String(voiceHelpOpen));
  ui["voice-cancel"].hidden = !busy; ui["voice-cancel"].disabled = voice.phase === "cancelling";
  ui["voice-cancel"].textContent = voice.cancelUnconfirmed ? "重试停止录音" : voice.phase === "transcribing" ? "取消转写" : "取消录音";
  const statusText = voice.cancelUnconfirmed ? "录音停止尚未确认，请重试停止。" : voice.phase === "recording" ? "正在录音，可以说话" : voice.phase === "starting" ? "准备本机录音助手" : voice.phase === "transcribing" ? (voice.stopFailed ? "转写结果未确认，可取回或取消。" : "转写后可修改") : voice.phase === "cancelling" ? "正在取消" : "";
  if (ui["voice-status"].textContent !== statusText) ui["voice-status"].textContent = statusText;
  ui["voice-button"].title = unavailable ? "查看语音连接说明；不会开始录音" : "使用本机已有的录音助手，转写后不会自动发送";
  ui["voice-help-toggle"].hidden = busy || !(voice.serverState === "error" && voice.available !== false);
  ui["voice-help-toggle"].setAttribute("aria-expanded", String(voiceHelpOpen));
  ui["voice-help"].hidden = !voiceHelpOpen;
  const helpMessage = voiceCheckMessage || voice.message || (voice.available === false ? "语音暂不可用，请检查本机已有的语音服务与配置。" : "使用本机已有录音助手。录音结束后可先修改文字，再由你发送。");
  if (ui["voice-help-message"].textContent !== helpMessage) ui["voice-help-message"].textContent = helpMessage;
  // Keep keyboard focus in the help panel during a status-only request.
  ui["voice-recheck"].disabled = busy;
  ui["voice-recheck"].setAttribute("aria-disabled", String(voiceChecking || busy));
  ui["voice-recheck"].textContent = voiceChecking ? "正在检查…" : "重新检查连接";
  ui["transcript-pending"].hidden = !voice.pendingText;
}
function syncVoice(status) {
  if (!status) return;
  if (voice.serverState !== status.state || voice.available !== Boolean(status.available) || voice.message !== (status.message || "")) voiceCheckMessage = "";
  voice.available = Boolean(status.available); voice.message = status.message || ""; voice.serverState = status.state;
  if (voice.cancelUnconfirmed) {
    if (status.state !== "idle" || status.recordingId) return;
    voice.cancelUnconfirmed = false; voice.phase = "idle"; voice.recordingId = null;
  }
  if (voice.phase === "cancelling") return;
  if (status.recordingId && ["starting", "recording"].includes(status.state)) {
    if (!voice.recordingId) { voice.recordingId = status.recordingId; voice.baseText = ui.prompt.value; voice.baseRevision = composerRevision; }
    if (voice.recordingId === status.recordingId && !["transcribing"].includes(voice.phase)) voice.phase = status.state;
  } else if (["error", "unavailable"].includes(status.state) && ["starting", "recording", "transcribing"].includes(voice.phase)) {
    ++voice.operation; voice.phase = "idle"; voice.recordingId = null; voice.stopFailed = false; showNotice(status.message || "录音没有完成，当前输入已保留。", "voice");
  } else if (status.state === "idle" && ["recording", "starting"].includes(voice.phase) && voice.recordingId) {
    voice.phase = "idle"; voice.recordingId = null;
  }
}
async function voiceStatus({ manual = false } = {}) {
  if (voiceChecking) return;
  voiceChecking = true;
  if (manual) { voiceCheckMessage = ""; renderVoice(); }
  try {
    const response = await fetch("/api/voice/status");
    if (!response.ok) throw new Error("语音状态暂时无法读取，请稍后重试。");
    const status = await response.json(); syncVoice(status);
    if (manual) voiceCheckMessage = status.available && status.state === "idle" ? "语音模块已就绪。点击「语音输入」开始录音。" : (status.message || "语音暂不可用，请检查本机已有服务与配置。");
  } catch (error) { if (manual) voiceCheckMessage = error.message || "连接失败，请确认工作台仍在运行。"; }
  finally { voiceChecking = false; renderComposer(); }
}
async function startVoice() {
  if (voice.phase !== "idle") return;
  if (voice.available === false) { voiceHelpOpen ? closeVoiceHelp() : openVoiceHelp(); return; }
  voiceCheckMessage = "";
  const operation = ++voice.operation; voice.phase = "starting"; voice.baseText = ui.prompt.value; voice.baseRevision = composerRevision; voice.stopFailed = false; renderComposer();
  try {
    const result = await post("/api/voice/start", {});
    if (operation !== voice.operation) { if (result.recordingId) await post("/api/voice/cancel", { recordingId: result.recordingId }); return; }
    if (!result.recordingId) throw new Error("录音助手未返回录音编号。");
    voice.recordingId = result.recordingId; voice.phase = result.state === "recording" ? "recording" : "starting";
  } catch (error) { if (operation === voice.operation) { voice.phase = "idle"; showNotice(error.message, "voice"); await voiceStatus(); } }
  renderComposer();
}
async function stopVoice() {
  if (!voice.recordingId || !(voice.phase === "recording" || voice.stopFailed)) return;
  const id = voice.recordingId, operation = voice.operation; voice.phase = "transcribing"; voice.stopFailed = false; renderComposer();
  try {
    const result = await post("/api/voice/stop", { recordingId: id });
    if (operation !== voice.operation || id !== voice.recordingId) return;
    const text = String(result.text || "").trim();
    if (text) {
      const merged = combineTranscript(ui.prompt.value, text);
      if (composerRevision === voice.baseRevision && ui.prompt.value === voice.baseText && merged.length <= 24000) { ui.prompt.value = merged; changedComposer(); }
      else voice.pendingText = combineTranscript(voice.pendingText, text);
    } else showNotice("没有识别到文字，原有草稿已保留。", "voice");
    if (result.warning) showNotice(result.warning, "voice");
    voice.phase = "idle"; voice.recordingId = null; saveComposer();
  } catch (error) {
    if (operation === voice.operation && id === voice.recordingId) {
      if (String(error.code || "").startsWith("VOICE_")) {
        voice.phase = "idle"; voice.recordingId = null; voice.stopFailed = false;
        showNotice(error.message, "voice"); await voiceStatus();
      } else {
        voice.stopFailed = true;
        showNotice(error.message + " 结果尚未确认。已成功的转写保留 2 分钟，可尝试取回，或取消本次操作。", "voice");
      }
    }
  }
  renderComposer();
}
async function cancelVoice() {
  const id = voice.recordingId; ++voice.operation; voice.phase = "cancelling"; voice.cancelUnconfirmed = false; voice.stopFailed = false; renderComposer();
  try { if (id) await post("/api/voice/cancel", { recordingId: id }); voice.phase = "idle"; voice.recordingId = null; }
  catch (error) { showNotice(error.message + " 请确认本机录音已停止。", "voice"); voice.phase = "recording"; voice.cancelUnconfirmed = true; }
  renderComposer();
}
function noteProgress(task) {
  if (!task.noteCount) return "输入文字或语音后，可直接补充给任务";
  if (task.status !== "running") return task.pendingNoteCount
    ? "还有 " + task.pendingNoteCount + " 条补充未进入本轮，请继续执行后再审核。" : "请在成果中核对补充记录。";
  const delivered = task.run?.notesDelivered ?? 0;
  if (delivered >= task.noteCount) return "执行器已收到全部 " + task.noteCount + " 条补充";
  if (task.run?.notesQueued >= task.noteCount) return "补充已排入执行器，等待接收";
  return "补充已保存，等待执行器接收";
}
function liveTask() {
  return state.tasks.find(t => t.id === composerOwner && t.id === state.focus);
}
function pendingNote() {
  return pendingSubmission?.kind === "steer" && pendingSubmission.input === ui.prompt.value.trim() &&
    pendingSubmission.taskId === composerOwner ? pendingSubmission : null;
}
function renderLiveTask(ready) {
  const task = liveTask(), retry = pendingNote();
  const row = byId("live-task"), submit = byId("live-note"), pause = byId("live-pause");
  const running = task?.status === "running" && task.run?.id;
  row.hidden = !task || (!running && !retry) || Boolean(correction);
  if (row.hidden) return;
  const title = byId("live-title");
  updateText(title, (running ? "执行中" : "核对补充") + " · " + task.title);
  title.title = [task.title, task.run?.model].filter(Boolean).join(" · ");
  const input = ui.prompt.value.trim();
  const over = input.length > 4000;
  const blocked = !ready || sending || switchingFocus || pendingTaskActions.has(task.id) || state.connection !== "online";
  const sameChat = !retry && pendingSubmission?.input === input;
  const destination = task.run?.model && task.run.model !== state.modelKey ? "补充发往 " + task.run.model + " · " : "";
  updateText(byId("live-status"), retry ? (sending ? "正在保存补充…" : "上次补充尚未确认，核对不会重复追加") :
    task.stopping ? "正在等待停止确认" : over ? "补充要求最多 4,000 字" :
    sameChat ? "请先核对这条对话的发送结果" : destination + noteProgress(task));
  updateText(submit, retry ? (sending ? "正在保存…" : "核对补充") : "补充给任务");
  submit.disabled = blocked || !input || over || sameChat || (!retry && task.stopping);
  pause.hidden = !running || Boolean(retry);
  pause.disabled = blocked || Boolean(task.stopping);
  pause.onclick = async () => {
    if (pause.disabled) return;
    pause.disabled = true;
    await control(task, "pause", undefined, null, task.run.id);
    await refresh();
  };
  submit.onclick = () => submit.disabled ? undefined : submitNote(task, input, retry);
}
async function submitNote(task, input, retry) {
  if (sending || liveTask()?.id !== task.id || input !== ui.prompt.value.trim()) return;
  const revision = composerRevision;
  const request = retry || { kind:"steer", id:crypto.randomUUID(), taskId:task.id, runId:task.run.id, input, uncertain:true };
  pendingSubmission = request;
  sending = true;
  saveComposer();
  renderComposer();
  try {
    const result = await post("/api/tasks/control", { id:task.id, action:"note", value:input,
      clientActionId:request.id, expectedRun:request.runId });
    replaceTask(result);
    if (revision === composerRevision && input === ui.prompt.value.trim()) { ui.prompt.value = ""; composerRevision++; }
    pendingSubmission = null;
    if (saveComposer() && (retry || result.status !== "running"))
      showNotice("已确认「" + task.title + "」的补充记录。");
  } catch (error) {
    if (error.status && error.status < 500) pendingSubmission = null;
    saveComposer();
    showNotice(error.message + " 输入已保留。");
  } finally {
    sending = false;
    renderComposer();
    await refresh();
  }
}

function renderComposer() {
  const voiceBusy = ["starting", "recording", "transcribing", "cancelling"].includes(voice.phase);
  const ownerReady = syncComposerOwner(voiceBusy);
  const deferred = focusLoaded && !ownerReady;
  ui.prompt.readOnly = deferred && (sending || voiceBusy);
  const ownerHint = ui["composer-owner-hint"];
  ownerHint.hidden = !deferred;
  if (deferred) {
    const name = state.tasks.find(task => task.id === composerOwner)?.title || "全局对话";
    ownerHint.textContent = "当前输入仍属于「" + name + "」。" + (composerDirty ? "保存成功后再切换草稿。" : "正在等待当前操作结束，随后会切换草稿。");
  }
  const versionBusy = state.busy || sending || inlineSending || switchingVersion || state.connection !== "online";
  for (const control of ui.timeline.querySelectorAll(".version-step")) control.disabled = versionBusy || control.dataset.versionAvailable !== "true";
  byId("global-discussion").disabled = switchingFocus || !ownerReady || versionBusy || voiceBusy || Boolean(pendingSubmission?.uncertain);
  renderLiveTask(ownerReady && !voiceBusy && !inlineSending && !switchingVersion);
  ui.send.disabled = switchingFocus || !ownerReady || state.busy || sending || inlineSending || switchingVersion || voiceBusy || state.connection !== "online" || !ui.prompt.value.trim() || Boolean(pendingNote()) || state.modelChanging === true;
  ui.send.hidden = Boolean(state.busy); ui.stop.hidden = !state.busy;
  const unavailable = state.modelHealth === "unavailable";
  ui.activity.hidden = !(state.busy || sending || state.compaction || unavailable);
  ui["activity-label"].textContent = (state.busy && state.modelResponse?.status === "retrying" && "正在重试模型请求") || (state.busy && state.activity) || state.compaction?.message || (unavailable && !sending ? "模型暂不可用 · 输入保留，发送时重新检查" : "正在发送");
  byId("compact-retry").hidden = state.busy || sending || state.connection !== "online" || !["failed", "cancelled"].includes(state.compaction?.phase);
  ui["correction-banner"].hidden = !correction; ui["correction-label"].textContent = correction ? "正在更正此前消息 · 将保留原记录" : "";
  ui["restore-draft"].hidden = !composerBackup;
  ui["restore-draft"].textContent = canSwapComposerDraft() ? "切换保留草稿" : "恢复原草稿";
  ui["restore-draft"].disabled = sending; ui["cancel-correction"].disabled = sending;
  ui["message-edits-return"].hidden = !messageEdits.size || (Boolean(editingMessageId) && messageEdits.size === 1);
  ui["message-edits-return"].textContent = "返回未发送的修改" + (messageEdits.size > 1 ? "（" + messageEdits.size + "）" : "");
  ui["new-submission"].hidden = !pendingSubmission?.uncertain || pendingSubmission.input !== ui.prompt.value.trim();
  ui["new-submission"].disabled = sending || !ownerReady;
  ui["composer-caption"].hidden = ui["message-edits-return"].hidden && ui["restore-draft"].hidden && ui["new-submission"].hidden;
  renderVoice();
  refreshInlineEditor();
}
function render() {
  labelsByRoot = projectLabels(state.tasks);
  const owners = new Map((state.projects ?? []).map(p => [p.id, p.name]));
  discussionLabels = new Map(state.tasks.map(task => [
    task.id, taskOrigin(task, owners.get(task.projectId) ?? null) + " · " + (task.title || "未命名草稿")
  ]));
  const [label, detail] = connectionSummary();
  const warn = state.connection === "online" && (state.modelKey === null || state.modelHealth === "unavailable" || ["retrying","failed"].includes(state.modelResponse?.status));
  ui.connection.dataset.state = warn ? "warning" : state.connection;
  ui["connection-label"].textContent = warn ? label + " · " + detail : label;
  ui.connection.title = [state.modelKey || state.model, detail].filter(Boolean).join(" · ");
  modelView.render(state);
  ui["project-dir"].textContent = folder(state.directory); ui["project-dir"].title = state.directory || "";
  layout(); renderSidebar(); renderTimeline(); renderTask(); renderOverview(); renderComposer();
}
let stateTag = null;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => refresh(true), state.busy || ["starting", "recording"].includes(voice.phase) ? 400 : 1100);
}
async function refresh(poll = false) {
  const sequence = ++refreshSequence;
  // User actions and recovery must reconcile local UI even if the server didn't change.
  const tag = poll === true && !connectionLost && !voice.cancelUnconfirmed ? stateTag : null;
  try {
    const response = await fetch("/api/state", tag ? { headers: { "If-None-Match": tag } } : {});
    if (sequence !== refreshSequence) return;
    if (tag && response.status === 304) return schedulePoll();
    if (!response.ok) throw new Error("offline");
    const next = await response.json(); if (sequence !== refreshSequence) return;
    stateTag = response.headers?.get("etag") ?? null;
    mergeWindow(next);
    state = { ...next, tasks: next.tasks || [], messages: next.messages || [] }; focusLoaded = true; syncVoice(next.voice);
    if (connectionLost && noticeKind === "connection") showNotice(); connectionLost = false;
  } catch { if (sequence !== refreshSequence) return; connectionLost = true; state.connection = "offline"; if (ui.notice.hidden || !noticeKind || noticeKind === "connection") showNotice("工作台连接已断开。当前输入已保留，请确认本机服务仍在运行。", "connection", { passive: true }); }
  render(); schedulePoll();
}
async function loadSkills() {
  try { const response = await fetch("/api/skills"); if (!response.ok) throw new Error("已有技能清单暂时无法读取。"); const result = await response.json(); catalog = Array.isArray(result.skills) ? result.skills : []; catalogLoaded = true; catalogError = ""; }
  catch (error) { catalogError = error.message; }
  draftUI?.refreshSkills?.(); refreshDraftReadiness();
}
byId("compact-retry").onclick = async event => {
  const trigger = event.currentTarget;
  trigger.disabled = true;
  try { await post("/api/chat/compact", {}); await refresh(); }
  catch (error) { showNotice(error.message); }
  finally { trigger.disabled = false; }
};
ui["filter-all"].onclick = () => { filter = "all"; renderSidebar(); };
ui["filter-attention"].onclick = () => { filter = "attention"; renderSidebar(); };
ui["filter-hidden"].onclick = () => { filter = "hidden"; renderSidebar(); };
ui["new-task"].onclick = () => { newDraft = false; actionForm = null; replaceComposer(""); };
byId("global-discussion").onclick = async () => {
  const task = state.tasks.find(item => item.id === state.focus);
  if (task && await control(task,"unfocus") && view === "chat") ui.prompt.focus();
};
ui["overview-tab"].onclick = () => setView("overview"); ui["chat-tab"].onclick = () => setView("chat"); ui["task-tab"].onclick = () => setView("task");
const viewTabs = [ui["overview-tab"], ui["chat-tab"], ui["task-tab"]];
for (const [index, tab] of viewTabs.entries()) tab.addEventListener("keydown", event => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { event.preventDefault(); const target = event.key === "Home" ? viewTabs[0] : event.key === "End" ? viewTabs.at(-1) : viewTabs[(index + (event.key === "ArrowRight" ? 1 : -1) + viewTabs.length) % viewTabs.length]; target.click(); target.focus(); } });
ui["task-search"].addEventListener("input", () => { taskSearch = ui["task-search"].value.trim().toLowerCase(); renderSidebar(); });
ui["reading-toggle"].onclick = () => { readingMode = !readingMode; saveLocal("pi-workbench:reading-mode", readingMode); layout(); };
ui["show-tasks"].onclick = toggleSidebar; ui.scrim.onclick = () => closeSidebar();
if (ui["hide-tasks"]) ui["hide-tasks"].onclick = () => closeSidebar();
mobile.addEventListener("change", () => {
  const focusInSidebar = ui.sidebar.contains(document.activeElement);
  if (!mobile.matches && sidebarOpen) {
    closeSidebar(false); ui[view + "-tab"].focus({ preventScroll: true });
  } else {
    layout(); if (mobile.matches && !sidebarOpen && focusInSidebar) ui["show-tasks"].focus({ preventScroll: true });
  }
});
document.addEventListener("keydown", event => {
  if (byId("model-dialog").open) return;
  if (!mobile.matches || !sidebarOpen) return;
  if (event.key === "Escape") { event.preventDefault(); closeSidebar(); return; }
  if (event.key !== "Tab") return;
  const items = sidebarFocusable(), first = items[0], last = items.at(-1), active = document.activeElement;
  if (!items.length) { event.preventDefault(); ui.sidebar.focus(); }
  else if (!ui.sidebar.contains(active) || active === ui.sidebar) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
  else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
});
ui["new-messages"].onclick = () => { ui.conversation.scrollTop = ui.conversation.scrollHeight; ui["new-messages"].hidden = true; };
ui.conversation.addEventListener("scroll", () => { if (ui.conversation.scrollHeight - ui.conversation.scrollTop - ui.conversation.clientHeight < 24) ui["new-messages"].hidden = true; });
ui.prompt.addEventListener("input", changedComposer);
ui.prompt.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!ui.send.disabled) ui.composer.requestSubmit(); } });
ui.composer.addEventListener("submit", async event => {
  event.preventDefault(); const input = ui.prompt.value.trim(); if (!input || ui.send.disabled || sending) return;
  if (correction) { migrateLegacyMessageEdits(); renderTimeline(); renderComposer(); return; }
  const text = input;
  const correctionKey = correction?.id || "";
  if (!pendingSubmission || pendingSubmission.input !== input || pendingSubmission.correctionKey !== correctionKey) pendingSubmission = { id: crypto.randomUUID(), input, correctionKey };
  const request = pendingSubmission; sending = true; saveComposer(); renderComposer();
  try {
    const receipt = await post("/api/chat", { text, clientMessageId: request.id, expectedFocus: composerOwner });
    if (receipt?.handled) showNotice(receipt.feedback || "快捷操作已处理，请核对任务状态。");
    if (ui.prompt.value.trim() === input && (correction?.id || "") === correctionKey) { ui.prompt.value = ""; correction = null; composerRevision += 1; }
    pendingSubmission = null; saveComposer(); await refresh();
  } catch (error) {
    if (error.code === "CHAT_DELIVERY_UNKNOWN") { request.uncertain = true; saveComposer(); }
    showNotice(error.message + " 草稿已保留。");
    if (error.code === "FOCUS_CHANGED" || error.code === "MODEL_UNAVAILABLE") await refresh();
  }
  finally { sending = false; renderComposer(); }
});
ui.stop.onclick = async () => { ui.stop.disabled = true; try { await post("/api/chat/abort", {}); } catch (error) { showNotice(error.message); } finally { ui.stop.disabled = false; } };
ui["cancel-correction"].onclick = () => { if (waitForComposerSend()) return; correction = null; pendingSubmission = null; saveComposer(); renderComposer(); };
ui["restore-draft"].onclick = restoreComposerDraft;
ui["new-submission"].onclick = () => {
  if (!pendingSubmission?.uncertain || sending || composerOwner !== (state.focus ?? null)) return;
  pendingSubmission = null; changedComposer(); ui.prompt.focus();
  showNotice("已保留文字，点击发送将开始一次新的请求。");
};
ui["message-edits-return"].onclick = () => { const record = messageEdits.get(editingMessageId) || messageEdits.values().next().value; if (record) correctMessage({ id: record.id, text: record.original, at: record.at }); };
ui["notice-close"].onclick = dismissNotice;
ui["notice-action"].onclick = openVoiceHelp;
ui["voice-help-toggle"].onclick = () => voiceHelpOpen ? closeVoiceHelp() : openVoiceHelp();
ui["voice-help-close"].onclick = closeVoiceHelp;
ui["voice-recheck"].onclick = () => void voiceStatus({ manual: true });
ui["voice-help"].addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); closeVoiceHelp(); } });
ui["voice-button"].onclick = () => { if (voice.phase === "recording" || voice.stopFailed) void stopVoice(); else if (voice.phase === "idle") void startVoice(); };
ui["voice-cancel"].onclick = () => void cancelVoice();
ui["insert-transcript"].onclick = () => { const combined = combineTranscript(ui.prompt.value, voice.pendingText); if (combined.length > 24000) { showNotice("输入框长度不足，请先整理现有文字再插入转写。"); return; } ui.prompt.value = combined; voice.pendingText = ""; changedComposer(); ui.prompt.focus(); };
ui["discard-transcript"].onclick = () => { voice.pendingText = ""; saveComposer(); renderComposer(); };
window.addEventListener("pagehide", () => { if (composerDirty) saveComposer(); if (voice.recordingId && ["starting", "recording", "transcribing"].includes(voice.phase)) void fetch("/api/voice/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recordingId: voice.recordingId }), keepalive: true }).catch(() => {}); });
void loadSkills(); void voiceStatus(); void refresh();
