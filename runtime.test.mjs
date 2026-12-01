import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workbenchRuntime } from "./runtime.mjs";

test("a workbench uses Pi's model selection unless pinned or explicitly overridden", t => {
  const home = mkdtempSync(join(tmpdir(), "pi-runtime-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const keys = ["PI_WORKBENCH_HOME", "PI_WORKBENCH_PI_CLI", "PI_WORKBENCH_MODEL"];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  }));
  Object.assign(process.env, { PI_WORKBENCH_HOME: home, PI_WORKBENCH_PI_CLI: process.execPath });
  delete process.env.PI_WORKBENCH_MODEL;
  assert.equal(workbenchRuntime().model, "");
  writeFileSync(join(home, "model.txt"), "saved/model\n");
  assert.equal(workbenchRuntime().model, "saved/model");
  process.env.PI_WORKBENCH_MODEL = "override/model";
  assert.equal(workbenchRuntime().model, "override/model");
});
