import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliverDocument, inspectDelivery } from "./handoff.mjs";
import { TaskStore } from "./store.mjs";
import { openWebWorkbench } from "./web.mjs";
import { git, inspectWorkspace, prepareWorkspace } from "./workspace.mjs";

async function fixture(t, entry) {
  const base = mkdtempSync(join(tmpdir(), "pi-workspace-isolation-"));
  const project = join(base, "project");
  const subdirectory = join(project, "packages", "student");
  const home = join(base, "home");
  let app, store;
  t.after(async () => {
    await app?.close();
    store?.close();
    assert.match(relative(tmpdir(), base), /^pi-workspace-isolation-[a-z0-9]+$/i);
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  mkdirSync(subdirectory, { recursive: true });
  git(project, "init", "-q", "-b", "main");
  writeFileSync(join(project, "marker.txt"), "repository");
  writeFileSync(join(subdirectory, "marker.txt"), "student");
  git(project, "add", ".");
  git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", "two distinct scopes");
  store = new TaskStore(home);
  if (entry === "web publish") {
    const cli = fileURLToPath(new URL("./test/fixture-rpc-v2.mjs", import.meta.url));
    const agentDir = join(base, "agent");
    mkdirSync(agentDir);
    app = await openWebWorkbench({ home, agentDir, model: "fixture/model", cli }, 0);
  }
  async function post(path, data) {
    const response = await fetch(app.origin + path, {
      method: "POST", headers: { Origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  }
  async function create(title, directory) {
    const fields = { title, objective: "Prepare a review file", mode: "write", acceptance: ["Read the local marker"],
      steps: ["Read marker.txt"], constraints: ["Keep original markers"], deliverables: ["review.md"] };
    if (entry === "direct create") return store.create({ ...fields, workspace: inspectWorkspace(directory, "write") });
    const draft = await post("/api/drafts/create", { ...fields, directory });
    assert.equal(draft.status, "draft");
    assert.equal(draft.workspace.isolated, false);
    await post("/api/drafts/publish", { id: draft.id, expectedRevision: draft.revision });
    return store.read().tasks[draft.id];
  }
  return { base, project, subdirectory, store, create };
}

test("large status output permits reading and still blocks a clean-to-dirty writer", async t => {
  const { project, subdirectory } = await fixture(t, "direct create");
  const clean = inspectWorkspace(subdirectory, "write");
  // Git quotes each non-ASCII byte as four characters. Exercise the default
  // 1 MiB child-process buffer without lengthy platform-specific path names.
  git(project, "config", "core.quotePath", "true");
  git(project, "config", "status.showUntrackedFiles", "normal");
  for (let i=0; i<1250; i++) writeFileSync(join(project, "稿".repeat(72) + i), "");
  assert.equal(prepareWorkspace(inspectWorkspace(subdirectory, "read")), clean.cwd);
  assert.equal(inspectWorkspace(subdirectory, "write").dirty, true);
  assert.throws(() => prepareWorkspace(clean, { pinCommit:true }), { code:"WORKSPACE_CHANGED" });
});

for (const entry of ["web publish", "direct create"]) {
  for (const firstScope of ["root", "same subdirectory"]) {
    test(entry + " isolates " + firstScope + " and subdirectory writers while preserving the selected cwd", async t => {
      const { project, subdirectory, create } = await fixture(t, entry);
      const first = await create("first", firstScope === "root" ? project : subdirectory);
      const second = await create("second", subdirectory);
      assert.equal(first.workspace.isolated, false);
      assert.equal(second.workspace.isolated, true);
      const cwd = prepareWorkspace(second.workspace);
      const isolated = inspectWorkspace(cwd, "write");
      assert.equal(isolated.project, first.workspace.project);
      assert.notEqual(isolated.root, first.workspace.root);
      assert.equal(isolated.branch, "HEAD (detached)");
      assert.equal(isolated.commit, first.workspace.commit);
      assert.equal(readFileSync(join(cwd, "marker.txt"), "utf8"), "student");
      assert.equal(readFileSync(join(isolated.root, "marker.txt"), "utf8"), "repository");
      writeFileSync(join(cwd, "marker.txt"), "worker edit");
      assert.equal(readFileSync(join(subdirectory, "marker.txt"), "utf8"), "student");
    });
  }

  test(entry + " preserves separate pre-existing worktrees of the same repository", async t => {
    const { base, project, subdirectory, create } = await fixture(t, entry);
    const other = join(base, "linked");
    git(project, "worktree", "add", "-q", "-b", "linked", other);
    const linkedSubdirectory = join(other, "packages", "student");
    writeFileSync(join(linkedSubdirectory, "marker.txt"), "linked checkout");
    const first = await create("main writer", subdirectory);
    const second = await create("linked writer", linkedSubdirectory);
    assert.equal(first.workspace.project, second.workspace.project);
    assert.equal(first.workspace.isolated, false);
    assert.equal(second.workspace.isolated, false);
    const cwd = prepareWorkspace(second.workspace);
    assert.equal(cwd, realpathSync(linkedSubdirectory));
    assert.equal(readFileSync(join(cwd, "marker.txt"), "utf8"), "linked checkout");
  });
}

test("review delivers an isolated subdirectory result to the original subdirectory", async t => {
  const { project, subdirectory, store, create } = await fixture(t, "direct create");
  const first = await create("original", subdirectory);
  const second = await create("isolated", subdirectory);
  assert.equal(second.workspace.isolated, true);
  store.control("pause", first.id);
  const run = store.reserve();
  assert.equal(run.id, second.id);
  const cwd = prepareWorkspace(run.workspace);
  writeFileSync(join(cwd, "review.md"), "saved submission");
  store.finish(run.id, run.run.id, { outcome: "ready", summary: "review", artifacts: ["review.md"] });
  const [file] = inspectDelivery(store, run.id);
  const target = join(realpathSync.native(subdirectory), "review.md");
  assert.equal(relative(target, file.target), "");
  deliverDocument(store, { id: run.id, index: 0, token: file.token });
  assert.equal(readFileSync(target, "utf8"), "saved submission");
  assert.equal(existsSync(join(project, "review.md")), false);
});

test("a pre-upgrade queued writer is checked before its first dispatch without moving a prior run", async t => {
  const { project, subdirectory, store, create } = await fixture(t, "direct create");
  const a = await create("original", project);
  const first = store.reserve();
  store.finish(a.id, first.run.id, { outcome:"ready", summary:"等待原目录审核" });
  const b = await create("legacy", subdirectory);
  const registered = inspectWorkspace(subdirectory, "write");
  store.update(state => { state.tasks[b.id].workspace = registered; });
  const next = store.reserve();
  assert.equal(next.id,b.id);
  assert.equal(next.workspace.isolated,true);
  assert.equal(readFileSync(join(prepareWorkspace(next.workspace),"marker.txt"),"utf8"),"student");
  assert.deepEqual(store.read().tasks[a.id].workspace,a.workspace);
});

test("a registered path alias retains the same physical Git subdirectory", async t => {
  const { base, project, subdirectory, store, create } = await fixture(t, "direct create");
  const alias = join(base, "project-alias");
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  await create("first writer", project);
  const workspace = { ...inspectWorkspace(subdirectory, "write"), cwd: join(alias, "packages", "student") };
  const writer = store.create({ title:"alias writer", objective:"Check markers", acceptance:["local marker"], mode:"write", workspace });
  assert.equal(writer.workspace.isolated, true);
  assert.equal(readFileSync(join(prepareWorkspace(writer.workspace), "marker.txt"), "utf8"), "student");
});
