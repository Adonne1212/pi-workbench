import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDiscussionMaterial } from "./context.mjs";

import { samplePdf } from "./test/sample-pdf.mjs";

test("discussion PDF reads one physical page and identifies blank and missing pages", async t => {
  if (spawnSync("pdftotext", ["-v"], { windowsHide: true }).error?.code === "ENOENT") {
    t.skip("Local pdftotext is unavailable"); return;
  }
  const cwd = mkdtempSync(join(tmpdir(), "pi-discussion-pdf-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = "项目 稿.pdf";
  writeFileSync(join(cwd, path), samplePdf());
  const read = page => readDiscussionMaterial({ cwd, root: cwd }, { path, page });
  assert.match((await read()).content, /First/);
  const result = await read(2);
  assert.equal(result.page, 2);
  assert.match(result.content, /Second/);
  assert.doesNotMatch(result.content, /First/);
  await assert.rejects(read(3), /OCR/);
  await assert.rejects(read(4), /超出/);
});

test("discussion PDF rejects an outside path and invalid page before extraction", async t => {
  const base = mkdtempSync(join(tmpdir(), "pi-discussion-boundary-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "project"); mkdirSync(cwd);
  writeFileSync(join(base, "outside.pdf"), "unused");
  const workspace = { cwd, root: cwd };
  await assert.rejects(readDiscussionMaterial(workspace, { path: "../outside.pdf" }), /所选项目/);
  await assert.rejects(readDiscussionMaterial(workspace, { path: "paper.pdf", page: 0 }), /页码/);
  await assert.rejects(readDiscussionMaterial(workspace, { path: "notes.md", page: 2 }), /仅适用于 PDF/);
});
