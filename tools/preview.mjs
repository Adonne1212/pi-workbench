import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskStore } from "../store.mjs";
import { openWebWorkbench } from "../web.mjs";

function seedPreview(home, scratch) {
  const store = new TaskStore(home);
  const workspaceFor = name => {
    const cwd = join(scratch, name);
    mkdirSync(cwd);
    return { cwd, root: cwd, project: cwd, branch: null, commit: null };
  };
  try {
    const notes = workspaceFor("论文笔记");
    const code = workspaceFor("预测工具");
    const writing = workspaceFor("组会材料");
    const draft = (workspace, title, objective, deliverable, acceptance, unresolved = []) =>
      store.createDraft({ workspace, title, objective, mode: "read", steps: [objective],
        deliverables: [deliverable], acceptance: [acceptance], constraints: ["使用合成内容"], unresolved });

    const result = draft(notes, "核对两篇论文的预测目标", "整理两篇示例论文的预测目标", "阅读笔记.md", "逐篇列出输入和预测目标");
    store.publishDraft(result.id, result.revision, { source: "web" });
    const run = store.reserve();
    writeFileSync(join(notes.cwd, "阅读笔记.md"), "# 阅读笔记\n\n这是隔离预览的合成文件。示例 A 预测下一次作答，示例 B 预测本次耗时。\n");
    store.finish(result.id, run.run.id, { outcome: "ready", artifacts: ["阅读笔记.md"],
      summary: "两篇示例论文的预测目标已列在阅读笔记中，等待你核对。", reportedChecks: [] });

    const queued = draft(code, "复核标签对齐的改动", "阅读已提交的差异和测试记录", "核对摘要", "举例说明输入与标签的对应关系");
    store.publishDraft(queued.id, queued.revision, { source: "web" });
    draft(notes, "整理下一次阅读提纲", "从笔记中提取待查问题", "阅读提纲", "问题有可追查的来源");
    draft(writing, "确定组会汇报范围", "根据听众和时长拟定提纲", "汇报提纲", "每项议题标明预计用时", ["组会留给汇报的时间有多长？"]);
  } finally {
    store.close();
  }
}

export async function openPreview() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-workbench-preview-"));
  const home = join(scratch, "workbench"), agentDir = join(scratch, "agent");
  try {
    mkdirSync(agentDir);
    seedPreview(home, scratch);
    const cli = fileURLToPath(new URL("../test/fixture-rpc-v2.mjs", import.meta.url));
    const app = await openWebWorkbench({ home, agentDir, cli, model: "preview/fixture-v2", preview: true }, 0);
    return { origin: app.origin, home, async close() {
      const { frontendStopped } = await app.close();
      if (!frontendStopped) throw new Error(`预览进程未确认退出。临时目录保留于 ${scratch}`);
      rmSync(scratch, { recursive: true, force: true });
    } };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const preview = await openPreview();
  console.log(`Pi 工作台隔离预览 · ${preview.origin}\n模拟对话和任务数据。按 Ctrl+C 退出并清理。`);
  const close = () => void preview.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
