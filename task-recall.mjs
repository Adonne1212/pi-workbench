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
    activity:task.status === "queued" ? undefined : preview(task.activity), next:preview(report?.next),
    stopUnconfirmed:stopHeld(task) || undefined, hidden:isTaskHidden(task) || undefined,
    review:report ? reportReviewLabel(task) : undefined, acceptedAt:task.accepted?.at,
  };
}

// The workbench has one queue. Compute its ordering before narrowing which
// tasks to disclose. A project's member directories do not imply dependencies.
export function taskRecall(store, state, focus, modelHealth) {
  const projects = store.projects.list();
  const owners = new Map(projects.flatMap(p => p.roots.map(root => [root.identity, p])));
  const tasks = Object.values(state.tasks).map(t => ({
    ...t, workspace:{...t.workspace,projectRoot:t.workspace.root}, projectId:owners.get(t.workspace.project)?.id, hidden:isTaskHidden(t),
    stopping:t.status === "running" && Boolean(t.run?.stopRequested), branchBlocked:isBranchBlock(t),
  }));
  const plan = deskPlan(tasks, projects, "", {dispatch:state.dispatch, modelHealth});
  const target = focus && Object.hasOwn(state.tasks,focus) ? state.tasks[focus] : null;
  const workspace = target?.workspace.project;
  function projectContext(project) {
    if (!project) return;
    return { id:project.id, name:project.name, goal:project.goal, decisions:store.decisions.context(project.id) };
  }
  // Section queries carry the desk's next step, not full project decisions or report previews.
  function deskFields(task, compact=false) {
    return { projectId:task.projectId, projectName:owners.get(task.workspace.project)?.name,
      globalPosition:plan.queue.get(task.id), attention:compact && task.status === "done" ? undefined : plan.hints.get(task.id) };
  }
  function sectionRow(task) {
    return { id:task.id, title:task.title, status:task.status, directory:task.workspace.cwd,
      updatedAt:task.updatedAt, review:currentReport(task) ? reportReviewLabel(task) : undefined, ...deskFields(task,true) };
  }
  function brief(task) {
    const report = currentReport(task);
    const review = task.status === "ready" || task.status === "decision";
    return { ...overview(task), ...deskFields(task), result:review ? preview(report?.summary) : undefined,
      reportedAt:report?.at, runId:task.status === "queued" ? undefined : task.run?.id };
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
  function find({query, projectId, allProjects=false, offset=0, section} = {}) {
    if (section !== undefined && !["attention","queue","done"].includes(section)) throw Error("无效的案头分区。");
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
    const visible = section === "queue" ? active : section === "attention" ? needs :
      section === "done" ? done : [...needs,...active,...done];
    const queued = active.filter(t => t.status === "queued");
    const candidates = project || section ? [] : projects.filter(p => (allProjects || !workspace || p === owners.get(workspace)) &&
      (!needle || matches(p.name) || matches(p.id)));
    const page = rows => rows.slice(offset,offset + pageSize);
    return {
      focus, scope:project ? "project" : allProjects || !workspace ? "all" : "workspace",
      ...(section ? {section, project:project && {id:project.id,name:project.name}} : {
        project:projectContext(project), projects:page(candidates).map(({id,name}) => ({id,name})),
        projectCount:candidates.length,
      }),
      total:visible.length,
      execution:{running:active.length-queued.length, queued:queued.length,
        globalDispatch:state.dispatch?.paused ? "已暂停" : "已开启",
        waitingFor:plan.waitReason || undefined},
      counts:{needsAttention:needs.length,active:active.length,done:done.length},
      nextOffset:offset + pageSize < Math.max(visible.length,candidates.length) ? offset + pageSize : null,
      tasks:page(visible).map(section ? sectionRow : brief),
    };
  }
  return { discussion, find };
}
