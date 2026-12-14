import { reportPassages } from "./web/report-search.js";
import { reportContent } from "./artifacts.mjs";
import { userText } from "./rpc-stream.mjs";
import { readEarlier } from "./chat-history.mjs";
import { isTaskHidden } from "./store.mjs";
import { currentReport, reportReviewLabel } from "./web/task-rules.js";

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
function discussionScope(task, tasks, receipts, session, user) {
  if (!user) return;
  if (receipts.discussionOf(user,session,tasks).taskId === task.id) return "task";
  const origin = task.draftOrigin;
  if (!origin?.request || origin.id !== user.id || origin.project !== task.workspace.project ||
      receipts.globalRequest(user,session) !== origin.request) return;
  return "origin";
}

function boundTask(tasks, binding) {
  const task = binding && tasks[binding.id];
  if (!task || !binding.project || task.workspace.project !== binding.project || isTaskHidden(task))
    throw new Error("请先在当前任务中发起讨论，任务变更后请重新选择。");
  return task;
}

// Filter tasks before reading stored text. Sort metadata first so that a
// frequently edited task cannot displace a more recent result elsewhere.
function reportMatches(store, tasks, query, maximum, offset, {cursor,runId}={}) {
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
  runs.sort((a,b)=>b.report.at-a.report.at);
  if (cursor !== undefined && runId !== undefined) throw new Error("请选择继续翻页或查看指定版本。");
  const anchor = cursor ?? runId;
  const start = anchor === undefined ? 0 : runs.findIndex(item=>item.report.runId===anchor);
  if (start < 0) throw new Error("本任务中找不到该运行版本，请重新查询。");
  const matches = [];
  for (let i=start; i<runs.length; i++) {
    const {task,report,runsAgo} = runs[i];
    if (runId !== undefined && i !== start) break;
    const passages = reportPassages(reportContent(store,task.id,report),query,offset);
    if (!passages) continue;
    matches.push({taskId:task.id,runId:report.runId,at:report.at,runsAgo,...passages,
      historical:report !== currentReport(task),review:reportReviewLabel(task,report)});
    if (matches.length === maximum) break;
  }
  return matches;
}

// Report history is append-only. The current report keeps its ordinal when
// reserve() archives it, even if a newer result arrives between tool calls.
const pageSize = 8;
export function recallResults(store, binding, keyword, cursor) {
  const task = boundTask(store.read().tasks,binding);
  const query = keyword?.trim();
  if (!query) throw new Error("请提供要在结果正文中查找的关键词。");
  const versions = [...(task.reportHistory ?? []), task.report];
  let offset = 0, anchor;
  if (cursor !== undefined) {
    const match = typeof cursor === "string" && /^([^:]+):([1-9]\d*):(0|[1-9]\d*):(.+)$/su.exec(cursor);
    const report = match && versions[Number(match[2])-1];
    if (!report?.runId || match[1] !== task.id || match[4] !== query || !Number.isSafeInteger(Number(match[3])))
      throw new Error("请用原任务和相同关键词续查，或重新查询成果。");
    offset = Number(match[3]);
    anchor = offset ? {runId:report.runId} : {cursor:report.runId};
  }
  const reports = reportMatches(store,[task],query,pageSize+1,offset,anchor);
  const resume = (hit,position) => {
    const ordinal = versions.findIndex(report => report?.runId === hit.runId) + 1;
    return [task.id,ordinal,position,query].join(":");
  };
  const nextCursor = reports[pageSize] && resume(reports[pageSize],0);
  const page = reports.slice(0,pageSize).map(hit => {
    const {taskId,runId,runsAgo,historical,nextPassage,...content} = hit;
    return {...content, version:runsAgo===0 ? "本轮" : runsAgo===1 ? "上一轮" : runsAgo+" 轮前",
      ...(nextPassage && {nextPassage:resume(hit,nextPassage)})};
  });
  const coverage=page.some(report=>report.omittedChars>0)
    ? "仅返回关键词片段。omittedChars 是未展示的正文长度。不能断言其余部分一致或没有其他差异。" : undefined;
  return {taskId:task.id,coverage,reports:page,more:!!nextCursor,nextCursor};
}

// Newest turns first, but read each turn forward so a long answer can
// continue on the next page without losing the first part of the turn.
export function recallDiscussion(branch, receipts, session, tasks, binding, keyword = "", cursor) {
  const task = boundTask(tasks,binding);
  const query = keyword.trim().toLowerCase();
  const messages = [];
  let end = branch.findLastIndex(e => e.type === "message" && e.message.role === "user");
  for (let i=end-1; i>=0; i--) {
    const entry=branch[i];
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const stop=end;
    end=i;
    if (!Number.isFinite(entry.message.timestamp)) continue;
    const user={id:"user:"+entry.message.timestamp,text:userText(entry.message)};
    const scope=discussionScope(task,tasks,receipts,session,user);
    if (!scope) continue;
    for (let j=i; j<(scope==="origin" ? i+1 : stop); j++) {
      if (branch[j].type !== "message") continue;
      const m=branch[j].message;
      if (j!==i && m.role!=="assistant") continue;
      if (!Number.isFinite(m.timestamp) || m.stopReason==="error" || m.stopReason==="aborted") continue;
      const id=m.role+":"+m.timestamp;
      const position=branch[j].id ?? id;
      if (cursor!==undefined && position!==cursor) continue;
      const excerpt=snippet(j===i ? user.text : userText(m),query);
      if (!excerpt) continue;
      cursor=undefined;
      if (messages.length===pageSize) return {taskId:task.id,messages,more:true,nextCursor:position};
      messages.push({id,role:m.role,at:m.timestamp,excerpt,...(scope==="origin" && {origin:true})});
    }
  }
  if (cursor!==undefined) throw new Error("当前任务或对话版本中找不到续查位置，请重新查询。");
  return {taskId:task.id,messages,more:false};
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
    const scope = discussionScope(task,tasks,chat.receipts,chat.sessionFile,user);
    if (!scope) continue;
    const selected = scope === "task" ? hits : hits.filter(hit=>hit.id===user.id).map(hit=>({...hit,origin:true}));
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
