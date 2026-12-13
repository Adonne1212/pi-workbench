import { reportPassages } from "./web/report-search.js";
import { reportContent } from "./artifacts.mjs";
import { userText } from "./rpc-stream.mjs";
import { readEarlier } from "./chat-history.mjs";
import { isTaskHidden } from "./store.mjs";
import { currentReport } from "./web/task-rules.js";

const limit = 20;
function snippet(text, query) {
  if (typeof text !== "string" || !text) return;
  const at = text.toLowerCase().indexOf(query);
  if (at < 0) return;
  const start = Math.max(0, at - 52), end = at + query.length + 90;
  return (start ? "…" : "") + text.slice(start, end).replace(/\s+/gu, " ") + (end < text.length ? "…" : "");
}

// Both the web search and Pi recall follow the same reference. A global
// creation request links only the user's text, never the rest of the turn.
function discussionHits(task, tasks, receipts, session, user, hits) {
  if (!user) return [];
  if (receipts.discussionOf(user,session,tasks).taskId === task.id) return hits;
  const origin = task.draftOrigin;
  if (!origin?.request || origin.id !== user.id || origin.project !== task.workspace.project ||
      receipts.globalRequest(user,session) !== origin.request) return [];
  return hits.filter(hit => hit.id === user.id).map(hit => ({...hit,origin:true}));
}

function boundTask(tasks, binding) {
  const task = binding && tasks[binding.id];
  if (!task || !binding.project || task.workspace.project !== binding.project || isTaskHidden(task))
    throw new Error("请先在当前任务中发起讨论，任务变更后请重新选择。");
  return task;
}

// Filter tasks before reading stored text. Sort metadata first so that a
// frequently edited task cannot displace a more recent result elsewhere.
function reportMatches(store, tasks, query, maximum, offset) {
  const runs = [];
  for (const task of tasks) {
    // Count every intervening version, even when the query does not match it.
    let runsAgo = currentReport(task) ? 0 : 1;
    for (const report of [task.report,...(task.reportHistory ?? []).slice().reverse()]) {
      if (!report) continue;
      if (report.runId) runs.push({task,report,runsAgo});
      runsAgo++;
    }
  }
  const matches = [];
  for (const {task,report,runsAgo} of runs.sort((a,b)=>b.report.at-a.report.at)) {
    const passages = reportPassages(reportContent(store,task.id,report),query,offset);
    if (!passages) continue;
    matches.push({taskId:task.id,runId:report.runId,at:report.at,runsAgo,...passages,
      historical:report !== currentReport(task),outcome:report.outcome});
    if (matches.length === maximum) break;
  }
  return matches;
}

export function recallResults(store, binding, keyword, offset=0) {
  if (!Number.isSafeInteger(offset) || offset<0) throw new Error("结果片段位置无效。");
  const task = boundTask(store.read().tasks,binding);
  const query = keyword?.trim();
  if (!query) throw new Error("请提供要在结果正文中查找的关键词。");
  const reports = reportMatches(store,[task],query,9,offset);
  return {taskId:task.id,reports:reports.slice(0,8),more:reports.length>8};
}

// The extension already has the active branch in memory. Walk backwards
// from the previous turn, ignoring summaries, tool output and hidden reasoning.
export function recallDiscussion(branch, receipts, session, tasks, binding, keyword = "") {
  const task = boundTask(tasks,binding);
  const query = keyword.trim().toLowerCase();
  const messages = [];
  const start = branch.findLastIndex(e => e.type === "message" && e.message.role === "user");
  let hits = [];
  const max = 8;
  for (let i = start - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = userText(m);
    const id = m.role + ":" + m.timestamp;
    const excerpt = snippet(text, query);
    if (excerpt && Number.isFinite(m.timestamp) && m.stopReason !== "error" && m.stopReason !== "aborted") {
      if (hits.length > max) hits.shift();
      hits.push({id, role:m.role, at:m.timestamp, excerpt});
    }
    if (m.role !== "user") continue;
    if (hits.length && Number.isFinite(m.timestamp)) {
      messages.push(...discussionHits(task,tasks,receipts,session,{id,text},hits).reverse());
      if (messages.length > max) break;
    }
    hits = [];
  }
  return {taskId:task.id, messages:messages.slice(0,max), more:messages.length > max};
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

async function taskDiscussion(store, chat, taskId, query) {
  const {tasks} = store.read();
  const task = tasks[taskId];
  const unavailable = () => Object.assign(Error("任务归属已变化，请重新打开任务。"), {status:409});
  if (!Object.hasOwn(tasks,taskId) || isTaskHidden(task)) throw unavailable();
  const results = {branch:chat.branch, tasks:[], decisions:[], messages:[]};
  for await (const {user,hits} of matchingTurns(chat,query)) {
    const selected = discussionHits(task,tasks,chat.receipts,chat.sessionFile,user,hits);
    // Recent turns first, but keep each question ahead of its replies.
    results.messages.push(...selected.slice(0,limit-results.messages.length).reverse());
    if (results.messages.length === limit) break;
  }
  const current = store.read().tasks[taskId];
  if (!current || isTaskHidden(current) || task.workspace.project !== current.workspace.project) throw unavailable();
  return results;
}

export async function searchRecords(store, chat, input) {
  const query = typeof input.query === "string" && input.query.trim().toLowerCase();
  if (input.taskId !== undefined) {
    if (typeof input.taskId !== "string" || !input.taskId || input.project !== "" ||
        typeof query !== "string" || query.length > 100)
      throw Object.assign(Error("请选择一项任务，关键词最多 100 个字符。"), {status:400});
    return taskDiscussion(store,chat,input.taskId,query);
  }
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
  const visible = Object.values(tasks).filter(task =>
    !isTaskHidden(task) && (!selected || owners.get(task.workspace.project) === selected));
  results.reports = reportMatches(store,visible,input.query.trim(),limit).map(hit=>({
    ...hit,project:owners.get(tasks[hit.taskId].workspace.project)?.name
  }));
  for (const task of visible.sort((a,b) => b.updatedAt - a.updatedAt)) {
    const project = owners.get(task.workspace.project);
    const report = currentReport(task);
    const excerpt = [task.title, task.objective, report?.runId ? undefined : report?.summary, report?.next]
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
