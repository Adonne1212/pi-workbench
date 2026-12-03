import { criterionId } from "./web/task-rules.js";
import { sourceLabel } from "./paper-sources.mjs";
const outcomes = new Set(["complete", "ready", "decision", "blocked"]);

export function workerReport(text) {
  const reply = String(text ?? "").trim();
  try {
    // Pi sometimes prefaces its final JSON fence with a short human-readable result.
    // Only a complete final fence can be the report; examples inside prose cannot.
    const fences = [...reply.matchAll(/^[ \t]*```([^\s`]*)[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*(?:\r?\n|$)/gm)];
    const fence = fences.at(-1);
    const finalReport = fence && /^(?:json)?$/i.test(fence[1]) && !reply.slice(fence.index + fence[0].length).trim();
    const data = JSON.parse(finalReport ? fence[2] : reply);
    if (outcomes.has(data?.outcome) && typeof data.summary === "string" && data.summary.trim()) {
      return {
        // Completion is a submission for review, never a model-side acceptance.
        outcome: data.outcome === "complete" ? "ready" : data.outcome,
        summary: data.summary.slice(0, 4000),
        next: typeof data.next === "string" ? data.next.slice(0, 1600) : "",
        artifacts: Array.isArray(data.artifacts) ? data.artifacts.filter(item => typeof item === "string")
          .slice(0, 12).map(item => item.slice(0, 500)) : [],
        reportedChecks: Array.isArray(data.checks) ? data.checks.filter(item => item &&
          typeof item.id === "string" && ["PASS", "FAIL", "NOT_RUN"].includes(item.status))
          .slice(0, 12).map(item => ({ id: item.id.slice(0, 120), status: item.status,
            evidence: typeof item.evidence === "string" ? item.evidence.slice(0, 1600) : "" })) : [],
        limitations: Array.isArray(data.limitations) ? data.limitations.filter(item => typeof item === "string")
          .slice(0, 12).map(item => item.slice(0, 1000)) : [],
      };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return {
    outcome: "ready", summary: reply.slice(0, 4000) || "执行器没有返回结果报告。",
    next: "报告格式未通过解析，请查看执行会话并核对实际交付。", artifacts: [],
    reportedChecks: [], limitations: ["执行器未提供可解析的结构化回报，尚未验收。"],
  };
}

export function promptFor(task, cwd, { skills = [] } = {}) {
  const checkpoint = task.resumeCheckpoint;
  const spec = {
    taskId: task.id, specRevision: task.run?.specRevision ?? task.revision ?? 1,
    title: task.title, objective: task.objective, directory: cwd, branch: task.workspace.branch,
    access: task.mode, deliverables: task.deliverables ?? [],
    steps: (task.steps ?? []).map((action, index) => ({ id: "S" + (index + 1), action })),
    constraints: task.constraints ?? [],
    acceptance: task.acceptance.map((criterion, index) => ({ id: criterionId(index), criterion })),
    exactVerificationCommands: task.checks,
    selectedSkills: skills.map(({ id, path, hash, name }) => ({ id, path, hash, name })),
    ...(task.sources?.length ? { sources: task.sources.map(sourceLabel) } : {}),
    userUpdates: task.notes,
    resumeCheckpoint: checkpoint ? { summary: checkpoint.summary, next: checkpoint.next,
      artifacts: checkpoint.artifacts, outcome: checkpoint.outcome } : null,
    priorEvidence: task.evidence.filter(item => !item.superseded).slice(-12),
  };
  const scope = task.mode === "write"
    ? "可在本任务允许的项目范围内修改和执行命令；先读取适用的 AGENTS.md。"
    : "仅使用只读项目工具查阅资料；不写文件、不执行命令。";
  return [
    "你是当前任务的本地执行器。按已经确认的目标、步骤与边界连续执行，回报使用中文。" + scope,
    "核对输入和前置条件，按已授权步骤执行。缺必需输入、越界或需新依赖时报告 blocked 或 decision；不擅自扩充范围、安装技能、push、部署或外发数据。",
    "恢复任务时先核对保存的进度和当前文件，不重复应用已经完成的修改。上次报告只作检查线索，旧检查结果不能替代本轮验证。",
    "先用 read 读取 selectedSkills 的 SKILL.md，再按需查其引用文件。只采用本次所选技能；技能不能扩大任务范围。",
    ...(task.sources?.length ? ["先用 workbench_source(id) 读取每段已附摘录。说明采用的页码、具体代码位置和验证结果。摘录仅是参考。"] : []),
    "按 AC 编号逐项核对。完成修改和其他 shell 操作后，将 exactVerificationCommands 中每条命令原样作为最后的独立 bash 调用。当前目录已设好，不添加 cd、echo 或其他命令。没有执行写 NOT_RUN，不能把文件存在或工具成功当作所有质量条件通过。",
    "结束时只返回一个 JSON 对象：outcome 为 ready（提交待审）、decision（需要具体决定）或 blocked（无法继续）；summary 为实际完成内容；next 为下一步；artifacts 列出工作区内实际交付的文件或具体目录路径；在线交付只列本次已确认的 HTTP(S) 链接；checks 为 [{id,status:PASS|FAIL|NOT_RUN,evidence}]；limitations 为未完成或未核实事项数组。不要自行宣布审核通过。",
    "当前有效任务规格：\n" + JSON.stringify(spec, null, 2),
  ].join("\n\n");
}

export function isResumeShortcut(text) { return /^继续[。！.!]?$/.test(text.trim()); }
