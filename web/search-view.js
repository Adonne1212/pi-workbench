// Search never changes the discussion focus. Opening a task uses its normal
// read-only detail view, where the user can explicitly choose to discuss it.
export function createSearchView({ byId, el, button, post, getState, getProject, openTask, reveal, labels }) {
  const dialog = byId("search-dialog"), field = byId("record-query");
  const status = byId("search-status"), results = byId("search-results");
  let generation = 0, project = "", taskId;
  const placeholder = field.placeholder;
  const date = new Intl.DateTimeFormat("zh-CN", {dateStyle:"medium",timeStyle:"short"});
  function reset() {
    generation++;
    results.replaceChildren();
    status.textContent = "";
  }
  byId("search-open").onclick = () => openSearch(getProject());
  function openSearch(scope, keepQuery = false) {
    reset();
    if (!keepQuery && (taskId || project !== scope)) field.value = "";
    taskId = undefined;
    field.required = true;
    field.placeholder = placeholder;
    byId("search-title").textContent = "查找记录";
    project = scope;
    const name = getState().projects?.find(p => p.id === project)?.name;
    byId("search-scope").textContent = name || "全部项目与全局对话";
    if (!dialog.open) dialog.showModal();
    field.focus();
  }
  byId("search-close").onclick = () => dialog.close();
  dialog.addEventListener("close", reset);
  field.addEventListener("input", reset);

  function group(title, items, branch, request) {
    if (!items.length) return;
    results.append(el("h3", "desk-kicker", title + " · " + items.length));
    for (const hit of items) {
      const row = el("article", "record-hit");
      const task = getState().tasks.find(t => t.id === hit.taskId);
      const kind = hit.runId ? (hit.historical ? "历史运行" : "本轮结果") : hit.origin ? "建稿原话 · 全局讨论" : hit.role ? (hit.role === "user" ? "你" : "Pi") : hit.revision ? "决定 v" + hit.revision : labels[task?.status];
      row.append(el("div", "muted small", [taskId ? null : hit.project || "未分组目录",kind,hit.review,hit.matchCount>1 ? hit.matchCount+" 处命中" : null,date.format(hit.at)].filter(Boolean).join(" · ")));
      if (hit.role) row.append(button("record-link", hit.excerpt, async () => {
        if (branch !== getState().branch) { status.textContent = "对话版本已变化，请重新查找。"; return; }
        status.textContent = "正在定位原文…";
        const current = () => generation === request && dialog.open && branch === getState().branch;
        const show = await reveal(hit.id, current);
        if (!current()) return;
        if (!show) { status.textContent = "无法定位原文，请刷新后再试。"; return; }
        dialog.close();
        show();
      }));
      else if (hit.runId) {
        const link = el("a","record-link",hit.excerpt + " ↗");
        link.href = "/api/tasks/" + encodeURIComponent(hit.taskId) + "/reports/" + encodeURIComponent(hit.runId)
          + "/open#find=" + encodeURIComponent(field.value.trim());
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        row.append(link);
      } else if (hit.revision) {
        row.append(el("p", "", hit.excerpt), el("p", "muted small", hit.reason));
      } else if (task?.title !== hit.excerpt) row.append(el("p","",hit.excerpt));
      if (task) row.append(button("text-button", task.title + " ↗", () => {
        dialog.close();
        openTask(task);
      }));
      results.append(row);
    }
  }
  async function search() {
    reset();
    const request = generation, query = field.value.trim();
    if (!taskId && !query) { field.focus(); return; }
    status.textContent = "正在查找…";
    try {
      const data = await post("/api/search", { query, project, taskId, branch:getState().branch });
      if (request !== generation) return;
      if (data.branch !== getState().branch) throw Error("对话版本已变化，请重新查找。");
      group("任务", data.tasks, data.branch, request);
      group("成果正文", data.reports ?? [], data.branch, request);
      group("有效决定", data.decisions, data.branch, request);
      group("当前版本的对话", data.messages, data.branch, request);
      if (taskId) {
        status.textContent = data.messages.length ? "最多显示最近 20 条。点片段查看原文，不切换讨论任务。"
          : query ? "没有匹配的讨论。清空关键词后查找最近记录。" : "当前版本没有能确认属于这项任务的讨论。可按关键词查找早期记录。";
        if (!data.messages.length) results.append(button("text-button", "去全部记录查找", () => openSearch("", true)));
      } else status.textContent = results.children.length ? "每类最多显示最近 20 条。点成果或对话片段查看原文。" : "没有匹配记录，试试更短的关键词。";
    } catch (error) {
      if (request === generation) status.textContent = error.message;
    }
  }
  byId("search-form").onsubmit = event => { event.preventDefault(); return search(); };
  return function reviewDiscussion(task, origin) {
    reset();
    project = "";
    taskId = task.id;
    field.value = "";
    field.required = false;
    field.placeholder = "输入关键词筛选这项任务的讨论";
    byId("search-title").textContent = "回看讨论";
    byId("search-scope").textContent = origin + " · " + task.title;
    dialog.showModal();
    byId("search-close").focus();
    return search();
  };
}
