import { readEarlier } from "./chat-history.mjs";
import { isTaskHidden } from "./store.mjs";

const limit = 20;
function snippet(text, query) {
  if (typeof text !== "string" || !text) return;
  const at = text.toLowerCase().indexOf(query);
  if (at < 0) return;
  const start = Math.max(0, at - 52), end = at + query.length + 90;
  return (start ? "…" : "") + text.slice(start, end).replace(/\s+/gu, " ") + (end < text.length ? "…" : "");
}

// Walk the selected branch newest first. A page may split a user/assistant
// turn, so resolve its receipt only after reaching the originating user.
async function* matchingTurns(chat, query) {
  let page = [...chat.messages.values()];
  let more = chat.sessionFile && (page.length >= chat.accumulator.limit || chat.accumulator.compacted);
  let hits = [];
  while (page.length) {
    for (let i = page.length - 1; i >= 0; i--) {
      const message = page[i];
      const excerpt = snippet(message.text, query);
      if (excerpt && hits.length < limit) hits.push({id:message.id, role:message.role, at:message.at, excerpt});
      if (message.role === "user" && hits.length) {
        yield { hits, user:message };
        hits = [];
      }
    }
    if (!more) break;
    const older = await readEarlier(chat, page[0].id);
    page = older.messages;
    more = older.more;
  }
  if (hits.length) yield { hits };
}

export async function searchRecords(store, chat, input) {
  const query = typeof input.query === "string" && input.query.trim().toLowerCase();
  if (!query || query.length > 100 || typeof input.project !== "string")
    throw Object.assign(Error("请输入 1 至 100 个字符。"), {status:400});
  const projects = store.projects.list();
  const selected = projects.find(p => p.id === input.project);
  if (input.project && !selected) throw Object.assign(Error("项目已变化，请重新选择。"), {status:409});
  const owners = new Map(projects.flatMap(p => p.roots.map(root => [root.identity, p])));
  const { tasks } = store.read();
  const results = { branch:chat.branch, tasks:[], decisions:[], messages:[] };
  const taskLink = (id, workspace) => {
    const task = tasks[id];
    return task && task.workspace.project === workspace && !isTaskHidden(task) ? task.id : null;
  };
  for (const task of Object.values(tasks).sort((a,b) => b.updatedAt - a.updatedAt)) {
    if (isTaskHidden(task)) continue;
    const project = owners.get(task.workspace.project);
    if (selected && selected !== project) continue;
    const excerpt = [task.title, task.objective, task.report?.summary, task.report?.next]
      .map(text => snippet(text,query)).find(Boolean);
    if (excerpt) results.tasks.push({taskId:task.id, project:project?.name, excerpt, at:task.updatedAt});
    if (results.tasks.length === limit) break;
  }
  for (const project of selected ? [selected] : projects) {
    const seen = new Set();
    for (const d of store.decisions.history(project.id)) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      if (d.retired || !snippet(d.statement,query) && !snippet(d.reason,query)) continue;
      const source = tasks[d.source?.id];
      results.decisions.push({project:project.name, revision:d.revision, at:d.recorded,
        excerpt:d.statement, reason:d.reason, taskId:source && owners.get(source.workspace.project) === project &&
          !isTaskHidden(source) ? source.id : null});
    }
  }
  results.decisions.sort((a,b) => b.at - a.at).splice(limit);
  for await (const {user,hits} of matchingTurns(chat, query)) {
    const workspace = user && chat.receipts.projectOf(user,chat.sessionFile);
    const project = owners.get(workspace);
    if (selected && selected !== project) continue;
    const taskId = user && taskLink(chat.receipts.focusOf(user,chat.sessionFile),workspace);
    for (const hit of hits) {
      results.messages.push({...hit, project:project?.name || (workspace ? "未分组目录" : "全局或早期对话"), taskId});
      if (results.messages.length === limit) return results;
    }
  }
  return results;
}
