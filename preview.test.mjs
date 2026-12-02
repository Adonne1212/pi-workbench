import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openPreview } from "./tools/preview.mjs";

test("browser preview serves an isolated draft and result through the real HTTP backend", async () => {
  const preview = await openPreview();
  const state = () => fetch(preview.origin + "/api/state").then(response => response.json());
  const post = (path, data) => fetch(preview.origin + path, { method: "POST", headers: { Origin: preview.origin,
    "Content-Type": "application/json" }, body: JSON.stringify(data) });
  try {
    assert.match(preview.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(await fetch(preview.origin).then(response => response.text()), /Pi 书房/);
    const deadline = Date.now() + 5000;
    let current = await state();
    while (current.connection === "starting" && Date.now() < deadline) {
      await delay(30);
      current = await state();
    }
    assert.equal(current.connection, "online");
    assert.equal(current.model, "fixture-v2");
    assert.equal(current.voice.available, false);
    const open = current.tasks.find(task => task.unresolved?.length);
    assert.equal((await post("/api/drafts/publish", { id: open.id, expectedRevision: open.revision })).status, 409);
    const result = current.tasks.find(task => task.status === "ready");
    const queued = current.tasks.find(task => task.status === "queued");
    assert.equal(current.focus, open.id);
    assert.equal(new Set([open, result, queued].map(task => task.workspace.cwd)).size, 3);
    const artifact = await fetch(`${preview.origin}/api/tasks/${result.id}/artifacts/0`);
    assert.equal(artifact.status, 200);
    assert.match(await artifact.text(), /隔离预览的合成文件/);
    assert.equal((await post("/api/tasks/control", { id: result.id, action: "accept", value: "模拟审核依据" })).status, 200);
    assert.ok((await state()).tasks.some(task => task.id === result.id && task.status === "done"));
  } finally {
    await preview.close();
  }
  assert.equal(existsSync(preview.home), false);
});
