import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDiscussionMaterial } from "./context.mjs";

function samplePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] /MediaBox [0 0 200 200] /Resources << /Font << /F1 6 0 R >> >> >>",
    ...[7, 8, 9].map(id => `<< /Type /Page /Parent 2 0 R /Contents ${id} 0 R >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...["First", "Second", ""].map(label => {
      const stream = label ? `BT /F1 12 Tf 10 50 Td (${label}) Tj ET\n` : "";
      return `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
    }),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  return pdf + `xref\n0 ${offsets.length}\n0000000000 65535 f \n` +
    offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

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
