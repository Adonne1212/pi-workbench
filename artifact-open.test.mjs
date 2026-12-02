import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TaskStore } from "./store.mjs";
import { openPreview } from "./tools/preview.mjs";

test("reported artifacts open directly from the workbench", async t => {
  const preview = await openPreview();
  const store = new TaskStore(preview.home);
  try {
    const sample = Object.values(store.read().tasks).find(item => item.status === "ready");
    const directory = sample.workspace.cwd;
    const folder = "阅读材料";
    const document = "学生 & 教师.md";
    const source = "# 班级记录\n\n同一份交付的正文。\n";
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7nQAAAAASUVORK5CYII=", "base64");
    mkdirSync(join(directory, folder));
    writeFileSync(join(directory, folder, document), source);
    writeFileSync(join(directory, "图.png"), image);
    writeFileSync(join(directory, folder, "settings.json"), "{}\n");
    writeFileSync(join(directory, folder, ".env"), "preview-only\n");
    const draft = store.createDraft({
      title: "验收交付入口", objective: "从任务报告进入交付物", workspace: sample.workspace,
      mode: "read", steps: ["阅读材料"], acceptance: ["正文可读"], deliverables: ["目录和文稿"],
    });
    store.publishDraft(draft.id, draft.revision, { source: "web" });
    store.control("priority", draft.id, 10);
    const run = store.reserve();
    assert.equal(run.id, draft.id);
    const documents = [folder, join(folder, document), "不存在.txt", "图.png"];
    store.finish(draft.id, run.run.id, { outcome: "ready", summary: "阅读交付", artifacts: documents });
    const endpoint = index => preview.origin + "/api/tasks/" + draft.id + "/artifacts/" + index;
    const open = index => {
      const url = new URL(endpoint(index) + "/open");
      url.searchParams.set("v", run.run.id);
      return fetch(url);
    };

    await t.test("Markdown is readable in a tab and the original download remains byte-for-byte intact", async () => {
      const result = await open(1);
      assert.equal(result.status, 200);
      assert.match(result.headers.get("content-type"), /^text\/html\b/);
      assert.doesNotMatch(result.headers.get("content-disposition") ?? "", /^attachment/i);
      const html = await result.text();
      assert.match(html, /班级记录/);
      assert.match(html, /同一份交付的正文/);
      const download = await fetch(endpoint(1));
      assert.equal(download.status, 200);
      assert.match(download.headers.get("content-disposition"), /^attachment/i);
      assert.equal(await download.text(), source);
    });

    await t.test("a browser-supported image opens inline with its declared type and exact bytes", async () => {
      const response = await open(3);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /^image\/png\b/);
      assert.doesNotMatch(response.headers.get("content-disposition") ?? "", /^attachment/i);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
    });

    await t.test("the reported directory lists its document and opens it within the same report", async () => {
      const result = await open(0);
      assert.equal(result.status, 200);
      assert.match(result.headers.get("content-type"), /^text\/html\b/);
      const listing = await result.text();
      assert.match(listing, /学生 (?:&amp;|&#38;) 教师\.md/);
      assert.doesNotMatch(listing, /settings\.json|\.env\b/);
      const links = [...listing.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(match =>
        new URL(match[1].replaceAll("&amp;", "&"), result.url));
      const childLink = links.find(link => link.origin === preview.origin && link.searchParams.get("path") === document);
      assert.ok(childLink, "the listed document must have a clickable preview link");
      assert.equal(childLink.searchParams.get("v"), run.run.id);
      const child = await fetch(childLink);
      assert.equal(child.status, 200);
      assert.match(await child.text(), /同一份交付的正文/);
      assert.equal((await open(2)).status, 404);
    });

    await t.test("two runs preserve independent versions of the same document, including while the next run is active", async () => {
      assert.equal((await open(1)).status, 200);
      const revised = "# 第二稿\n\n审阅第二版。\n";
      writeFileSync(join(directory,folder,document), revised);
      const originalURL = endpoint(1) + "?v=" + run.run.id;
      assert.equal(await (await fetch(originalURL)).text(), source);
      store.control("resume", draft.id);
      const next = store.reserve();
      assert.equal(next.id, draft.id);
      assert.equal((await open(1)).status, 200);
      assert.ok(!(await open(0)).ok);
      store.finish(draft.id, next.run.id, { outcome: "ready", summary: "下一次报告", artifacts: [folder, join(folder,document)] });
      assert.equal(await (await fetch(originalURL)).text(), source);
      assert.equal(await (await fetch(endpoint(1) + "?v=" + next.run.id)).text(), revised);
      assert.equal((await open(0)).status, 409);
    });
  } finally {
    store.close();
    await preview.close();
  }
});
