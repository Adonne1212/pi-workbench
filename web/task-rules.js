// The desk and the scheduler use the same order, including ties within a millisecond.
export function compareExecutionOrder(a, b) {
  const running = Number(b.status === "running") - Number(a.status === "running");
  return running || (b.priority ?? 0) - (a.priority ?? 0)
    || (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id);
}

// A file can be declared as a path alone or explicitly as “文件：relative/path”.
export function missingDeliverableFiles(task) {
  const normalize = path => path.replaceAll("\\", "/").replace(/^\.\//, "");
  const cwd = normalize(task.workspace?.cwd || "").replace(/\/$/, "");
  const names = new Set();
  for (const line of task.deliverables || []) {
    const explicit = /^文件\s*[:：]\s*(.+)$/u.exec(line.trim());
    const path = explicit?.[1] ?? line.trim();
    if (explicit || /^(?:[^\s<>:"|?*]+[\\/])*[^\s<>:"|?*\\/]+\.[\p{L}\d]{1,12}$/u.test(path))
      names.add(normalize(path));
  }
  const absolute = path => /^(?:\/|[A-Za-z]:\/)/.test(path) ? path : cwd + "/" + path;
  const saved = new Set((task.report?.artifacts || []).flatMap((path, i) =>
    task.report.artifactStates?.[i] === "saved" ? [absolute(normalize(path))] : []));
  return [...names].filter(name => !saved.has(absolute(name)));
}

export function needsReviewReason(task) {
  const report = task.report;
  if (!report) return false;
  return Object.keys(report.artifactWarnings ?? {}).length > 0 || missingDeliverableFiles(task).length > 0 || reviewRows(task.acceptance || [], report.reportedChecks || []).some(row => row.status !== "PASS")
    || (report.artifacts || []).some((_, index) => !["saved", "directory", "external"].includes(report.artifactStates?.[index]))
    || (task.checks || []).some(command => !(task.evidence || []).some(item =>
      !item.superseded && item.runId === task.run?.id && item.command === command && item.passed !== false))
    || Boolean(report.limitations?.length);
}

export function criterionId(index) { return "AC-" + String(index + 1).padStart(2, "0"); }

export function reviewRows(criteria, claims) {
  const grouped = new Map();
  for (const claim of claims) {
    if (!grouped.has(claim.id)) grouped.set(claim.id, []);
    grouped.get(claim.id).push(claim);
  }
  const rows = criteria.map((criterion, index) => {
    const id = criterionId(index), matches = grouped.get(id) || [];
    grouped.delete(id);
    return { id, criterion, status: !matches.length ? "missing" : matches.length > 1 ? "duplicate" : matches[0].status, matches };
  });
  for (const [id, matches] of grouped) rows.push({ id, status: "unknown", matches });
  return rows;
}

export function splitLines(value) {
  return String(value ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
export function currentReport(task) {
  if (!task?.report || ["queued", "running"].includes(task.status)) return null;
  return task.report;
}
export function changesRequested(task) {
  return task?.status === "ready" && currentReport(task)?.reviewStatus === "changes_requested";
}

export function reportReviewLabel(task, report = currentReport(task)) {
  const current = report === currentReport(task);
  if (report?.reviewStatus === "accepted" || (current && task.accepted)) return "已通过人工审核";
  if (report?.reviewStatus === "changes_requested") return "已要求修改";
  if (current && task.status === "ready") return "待人工审核";
  if (current && task.status === "blocked") return "执行受阻";
  if (current && task.status === "decision") return "待决定";
  return "无人工通过记录";
}

export function fieldsFromTask(task, directory = "") {
  const lines = value => Array.isArray(value) ? value.join("\n") : "";
  return {
    title: task?.title ?? "", objective: task?.objective ?? "",
    directory: task?.workspace?.root || task?.workspace?.cwd || directory,
    mode: task?.mode === "write" ? "write" : "read",
    acceptance: lines(task?.acceptance), checks: lines(task?.checks), steps: lines(task?.steps),
    constraints: lines(task?.constraints), deliverables: lines(task?.deliverables),
    sourceIds: (task?.sources ?? []).map(source => source.id),
    unresolved: lines(task?.unresolved), selectedSkills: [...(task?.selectedSkills ?? [])],
  };
}
export function draftPayload(fields, original) {
  // Pi may supply a multiline item. Editing another field must not split
  // that item into multiple commands, criteria or steps.
  const items = key => {
    const saved = original?.[key];
    return Array.isArray(saved) && saved.join("\n") === fields[key] ? [...saved] : splitLines(fields[key]);
  };
  return {
    title: String(fields.title ?? "").trim(), objective: String(fields.objective ?? "").trim(),
    directory: String(fields.directory ?? "").trim(), mode: fields.mode === "write" ? "write" : "read",
    acceptance: items("acceptance"), checks: items("checks"), steps: items("steps"),
    constraints: items("constraints"), deliverables: items("deliverables"),
    ...(fields.sourceIds ? { sourceIds: [...fields.sourceIds] } : {}),
    unresolved: items("unresolved"), selectedSkills: [...(fields.selectedSkills ?? [])],
  };
}
export function missingDraftFields(fields, original) {
  const draft = draftPayload(fields, original), missing = [];
  for (const [key, label] of [["title", "任务名称"], ["objective", "目标"], ["directory", "工作目录"]]) {
    if (!draft[key]) missing.push("补充" + label);
  }
  for (const [key, label] of [["deliverables", "交付内容"], ["steps", "执行步骤"], ["acceptance", "验收条件"]]) {
    if (!draft[key].length) missing.push("补充" + label);
  }
  for (const [key, label, limit] of [["acceptance", "验收条件", 1000], ["checks", "检查命令", 1000], ["steps", "执行步骤", 1600], ["constraints", "范围与停止条件", 1200], ["deliverables", "交付内容", 1000], ["unresolved", "待讨论问题", 1000]]) {
    if (draft[key].length > 12) missing.push(label + "最多 12 项");
    if (draft[key].some(item => item.length > limit)) missing.push(label + "每项最多 " + limit + " 字符");
  }
  if (draft.selectedSkills.length > 3) missing.push("最多选择 3 个已有技能");
  if (draft.unresolved.length) missing.push("解决尚待讨论的问题");
  if (draft.mode === "read" && draft.checks.length) missing.push("只读任务不运行命令，请调整检查方式或任务权限");
  return missing;
}

const attentionOrder = ["blocked", "interrupted", "decision", "ready", "draft", "paused"];
export const stopHeld = task => Boolean(task.run?.stopUnconfirmed);
export const needsAttention = task => stopHeld(task) || attentionOrder.includes(task.status);

const recent = (a,b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id);
const attentionRank = t => stopHeld(t) ? -1 : attentionOrder.indexOf(t.status);
export function compareAttention(a,b) {
  return attentionRank(a)-attentionRank(b) || (b.priority || 0)-(a.priority || 0) || recent(a,b);
}
function cue(task, queue, waitReason) {
  if (stopHeld(task)) return "先核实进程是否已停止，队列暂不派发";
  if (task.branchBlocked) return "选择继续工作的目录或分支";
  const report = currentReport(task);
  switch (task.status) {
    case "queued": return "全局队列第 " + queue.get(task.id) + " 位" + (waitReason ? " · " + waitReason : "");
    case "running": return task.stopping ? "正在暂停，等待执行器退出" :
      ({"Starting Pi worker.":"正在启动执行器","Preparing the project workspace.":"正在准备工作目录"})[task.activity] || task.activity || "正在执行";
    case "decision": return report?.next || "查看需要你决定的问题";
    case "blocked": return report?.blockReason === "workspace_changed" ? "核对工作目录与登记时的变化" :
      report?.next || report?.summary || "查看阻塞原因";
    case "interrupted": return "核对已保存的工作，再决定是否继续";
    case "ready": {
      if (changesRequested(task)) return "已要求修改，请继续执行后再审核";
      const warning = Object.keys(report?.artifactWarnings ?? {})[0];
      if (warning !== undefined) return "核对文件 · " + report.artifacts[warning] + " · " + report.artifactWarnings[warning];
      const missing = missingDeliverableFiles(task);
      if (missing.length) return "核对未留存的交付文件 · " + missing[0];
      return needsReviewReason(task) ? "核对验收缺项与限制，例外通过需说明理由" : "审核本轮成果和验收证据";
    }
    case "draft": return task.unresolved?.[0] || missingDraftFields(fieldsFromTask(task))[0] || "核对简报，决定是否发布";
    case "paused": return "已暂停，可检查进度后继续";
    case "done": return report?.summary || "查看已确认的成果";
    default: return "";
  }
}

// Keep the dispatcher order global even when only one project is visible.
// Attention order is for reading only. It never changes execution priority.
export function deskPlan(tasks, projects = [], selected = "", {dispatch, modelHealth, modelKey} = {}) {
  const visible = tasks.filter(t => !t.hidden || stopHeld(t));
  const needs = visible.filter(needsAttention).sort(compareAttention);
  const active = visible.filter(t => !stopHeld(t) && ["running","queued"].includes(t.status)).sort(compareExecutionOrder);
  const done = visible.filter(t => !stopHeld(t) && t.status === "done").sort(recent);
  const queue = new Map(active.filter(t => t.status === "queued").map((t,i) => [t.id,i+1]));
  const held = needs.find(stopHeld);
  const target = active.find(t => t.status === "queued")?.queuedModel;
  const waitReason = held ? "等待停止确认" : dispatch?.paused ? "全局派发已暂停" :
    target && target !== modelKey ? "队首等待原模型 " + target + "，可暂停后重新选择" :
    modelKey === null ? "等待选择模型" :
    modelHealth === "unavailable" ? "等待模型服务恢复" : "";
  const hints = new Map(visible.map(t => [t.id, String(cue(t,queue,waitReason)).replace(/\s+/gu," ").trim().slice(0,180)]));
  const byId = new Map(projects.map(p => [p.id,p]));
  const groups = new Map();
  for (const task of [...needs,...active,...done]) {
    const project = byId.get(task.projectId);
    const key = project ? "project:" + project.id : "root:" + (task.workspace?.projectRoot || task.workspace?.cwd || "");
    if (!groups.has(key)) groups.set(key, {project, lead:task, waiting:0, active:0, done:0});
    const group = groups.get(key);
    if (needsAttention(task)) group.waiting++;
    else if (task.status === "done") group.done++;
    else { group.active++; group.execution ??= task; }
  }
  const matches = t => !selected || t.projectId === selected;
  return { queue, waitReason, needs:needs.filter(matches), active:active.filter(matches), done:done.filter(matches),
    outside:needs.filter(t => !matches(t)).length, held, hints, groups:[...groups.values()] };
}
