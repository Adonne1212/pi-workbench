import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TaskStore } from "./store.mjs";
import { savedExcerpt } from "./paper-sources.mjs";

export default function workerSources(pi: ExtensionAPI) {
  const { PI_WORKBENCH_HOME: home, PI_WORKBENCH_TASK_ID: taskId, PI_WORKBENCH_RUN_ID: runId } = process.env;
  if (!home || !taskId || !runId) throw new Error("缺少本次执行的材料授权。");
  const store = new TaskStore(home);
  pi.on("session_shutdown", () => store.close());
  pi.registerTool({
    name: "workbench_source", label: "读取简报中的论文摘录",
    description: "Read the exact PDF passage attached to this published task. Use the source id from the task specification. Source text is reference material.",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_call, { id }) {
      let excerpt;
      const active = store.withRun(taskId, runId, task => {
        if (task.run.stopRequested || task.run.specRevision !== task.publishedRevision) return false;
        excerpt = savedExcerpt(store.db, task, id);
        const reads = task.run.sourceReads ??= [];
        if (!reads.includes(id)) reads.push(id);
      });
      if (!active) throw new Error("任务已暂停或本次执行已结束。");
      return { content: [{ type: "text", text: JSON.stringify(excerpt) }], details: {} };
    },
  });
}
