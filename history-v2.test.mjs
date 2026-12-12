import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readHistory } from "./history.mjs";
import { readProjectContext } from "./context.mjs";
import { inspectWorkspace } from "./workspace.mjs";

function fixture(t) { const base = mkdtempSync(join(tmpdir(), "pi-wb-history-")); t.after(() => rmSync(base, { recursive: true, force: true })); return base; }
function session(file, cwd, content) {
  writeFileSync(file, JSON.stringify({ type: "session", cwd }) + "\n" + JSON.stringify({ type: "message", timestamp: "2026-11-14", message: { role: "user", content } }) + "\n");
}

test("history includes configured frontend and worker roots, deduplicates files and preserves LF evidence locations", async t => {
  const base = fixture(t), project = join(base, "project"), other = join(base, "other");
  const main = join(base, "main-session"), workers = join(base, "sessions");
  for (const dir of [project, other, main, workers]) mkdirSync(dir);
  // Scratch may be inside the engineering repo. Give the two synthetic projects
  // their own Git identities rather than accidentally sharing that parent repo.
  for (const cwd of [project, other]) {
    execFileSync("git", ["init", "-q"], { cwd, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"], { cwd, stdio: "ignore" });
  }
  session(join(main, "main.jsonl"), project, "前台讨论\u2028模型方法");
  session(join(workers, "worker.jsonl"), project, "执行器\u2029模型方法已经尝试");
  session(join(workers, "other.jsonl"), other, "另一个项目模型方法");
  const identity = inspectWorkspace(project, "read").project;
  const hits = await readHistory([main, workers, main, join(base, "missing")], identity, "模型方法");
  assert.equal(hits.length, 2); assert.ok(hits.every(hit => hit.line === 2));
  assert.equal(new Set(hits.map(hit => hit.file)).size, 2);
  assert.ok(hits.some(hit => hit.excerpt.includes("\u2028"))); assert.ok(hits.some(hit => hit.excerpt.includes("\u2029")));
});

test("recall ranks the active branch, skips superseded requirements by default and labels historical comparisons", async t => {
  const base = fixture(t), main = join(base,"main-session"), project = join(base,"project");
  mkdirSync(main); mkdirSync(project);
  const active = join(main,"edited.jsonl");
  const entry = (id,content) => JSON.stringify({type:"message", id, message:{role:"user",content}});
  const header = JSON.stringify({type:"session",cwd:project});
  writeFileSync(active,[header,entry("bad","文稿要求 C"),entry("live","文稿要求 B")].join("\n"));
  writeFileSync(join(main,"original.jsonl"),[header,entry("old","文稿要求 A")].join("\n"));
  const options={mainDir:main,activeFile:active,branchIds:new Set(["live"])};
  const id=inspectWorkspace(project,"read").project;
  const lookup=extra=>readHistory(main,id,"文稿要求",{...options,...extra});
  assert.deepEqual((await lookup({})).map(h=>h.excerpt),["文稿要求 B"]);
  assert.deepEqual((await lookup({includeOtherVersions:true})).map(h=>[h.excerpt,h.source]),
    [["文稿要求 B","current_conversation"],["文稿要求 A","other_conversation_version"]]);
});

test("discussion reads an isolated task's actual checkout and rejects replacement by another project", t => {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { t.skip("Git is unavailable; isolated checkout verification remains NOT_RUN."); return; }
  const base = fixture(t), project = join(base, "project"), checkout = join(base, "checkout"); mkdirSync(project);
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "ignore" });
  git("init", "-q"); writeFileSync(join(project, "note.md"), "原项目\n"); git("add", "note.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const workspace = { ...inspectWorkspace(project, "write"), cwd: checkout, isolated: true };
  git("worktree", "add", "--detach", checkout);
  writeFileSync(join(checkout, "note.md"), "隔离任务中的最新内容\n");
  const result = readProjectContext(workspace, { path: "note.md" });
  assert.match(result.content, /隔离任务中的最新内容/);
  assert.throws(() => readProjectContext({ ...workspace, project: join(base, "another.git") }, { path: "note.md" }), /项目不一致/);
});

test("shared chat follows turn ownership and ancestry across projects and forks", async t => {
  const main = fixture(t), file = join(main,"main.jsonl");
  const entry = (id,parentId,role,timestamp) => ({type:"message",id,parentId,message:{role,timestamp,content:"标记 "+id}});
  writeFileSync(file,[{type:"session",cwd:main},entry("a",null,"user",1),entry("b","a","user",2),
    entry("answer","a","assistant",3),entry("old","b","assistant",4),entry("unknown","answer","user",5)]
    .map(e=>JSON.stringify(e)).join("\n"));
  const options = {mainDir:main, activeFile:file, branchIds:new Set(["a","answer","unknown"]),
    projectOfUser: message => ({"user:1":"A","user:2":"B"})[message.id]};
  assert.deepEqual((await readHistory(main,"A","标记",options)).map(hit=>hit.excerpt),["标记 answer","标记 a"]);
  assert.deepEqual(await readHistory(main,"B","标记",options),[]);
  assert.deepEqual(await readHistory(main,main,"标记",options),[]);
});
