import { isTaskHidden } from "./store.mjs";
import { isBranchBlock } from "./workspace.mjs";
import { currentReport, reportReviewLabel, deskPlan, stopHeld } from "./web/task-rules.js";

const pageSize = 20;
const preview = text => typeof text === "string" && text ? text.slice(0, 240) : undefined;

export function overview(task) {
  const report = currentReport(task);
  return {
    id:task.id, title:task.title, status:task.status, priority:task.priority,
    directory:task.workspace.cwd, branch:task.workspace.branch, access:task.mode,
    updatedAt:task.updatedAt, revision:task.revision ?? 1,
    activity:preview(task.activity), next:preview(report?.next),
    stopUnconfirmed:stopHeld(task) || undefined, hidden:isTaskHidden(task) || undefined,
    review:report ? reportReviewLabel(task) : undefined, acceptedAt:task.accepted?.at,
  };
}

// The workbench has one queue. Compute its ordering before narrowing which
// tasks to disclose. A project's member directories do not imply dependencies.
export function taskRecall(store, state, focus) {
  const projects = store.projects.list();
  const owners = new Map(projects.flatMap(p => p.roots.map(root => [root.identity, p])));
  const tasks = Object.values(state.tasks).map(t => ({
    ...t, workspace:{...t.workspace,projectRoot:t.workspace.root}, projectId:owners.get(t.workspace.project)?.id, hidden:isTaskHidden(t),
    stopping:t.status === "running" && Boolean(t.run?.stopRequested), branchBlocked:isBranchBlock(t),
  }));
  const plan = deskPlan(tasks, projects, "", state);
  const target = focus && Object.hasOwn(state.tasks,focus) ? state.tasks[focus] : null;
  const workspace = target?.workspace.project;
  function projectContext(project) {
    if (!project) return;
    return { id:project.id, name:project.name, goal:project.goal, decisions:store.decisions.context(project.id) };
  }
  function brief(task) {
    const report = currentReport(task);
    const review = task.status === "ready" || task.status === "decision";
    return { ...overview(task), projectId:task.projectId, projectName:owners.get(task.workspace.project)?.name,
      attention:plan.hints.get(task.id), result:review ? preview(report?.summary) : undefined,
      reportedAt:report?.at, runId:task.run?.id };
  }
  function discussion(prompt = "") {
    // An unambiguous project mention is a lookup hint only. Don't inject
    // its records or rebind the user's active task based on text matching.
    const mentioned = projects.filter(p => {
      const name = p.name.toLowerCase();
      if (name.length < 2) return false;
      const text = prompt.toLowerCase();
      const word = char => /[a-z0-9_]/.test(char ?? "");
      for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name,i+1)) {
        if (!(word(name[0]) && word(text[i-1])) && !(word(name.at(-1)) && word(text[i+name.length]))) return true;
      }
      return false;
    });
    if (mentioned.length === 1 && mentioned[0] !== owners.get(workspace)) {
      const {id,name} = mentioned[0];
      return { focused:null, active:[], lookup:{id,name} };
    }
    return {
      focused:target ? brief(tasks.find(t => t.id === target.id)) : null,
      project:projectContext(owners.get(workspace)),
      active:plan.active.filter(t => t.workspace.project === workspace && t.id !== focus).slice(0,8).map(brief),
    };
  }
  function find({query, projectId, allProjects=false, offset=0} = {}) {
    if (projectId && allProjects) throw Error("请选择一个项目或全部项目。");
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error("无效的任务列表位置。");
    const project = projects.find(p => p.id === projectId);
    if (projectId && !project) throw Error("项目已变化，请先按名称查找。");
    const needle = query?.trim().toLowerCase() || "";
    const matches = value => value?.toLowerCase().includes(needle);
    const inScope = t => project ? t.projectId === project.id : allProjects || !workspace || t.workspace.project === workspace;
    const matching = t => inScope(t) && (!needle || [t.title,t.id,t.workspace.cwd,t.workspace.root,
      owners.get(t.workspace.project)?.name,t.objective].some(matches));
    const needs = plan.needs.filter(matching), active = plan.active.filter(matching), done = plan.done.filter(matching);
    const visible = [...needs,...active,...done];
    const candidates = project ? [] : projects.filter(p => (allProjects || !workspace || p === owners.get(workspace)) &&
      (!needle || matches(p.name) || matches(p.id)));
    const page = rows => rows.slice(offset,offset + pageSize);
    return {
      focus, scope:project ? "project" : allProjects || !workspace ? "all" : "workspace",
      project:projectContext(project), projects:page(candidates).map(({id,name}) => ({id,name})),
      total:visible.length, projectCount:candidates.length,
      counts:{needsAttention:needs.length,active:active.length,done:done.length},
      nextOffset:offset + pageSize < Math.max(visible.length,candidates.length) ? offset + pageSize : null,
      tasks:page(visible).map(brief),
    };
  }
  return { discussion, find };
}
