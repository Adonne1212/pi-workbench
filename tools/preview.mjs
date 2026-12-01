import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskStore } from "../store.mjs";
import { openWebWorkbench } from "../web.mjs";

function seedPreview(home, project) {
  const store = new TaskStore(home);
  try {
    const common = {
      workspace: { cwd: project, root: project, project, branch: null, commit: null }, mode: "read",
      objective: "用固定示例验证工作台的阅读与审核流程。",
      deliverables: ["示例说明"], steps: ["阅读示例", "记录核对结果"],
      acceptance: ["人工审核前显示待审核"], constraints: ["使用合成内容"],
    };
    const result = store.createDraft({ ...common, title: "预览 · 成果与审核" });
    store.publishDraft(result.id, result.revision, { source: "web" });
    const run = store.reserve();
    writeFileSync(join(project, "示例说明.md"), "# 示例说明\n\n这是隔离预览的合成文件。\n");
    store.finish(result.id, run.run.id, { outcome: "ready", artifacts: ["示例说明.md"],
      summary: "这是合成回报。你可以查看示例产物并填写审核依据。",
      reportedChecks: [{ id: "AC-01", status: "NOT_RUN", evidence: "此处为固定示例。" }] });
    store.createDraft({ ...common, title: "预览 · 任务简报" });
    store.createDraft({ ...common, title: "预览 · 未决事项", unresolved: ["还需确认资料范围"] });
  } finally {
    store.close();
  }
}

export async function openPreview() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-workbench-preview-"));
  const home = join(scratch, "workbench"), project = join(scratch, "project"), agentDir = join(scratch, "agent");
  try {
    mkdirSync(project);
    mkdirSync(agentDir);
    seedPreview(home, project);
    const cli = fileURLToPath(new URL("../test/fixture-rpc-v2.mjs", import.meta.url));
    const app = await openWebWorkbench({ home, agentDir, cli, model: "preview/fixture-v2" }, 0);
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
