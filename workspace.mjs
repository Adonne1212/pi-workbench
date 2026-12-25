import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasChanges(cwd) {
  try {
    return Boolean(git(cwd, "--no-optional-locks", "status", "--porcelain=v1"));
  } catch (error) {
    // A full stdout buffer already contains proof of changes. Never interpret
    // a timeout, stderr overflow alone or another Git failure as a clean tree.
    if (error.code === "ENOBUFS" && error.stdout?.trim()) return true;
    throw error;
  }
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
  return { cwd, root, project, branch, commit, isolated: false,
    ...(mode === "write" && { dirty: hasChanges(cwd) }) };
}

export function isBranchBlock(task) {
  return task?.status === "blocked" && (task.report?.blockReason === "workspace_changed" ||
    ["The saved directory or branch changed. Reopen the saved branch before continuing.",
     "The saved detached checkout moved to a different commit."].includes(task.report?.summary));
}

// Git can report a long path while Node received an 8.3 or junction spelling of the same directory.
function physicalPath(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return resolve(path);
    throw error;
  }
}

// root identifies the original checkout; cwd is where this task actually runs.
export function isolateWorkspace(workspace, worktreeRoot, commit = workspace.commit) {
  const sourceCwd = workspace.sourceCwd || (workspace.isolated ? workspace.root : workspace.cwd);
  const subdir = relative(physicalPath(workspace.root), physicalPath(sourceCwd));
  if (subdir === ".." || subdir.startsWith(".." + sep) || isAbsolute(subdir)) throw Error("登记目录不在原工作树内。");
  return { ...workspace, sourceCwd, worktreeRoot, cwd: join(worktreeRoot, subdir), branch: "HEAD (detached)", commit, isolated: true };
}

export function checkoutRoot(workspace) {
  return physicalPath(workspace.isolated ? workspace.worktreeRoot || workspace.cwd : workspace.root || workspace.cwd);
}

export function prepareWorkspace(workspace, { pinCommit = false } = {}) {
  const checkout = checkoutRoot(workspace);
  if (workspace.isolated && !existsSync(checkout)) {
    mkdirSync(dirname(checkout), { recursive: true });
    git(workspace.root, "worktree", "add", "--detach", "--", checkout, workspace.commit);
  }
  if (workspace.isolated && !existsSync(workspace.cwd))
    throw Error("登记的子目录在本次工作树提交中不存在，请核对提交和目录。");
  const checkChanges = pinCommit && !workspace.isolated && typeof workspace.dirty === "boolean";
  const current = inspectWorkspace(workspace.cwd, checkChanges ? "write" : "read");
  if (current.project !== workspace.project || current.branch !== workspace.branch || (workspace.isolated && relative(physicalPath(current.root), physicalPath(checkout)) !== "")) {
    throw Object.assign(new Error("任务登记的位置或分支已经变化。"), {code:"WORKSPACE_CHANGED"});
  }
  if (!workspace.isolated && (pinCommit || workspace.branch === "HEAD (detached)") && current.commit !== workspace.commit) {
    throw Object.assign(new Error("任务登记的位置或分支已经变化。"), {code:"WORKSPACE_CHANGED"});
  }
  if (checkChanges && current.dirty !== workspace.dirty) {
    const label = dirty => dirty ? "有未提交改动" : "干净";
    throw Object.assign(new Error("工作区状态变化：登记时" + label(workspace.dirty) + "，执行前" + label(current.dirty) + "。"), {code:"WORKSPACE_CHANGED"});
  }
  return resolve(current.cwd);
}
