export function createDecisionView({el, button, disclosure, date, post, refresh, openTask, byId}) {
  let editing, cached;
  const dialog = byId("decision-dialog"), statement = byId("decision-statement");
  const reason = byId("decision-reason"), source = byId("decision-source");
  const error = byId("decision-error"), save = byId("decision-save");

  function edit(project, tasks, entry, retired = false) {
    editing = { project:project.id, projectRevision:project.revision, id:entry?.id,
      revision:entry?.revision ?? 0, retired, request:crypto.randomUUID() };
    byId("decision-title").textContent = (retired ? "作废决定" : entry ? "更正决定" : "记录决定") + " · " + project.name;
    statement.value = entry?.statement || "";
    statement.readOnly = retired;
    reason.value = "";
    reason.placeholder = retired ? "这条决定为何不再适用？" : "为什么这样决定？可注明材料、页码或讨论日期。";
    source.replaceChildren();
    for (const task of [{id:"",title:"个人判断"},...tasks]) {
      const option = el("option","",task.title);
      option.value = task.id;
      source.append(option);
    }
    source.value = tasks.some(t => t.id === entry?.source?.id) ? entry.source.id : "";
    save.textContent = retired ? "确认作废" : entry ? "保存更正" : "保存决定";
    error.hidden = true;
    dialog.showModal();
  }

  byId("decision-cancel").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (save.disabled) event.preventDefault(); });
  byId("decision-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true; byId("decision-cancel").disabled = true;
    try {
      await post("/api/projects/decisions", {...editing, statement:statement.value, reason:reason.value, taskId:source.value || null});
      dialog.close();
      await refresh();
    } catch (problem) {
      error.textContent = problem.message; error.hidden = false;
    } finally { save.disabled = false; byId("decision-cancel").disabled = false; }
  });

  function panel(project, tasks) {
    const box = el("section","decision-list"), list = el("div");
    box.append(el("h3","","项目决定"),button("text-button","＋ 记录决定",()=>edit(project,tasks)),list);
    if (!project.decisionVersion) return box;
    function record(entry) {
      const article = el("article","decision-record");
      article.append(el("strong","",entry.statement),el("p","",entry.reason),
        el("small","muted","第 " + entry.revision + " 版 · " + date(entry.recorded) + (entry.retired ? " · 已作废" : "")));
      if (entry.source) {
        const task = tasks.find(item => item.id === entry.source.id);
        const details = disclosure("依据 · " + entry.source.title,
          el("small","muted","任务版本 " + entry.source.revision + (entry.source.run ? " · 运行 " + entry.source.run : "")),
          el("p","",entry.source.summary));
        if (task) details.append(button("text-button","查看当前任务",()=>openTask(task)));
        article.append(details);
      }
      return article;
    }
    async function load() {
      const key = project.id + ":" + project.decisionVersion;
      try {
        if (cached?.key !== key) {
          const response = await fetch("/api/projects/decisions?project=" + encodeURIComponent(project.id));
          if (!response.ok) throw Error();
          cached = {key, rows:await response.json()};
        }
        const seen = new Set(), history = disclosure("更正与作废记录");
        list.replaceChildren();
        for (const entry of cached.rows) {
          const latest = !seen.has(entry.id);
          seen.add(entry.id);
          const article = record(entry);
          if (!latest || entry.retired) { history.append(article); continue; }
          article.append(button("text-button","更正",()=>edit(project,tasks,entry)),
            button("text-button","作废",()=>edit(project,tasks,entry,true)));
          list.append(article);
        }
        if (history.children.length > 1) list.append(history);
      } catch {
        cached = undefined;
        list.replaceChildren(button("text-button","决定读取失败，重试",load));
      }
    }
    void load();
    return box;
  }
  return {panel};
}
