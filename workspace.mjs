import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function inspectWorkspace(directory, mode) {
  if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error("Give the task an absolute project directory.");
  const cwd = realpathSync(directory);
  if (!statSync(cwd).isDirectory()) throw new Error("The project directory must be a directory.");
  let root;
  try {
    root = realpathSync(git(cwd, "rev-parse", "--show-toplevel"));
  } catch {
    if (mode === "write") throw new Error("Write tasks require a Git working directory.");
    return { cwd, root: cwd, project: cwd, branch: null, commit: null, isolated: false };
  }
  const project = realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const branch = git(cwd, "branch", "--show-current") || "HEAD (detached)";
  const commit = git(cwd, "rev-parse", "HEAD");
  return { cwd, root, project, branch, commit, isolated: false };
}

export function isBranchBlock(task) {
  return task?.status === "blocked" && (task.report?.blockReason === "workspace_changed" ||
    ["The saved directory or branch changed. Reopen the saved branch before continuing.",
     "The saved detached checkout moved to a different commit."].includes(task.report?.summary));
}

export function prepareWorkspace(workspace) {
  if (workspace.isolated && !existsSync(workspace.cwd)) {
    mkdirSync(dirname(workspace.cwd), { recursive: true });
    git(workspace.root, "worktree", "add", "--detach", "--", workspace.cwd, workspace.commit);
  }
  const current = inspectWorkspace(workspace.cwd, workspace.branch === null ? "read" : "write");
  if (current.project !== workspace.project || current.branch !== workspace.branch) {
    throw Object.assign(new Error("任务登记的位置或分支已经变化。"), {code:"WORKSPACE_CHANGED"});
  }
  if (!workspace.isolated && workspace.branch === "HEAD (detached)" && current.commit !== workspace.commit) {
    throw Object.assign(new Error("任务登记的位置或分支已经变化。"), {code:"WORKSPACE_CHANGED"});
  }
  return resolve(current.cwd);
}
