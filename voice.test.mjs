import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VoiceBridge, loadExistingVoiceAdapter, stripVoiceTypes } from "./voice.mjs";

function mockBridge(options = {}) {
  const instances = [];
  const counts = { loads: 0, starts: 0, stops: 0, shutdowns: 0 };
  const adapter = {
    maxRecordingSeconds: 30, startupTimeoutMs: 1_000, finalTimeoutMs: 1_000,
    transcript: text => ({ text: text.trim() }),
    ...options.adapter,
    createClient(onError) {
      const client = {
        onError,
        async start(onRecording) {
          counts.starts++;
          client.onRecording = onRecording;
          if (options.start) return options.start(client, onRecording);
          onRecording("fixture microphone");
        },
        async stop() {
          counts.stops++;
          return options.stop ? options.stop(client) : { text: "  这是转写文本  " };
        },
        shutdown() { counts.shutdowns++; },
      };
      instances.push(client);
      return client;
    },
  };
  const bridge = new VoiceBridge({}, { loadAdapter: async () => { counts.loads++; return adapter; } });
  return { bridge, counts, instances };
}

test("status never records; explicit start has one slot; stop is idempotent and does not expose text in status", async t => {
  const { bridge, counts } = mockBridge();
  t.after(() => bridge.close());
  assert.equal((await bridge.status()).state, "idle");
  assert.equal(counts.starts, 0);
  const started = await bridge.start();
  assert.equal(started.state, "starting");
  assert.equal((await bridge.status()).state, "recording");
  await assert.rejects(bridge.start(), { code: "VOICE_BUSY" });
  await assert.rejects(bridge.stop({ recordingId: "wrong" }), { code: "VOICE_RECORDING_MISMATCH" });
  const result = await bridge.stop({ recordingId: started.recordingId });
  assert.equal(result.text, "这是转写文本");
  assert.deepEqual(await bridge.stop({ recordingId: started.recordingId }), result);
  assert.equal(counts.stops, 1);
  assert.equal(counts.shutdowns, 0); // The user's fixed ASR child may stay warm.
  const status = await bridge.status();
  assert.equal(status.state, "idle");
  assert.equal(status.recordingId, null);
  assert.equal(JSON.stringify(status).includes(result.text), false);
});

test("cancel during startup shuts down the lifetime warmup and a stale callback cannot affect the next recording", async t => {
  let release;
  const { bridge, counts, instances } = mockBridge({ start: () => new Promise(resolve => { release = resolve; }) });
  t.after(() => bridge.close());
  const first = await bridge.start();
  assert.equal((await bridge.status()).state, "starting");
  assert.throws(() => bridge.cancel({ recordingId: "wrong" }), { code: "VOICE_RECORDING_MISMATCH" });
  assert.equal(bridge.cancel(first).cancelled, true);
  assert.equal(counts.shutdowns, 1);
  assert.equal((await bridge.status()).state, "idle");
  const second = await bridge.start();
  instances[0].onRecording("late old callback");
  instances[0].onError(new Error("late old error"));
  assert.equal((await bridge.status()).recordingId, second.recordingId);
  assert.equal((await bridge.status()).state, "starting");
  bridge.cancel(second);
  release();
});

test("cancel during transcription rejects pending stop and never returns late transcript", async t => {
  let release;
  const { bridge, counts } = mockBridge({ stop: () => new Promise(resolve => { release = resolve; }) });
  t.after(() => bridge.close());
  const started = await bridge.start();
  const stopped = bridge.stop(started);
  const rejected = assert.rejects(stopped, { code: "VOICE_CANCELLED" });
  assert.equal((await bridge.status()).state, "transcribing");
  bridge.cancel(started);
  release({ text: "late transcript must not appear" });
  await rejected;
  assert.equal((await bridge.status()).state, "idle");
  assert.equal(counts.shutdowns, 1);
  await assert.rejects(bridge.stop(started), { code: "VOICE_RECORDING_MISMATCH" });
});

test("startup and finalization have bounded timeouts, provider strings never leave the bridge", async t => {
  const starting = mockBridge({ start: () => new Promise(() => {}), adapter: { startupTimeoutMs: 15 } });
  t.after(() => starting.bridge.close());
  await starting.bridge.start();
  await delay(40);
  assert.equal((await starting.bridge.status()).code, "VOICE_START_TIMEOUT");
  assert.equal(starting.counts.shutdowns, 1);

  const transcribing = mockBridge({ stop: () => new Promise(() => {}), adapter: { finalTimeoutMs: 15 } });
  t.after(() => transcribing.bridge.close());
  const started = await transcribing.bridge.start();
  const failure = assert.rejects(transcribing.bridge.stop(started), { code: "VOICE_FINAL_TIMEOUT" });
  await delay(40);
  await failure;
  assert.equal(transcribing.counts.shutdowns, 1);

  const failing = mockBridge({ stop: async () => { throw new Error("backend response exposes a private bearer value"); } });
  t.after(() => failing.bridge.close());
  const active = await failing.bridge.start();
  await assert.rejects(failing.bridge.stop(active), error => error.code === "VOICE_TRANSCRIBE_FAILED" && !error.message.includes("private bearer"));
  assert.equal(JSON.stringify(await failing.bridge.status()).includes("private bearer"), false);
});

test("closing the workbench cancels pending operations and prevents later recording", async () => {
  const { bridge, counts } = mockBridge();
  await bridge.start();
  bridge.close();
  assert.equal(counts.shutdowns, 1);
  const status = await bridge.status();
  assert.equal(status.available, false);
  assert.equal(status.state, "unavailable");
  await assert.rejects(bridge.start(), { code: "VOICE_CLOSED" });
});

test("voice adapter preserves parameter properties on strip-only runtimes without local voice files", async()=>{
  const source = stripVoiceTypes("client.ts", `export class Fixture {
    private ready: boolean = true;
    constructor(readonly config: VoiceConfig, readonly home: string, readonly configPath: string,
    private onError: (error: Error) => void,
    private recorderCommand?: string[]) {}
    check() { this.onError(this.home); return this.ready; }
  }`);
  const {Fixture} = await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
  const config={}, args=["fixture"];
  let observed;
  const client = new Fixture(config,"home","file",value=>observed=value,args);
  assert.equal(client.config,config);
  assert.equal(client.configPath,"file");
  assert.equal(client.recorderCommand,args);
  assert.equal(client.check(),true);
  assert.equal(observed,"home");
  assert.throws(()=>stripVoiceTypes("client.ts","class Other {}"),{code:"VOICE_ADAPTER_CHANGED"});
});

test("the actual reviewed TS modules load without npm; status uses local files only and custom serviceCommand is disabled", async t => {
  const knownSources = [
    fileURLToPath(new URL("../baseline/local-voice/", import.meta.url)),
    join(process.env.PI_WORKBENCH_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "extensions", "local-voice"),
  ].find(directory => ["client.ts", "helpers.ts"].every(name => existsSync(join(directory, name))));
  if (!knownSources) {
    t.skip("Reviewed local-voice source files are absent; synthetic bridge tests still run.");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "pi-voice-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const extension = join(directory, "extensions", "local-voice");
  const home = join(directory, "voice-input");
  mkdirSync(extension, { recursive: true });
  mkdirSync(home);
  for (const name of ["client.ts", "helpers.ts"]) {
    copyFileSync(join(knownSources, name), join(extension, name));
  }
  writeFileSync(join(home, "microphone.py"), "# Not executed by this test\n");
  writeFileSync(join(home, "service.py"), "# Not executed by this test\n");
  const fixtureCredential = "x".repeat(48);
  const config = {
    host: "127.0.0.1", port: 17001, token: fixtureCredential, python: process.execPath,
    autoStart: true, warmup: true, shortcut: "f8", cancelShortcut: "f9", reservedShortcuts: [],
    chunkMs: 100, maxRecordingSeconds: 60, startupTimeoutMs: 1000, finalTimeoutMs: 1000,
    device: null, serviceCommand: ["must-never-be-executed", "arbitrary argument"],
  };
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const adapter = await loadExistingVoiceAdapter({ agentDir: directory });
  assert.equal(adapter.startupPolicy, "connect-existing-service");
  const onError = () => {};
  const client = adapter.createClient(onError);
  assert.equal(client.home,home);
  assert.equal(client.configPath,join(home,"config.json"));
  assert.equal(client.onError,onError);
  assert.equal(client.recorderCommand,undefined);
  assert.equal(client.config.autoStart, false);
  assert.equal(client.config.serviceCommand, undefined);
  client.shutdown();
  const bridge = new VoiceBridge({ agentDir: directory });
  t.after(() => bridge.close());
  const view = await bridge.status();
  assert.equal(view.available, true);
  assert.equal(view.state, "idle");
  assert.equal(JSON.stringify(view).includes(fixtureCredential), false);
  assert.equal(JSON.stringify(view).includes("arbitrary argument"), false);
  delete config.serviceCommand;
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  assert.equal((await loadExistingVoiceAdapter({ agentDir: directory })).startupPolicy, "existing-fixed-service");
  writeFileSync(join(extension, "client.ts"), "throw new Error('Changed adapter must not execute');\n");
  await assert.rejects(loadExistingVoiceAdapter({ agentDir: directory }), { code: "VOICE_ADAPTER_CHANGED" });
});

test("missing configuration only disables voice; it does not start any operation", async () => {
  const bridge = new VoiceBridge({ agentDir: join(tmpdir(), "nonexistent-voice-fixture-root") });
  const status = await bridge.status();
  assert.equal(status.available, false);
  assert.equal(status.state, "unavailable");
  assert.equal(status.code, "VOICE_UNAVAILABLE");
  await assert.rejects(bridge.start(), { code: "VOICE_UNAVAILABLE" });
  bridge.close();
});
