// Search never changes the discussion focus. Opening a task uses its normal
// read-only detail view, where the user can explicitly choose to discuss it.
export function createSearchView({ byId, el, button, post, getState, getProject, openTask, reveal, labels }) {
  const dialog = byId("search-dialog"), field = byId("record-query");
  const status = byId("search-status"), results = byId("search-results");
  let generation = 0, project = "";
  const date = new Intl.DateTimeFormat("zh-CN", {dateStyle:"medium",timeStyle:"short"});
  function reset() {
    generation++;
    results.replaceChildren();
    status.textContent = "";
  }
  byId("search-open").onclick = () => {
    reset();
    if (project !== getProject()) field.value = "";
    project = getProject();
    const name = getState().projects?.find(p => p.id === project)?.name;
    byId("search-scope").textContent = name || "全部项目与全局对话";
    dialog.showModal();
    field.focus();
  };
  byId("search-close").onclick = () => dialog.close();
  dialog.addEventListener("close", reset);
  field.addEventListener("input", reset);

  function group(title, items, branch, request) {
    if (!items.length) return;
    results.append(el("h3", "desk-kicker", title + " · " + items.length));
    for (const hit of items) {
      const row = el("article", "record-hit");
      const task = getState().tasks.find(t => t.id === hit.taskId);
      const kind = hit.role ? (hit.role === "user" ? "你" : "Pi") : hit.revision ? "决定 v" + hit.revision : labels[task?.status];
      row.append(el("div", "muted small", [hit.project || "未分组目录",kind,date.format(hit.at)].join(" · ")));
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
      else if (hit.revision) {
        row.append(el("p", "", hit.excerpt), el("p", "muted small", hit.reason));
      } else if (task?.title !== hit.excerpt) row.append(el("p","",hit.excerpt));
      if (task) row.append(button("text-button", task.title + " ↗", () => {
        dialog.close();
        openTask(task);
      }));
      results.append(row);
    }
  }
  byId("search-form").onsubmit = async event => {
    event.preventDefault();
    reset();
    const request = generation, query = field.value.trim();
    if (!query) { field.focus(); return; }
    status.textContent = "正在查找…";
    try {
      const data = await post("/api/search", { query, project, branch:getState().branch });
      if (request !== generation) return;
      if (data.branch !== getState().branch) throw Error("对话版本已变化，请重新查找。");
      group("任务", data.tasks, data.branch, request);
      group("有效决定", data.decisions, data.branch, request);
      group("当前版本的对话", data.messages, data.branch, request);
      status.textContent = results.children.length ? "每类最多显示最近 20 条。点对话片段查看原文。" : "没有匹配记录，试试更短的关键词。";
    } catch (error) {
      if (request === generation) status.textContent = error.message;
    }
  };
}
