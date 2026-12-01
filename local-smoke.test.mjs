import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createJsonLineReader } from "./rpc-stream.mjs";
import { runLocalSmoke } from "./local-smoke.mjs";

function bindings({ source = "extension", missing = false } = {}) {
  const commands = [], starts = [];
  const options = {
    platform: "win32", getRuntime: () => ({ home: "/real-workbench-do-not-open", agentDir: "/installed-agent", cli: "/installed-pi", model: "existing-model" }),
    timeoutMs: 250, exitTimeoutMs: 100,
    start(runtime, config) {
      starts.push({ runtime, config });
      const child = new EventEmitter();
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        pid: 12345, exitCode: null, signalCode: null, unref() {}, kill() { assert.fail("graceful smoke should not kill"); } });
      createJsonLineReader(child.stdin, command => {
        commands.push(command);
        const data = command.type === "get_state" ? { isStreaming: false } : { commands: ["tasks", "task", "task-control"]
          .filter(name => !missing || name !== "task-control").map(name => ({ name, source })) };
        child.stdout.write(JSON.stringify({ type: "response", id: command.id, success: true, data }) + "\n");
      });
      child.stdin.once("end", () => { child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); });
      return child;
    },
  };
  return { options, commands, starts };
}

test("smoke calls only read-only RPC methods in an isolated temporary home and cleans it", async () => {
  const f = bindings(), result = await runLocalSmoke(f.options);
  assert.equal(result.status, "PASS");
  assert.deepEqual(f.commands.map(command => command.type), ["get_state", "get_commands"]);
  assert.notEqual(f.starts[0].runtime.home, "/real-workbench-do-not-open");
  assert.equal(f.starts[0].runtime.agentDir, "/installed-agent");
  assert.equal(f.starts[0].config.rpc, true); assert.equal(existsSync(f.starts[0].runtime.home), false);
  assert.deepEqual(result.commandsSeen, ["tasks", "task", "task-control"].map(name => ({ name, source: "extension" })));
  assert.ok(result.checks.some(check => check.id === "foreground_exit" && check.status === "PASS"));
});

test("same-name prompts or incomplete extension commands fail the real-loader contract", async () => {
  for (const config of [{ source: "prompt" }, { missing: true }]) {
    const f = bindings(config), result = await runLocalSmoke(f.options);
    assert.equal(result.status, "FAIL");
    assert.ok(result.checks.some(check => check.detail === "WORKBENCH_COMMANDS_MISSING"));
    assert.deepEqual(f.commands.map(command => command.type), ["get_state", "get_commands"]);
  }
});

test("non-Windows and missing installed Pi are explicitly NOT_RUN without creating a child", async () => {
  let started = false;
  const start = () => { started = true; throw new Error("must not start"); };
  assert.equal((await runLocalSmoke({ platform: "linux", start })).status, "NOT_RUN");
  assert.equal((await runLocalSmoke({ platform: "win32", getRuntime: () => { throw new Error("not installed"); }, start })).status, "NOT_RUN");
  assert.equal(started, false);
});
