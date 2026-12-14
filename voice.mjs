import { randomUUID, createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import * as nodeModule from "node:module";

// The adapter reuses the two source files supplied in PI-WB-001. Changed sources
// need a new compatibility review. Never change the installed extension files.
const reviewedSources = Object.freeze({
  "client.ts": "721b2485373a73a218e870cdd5dd045457b7a5fa051b168a6f8b32bc190af658",
  "helpers.ts": "b7c064c6c7a70839c18d045e365cf00d0149303cfdd7614016e5762baaef2a1e",
});

const messages = {
  VOICE_UNAVAILABLE: "现有语音模块尚不可用，请核对本机语音配置。",
  VOICE_RUNTIME_UNSUPPORTED: "当前 Node 不能加载已有语音模块，请按本地验证说明核对版本。",
  VOICE_ADAPTER_CHANGED: "现有语音模块版本已变化，需要先核对接口。其他工作台功能仍可使用。",
  VOICE_CONFIG_UNAVAILABLE: "无法读取有效的本机语音配置，请检查已有 local-voice 配置。",
  VOICE_RECORDER_MISSING: "未找到已有的本机录音助手，请核对 microphone.py 和 Python 路径。",
  VOICE_BUSY: "已有一段语音正在处理，请先结束或取消。",
  VOICE_RECORDING_MISMATCH: "这段录音已结束或属于另一次操作，请刷新语音状态。",
  VOICE_NOT_RECORDING: "录音尚未准备好，请等待“录音中”后再结束。",
  VOICE_START_TIMEOUT: "语音启动超时，录音已取消。请检查本机语音服务。",
  VOICE_FINAL_TIMEOUT: "语音转写超时，已停止本次录音；输入框中的文字保持不变。",
  VOICE_RECORDING_LIMIT: "已达到本次录音时长上限，录音已停止。请使用较短片段。",
  VOICE_SERVICE_UNAVAILABLE: "本机语音服务未就绪。请启动已有服务，或检查原配置的自动启动设置。",
  VOICE_SERVICE_AUTH: "本机语音服务认证或协议不匹配，请核对原有服务与配置。",
  VOICE_AUDIO_INCOMPLETE: "录音传输不完整，本次结果未插入。请重新录制。",
  VOICE_START_FAILED: "本机录音启动失败，请检查已有语音服务和录音设备。",
  VOICE_TRANSCRIBE_FAILED: "本次语音转写失败；输入框中的文字保持不变。",
  VOICE_CANCELLED: "本次录音已取消。",
  VOICE_CLOSED: "工作台正在关闭，语音已停止。",
};

export class VoiceBridgeError extends Error {
  constructor(code, status = 409) {
    super(messages[code] ?? messages.VOICE_UNAVAILABLE);
    this.name = "VoiceBridgeError";
    this.code = Object.hasOwn(messages, code) ? code : "VOICE_UNAVAILABLE";
    this.status = status;
  }
}

function publicError(error, fallback) {
  if (error instanceof VoiceBridgeError) return error;
  const detail = String(error?.message ?? "");
  if (/timeout/i.test(detail)) return new VoiceBridgeError(fallback === "VOICE_START_FAILED" ? "VOICE_START_TIMEOUT" : "VOICE_FINAL_TIMEOUT", 504);
  if (/not running|ECONNREFUSED/i.test(detail)) return new VoiceBridgeError("VOICE_SERVICE_UNAVAILABLE", 503);
  if (/token mismatch|occupied|Incompatible ASR|401|403/i.test(detail)) return new VoiceBridgeError("VOICE_SERVICE_AUTH", 503);
  if (/incomplete|byte count|backlog|keep up/i.test(detail)) return new VoiceBridgeError("VOICE_AUDIO_INCOMPLETE", 502);
  if (/cancel/i.test(detail)) return new VoiceBridgeError("VOICE_CANCELLED");
  return new VoiceBridgeError(fallback, 502);
}

function smallFile(filename, limit = 128 * 1024) {
  const info = statSync(filename);
  if (!info.isFile() || info.size > limit) throw new VoiceBridgeError("VOICE_UNAVAILABLE", 503);
  return readFileSync(filename);
}

// Node 26 can erase types but no longer emits the assignments for TS
// parameter properties. Expand only the pinned client's empty constructor,
// in memory, after the source check. Keep one loading path on both runtimes.
export function stripVoiceTypes(filename, text) {
  if (filename === "client.ts") {
    const signature = `constructor(readonly config: VoiceConfig, readonly home: string, readonly configPath: string,
    private onError: (error: Error) => void,
    private recorderCommand?: string[]) {}`;
    text = text.replaceAll("\r\n", "\n");
    if (!text.includes(signature)) throw new VoiceBridgeError("VOICE_ADAPTER_CHANGED", 503);
    text = text.replace(signature, `constructor(config, home, configPath, onError, recorderCommand) {
      this.config = config;
      this.home = home;
      this.configPath = configPath;
      this.onError = onError;
      this.recorderCommand = recorderCommand;
    }`);
  }
  return nodeModule.stripTypeScriptTypes(text, { mode: "strip" });
}

async function reviewedModule(directory, filename) {
  const bytes = smallFile(join(directory, filename));
  if (createHash("sha256").update(bytes).digest("hex") !== reviewedSources[filename]) {
    throw new VoiceBridgeError("VOICE_ADAPTER_CHANGED", 503);
  }
  const source = stripVoiceTypes(filename, bytes.toString("utf8"));
  return import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
}

// This function only reads known local files and imports the reviewed modules.
// It does not contact /health, warm up ASR, or start a microphone/service.
export async function loadExistingVoiceAdapter(runtime) {
  if (typeof nodeModule.stripTypeScriptTypes !== "function" || typeof globalThis.WebSocket !== "function") {
    throw new VoiceBridgeError("VOICE_RUNTIME_UNSUPPORTED", 503);
  }
  if (!runtime || typeof runtime.agentDir !== "string" || !isAbsolute(runtime.agentDir)) {
    throw new VoiceBridgeError("VOICE_CONFIG_UNAVAILABLE", 503);
  }
  const agentDir = resolve(runtime.agentDir);
  const extensionDir = join(agentDir, "extensions", "local-voice");
  const home = join(agentDir, "voice-input");
  const configPath = join(home, "config.json");
  let modules;
  try {
    modules = await Promise.all([reviewedModule(extensionDir, "client.ts"), reviewedModule(extensionDir, "helpers.ts")]);
  } catch (error) {
    if (error instanceof VoiceBridgeError) throw error;
    throw new VoiceBridgeError("VOICE_UNAVAILABLE", 503);
  }
  const [{ VoiceClient }, helpers] = modules;
  let original;
  try {
    smallFile(configPath, 64 * 1024);
    original = helpers.loadConfig(configPath);
  } catch {
    throw new VoiceBridgeError("VOICE_CONFIG_UNAVAILABLE", 503);
  }
  try {
    if (!statSync(join(home, "microphone.py")).isFile()) throw new Error();
    if ((isAbsolute(original.python) || /[\\/]/.test(original.python)) && !statSync(original.python).isFile()) throw new Error();
  } catch {
    throw new VoiceBridgeError("VOICE_RECORDER_MISSING", 503);
  }
  // An explicit Record click may use the user's existing fixed autoStart path.
  // Never run an unreviewed config.serviceCommand through this Web adapter.
  const allowFixedStart = original.autoStart && !original.serviceCommand && existsSync(join(home, "service.py"));
  const config = { ...original, autoStart: Boolean(allowFixedStart), warmup: false };
  delete config.serviceCommand;
  return {
    maxRecordingSeconds: config.maxRecordingSeconds,
    startupTimeoutMs: config.startupTimeoutMs + 15_000,
    finalTimeoutMs: config.finalTimeoutMs + 1_000,
    startupPolicy: allowFixedStart ? "existing-fixed-service" : "connect-existing-service",
    createClient(onError) { return new VoiceClient(config, home, configPath, onError); },
    transcript(text) {
      const cleaned = helpers.cleanTranscript(text);
      try {
        return { text: helpers.normalize(cleaned, helpers.loadVocabulary([join(home, "vocabulary.json")])) };
      } catch {
        return { text: cleaned, warning: "词表暂不可用，已保留原始转写供你修改。" };
      }
    },
  };
}

function interrupted(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const cancel = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener("abort", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

export class VoiceBridge {
  #runtime;
  #load;
  #adapter;
  #preparing;
  #retryAt = 0;
  #availabilityError;
  #state = "unavailable";
  #operation;
  #client;
  #clientToken;
  #lastFailure;
  #lastCancelled;
  #lastResult;
  #resultTimer;
  #closed = false;

  constructor(runtime, { loadAdapter = loadExistingVoiceAdapter } = {}) {
    this.#runtime = runtime;
    this.#load = loadAdapter;
  }

  async #prepare(force = false) {
    if (this.#closed) throw new VoiceBridgeError("VOICE_CLOSED", 503);
    if (this.#adapter) return this.#adapter;
    if (this.#preparing) return this.#preparing;
    if (!force && Date.now() < this.#retryAt) throw this.#availabilityError;
    this.#preparing = Promise.resolve().then(() => this.#load(this.#runtime)).then(adapter => {
      if (this.#closed) throw new VoiceBridgeError("VOICE_CLOSED", 503);
      this.#adapter = adapter;
      this.#availabilityError = undefined;
      if (!this.#operation) this.#state = "idle";
      return adapter;
    }).catch(error => {
      this.#availabilityError = publicError(error, "VOICE_UNAVAILABLE");
      this.#retryAt = Date.now() + 5_000;
      throw this.#availabilityError;
    }).finally(() => { this.#preparing = undefined; });
    return this.#preparing;
  }

  #view() {
    const active = this.#operation;
    const error = this.#lastFailure?.error ?? this.#availabilityError;
    const state = this.#closed ? "unavailable" : this.#state;
    const labels = {
      unavailable: error?.message ?? messages.VOICE_UNAVAILABLE,
      idle: "使用本机已有录音助手；转写后可修改，再由你发送。",
      starting: "正在准备本机录音，请等待“录音中”后再说话。",
      recording: "录音中，点击结束后转写。",
      transcribing: "正在转写，已有输入不会被覆盖。",
      error: error?.message ?? messages.VOICE_TRANSCRIBE_FAILED,
    };
    return {
      available: Boolean(this.#adapter) && !this.#closed,
      state, recordingId: active?.id ?? null,
      message: labels[state], captureMode: "local-helper",
      ...(error && (state === "error" || state === "unavailable") ? { code: error.code } : {}),
    };
  }

  async status() {
    if (!this.#closed) {
      try { await this.#prepare(); } catch { /* Only safe availability diagnostics leave this module. */ }
    }
    return this.#view();
  }

  async start() {
    await this.#prepare(true);
    if (this.#closed) throw new VoiceBridgeError("VOICE_CLOSED", 503);
    if (this.#operation) throw new VoiceBridgeError("VOICE_BUSY");
    const operation = { id: randomUUID(), abort: new AbortController(), timer: null, promise: null };
    this.#operation = operation;
    this.#lastFailure = undefined;
    this.#forgetResult();
    this.#state = "starting";
    const result = { recordingId: operation.id, state: "starting", captureMode: "local-helper" };
    queueMicrotask(() => void this.#begin(operation));
    return result;
  }

  #setTimer(operation, milliseconds, code) {
    clearTimeout(operation.timer);
    operation.timer = setTimeout(() => this.#fail(operation, new VoiceBridgeError(code, 504)), milliseconds);
    operation.timer.unref?.();
  }

  async #begin(operation) {
    if (this.#operation !== operation || this.#closed) return;
    try {
      if (!this.#client) {
        const token = Symbol("voice-client");
        this.#clientToken = token;
        this.#client = this.#adapter.createClient(error => {
          if (this.#clientToken === token && this.#operation) this.#fail(this.#operation, error);
        });
      }
      this.#setTimer(operation, this.#adapter.startupTimeoutMs, "VOICE_START_TIMEOUT");
      await interrupted(this.#client.start(() => {
        if (this.#operation !== operation || operation.abort.signal.aborted) return;
        this.#state = "recording";
        this.#setTimer(operation, this.#adapter.maxRecordingSeconds * 1_000 + 1_000, "VOICE_RECORDING_LIMIT");
      }), operation.abort.signal);
      if (this.#operation === operation && this.#state === "starting") {
        throw new VoiceBridgeError("VOICE_START_FAILED", 502);
      }
    } catch (error) {
      this.#fail(operation, error);
    }
  }

  #dropClient() {
    const client = this.#client;
    this.#client = undefined;
    this.#clientToken = undefined;
    try { client?.shutdown(); } catch { /* Do not expose provider/config errors or tokens. */ }
  }

  #forgetResult() {
    clearTimeout(this.#resultTimer);
    this.#resultTimer = undefined;
    this.#lastResult = undefined;
  }

  #fail(operation, error) {
    if (this.#operation !== operation) return;
    const safe = publicError(error, this.#state === "starting" ? "VOICE_START_FAILED" : "VOICE_TRANSCRIBE_FAILED");
    this.#lastFailure = { id: operation.id, error: safe };
    this.#state = "error";
    this.#operation = undefined;
    clearTimeout(operation.timer);
    operation.abort.abort(safe);
    this.#dropClient();
  }

  async stop({ recordingId } = {}) {
    if (typeof recordingId !== "string" || !recordingId) throw new VoiceBridgeError("VOICE_RECORDING_MISMATCH");
    if (this.#lastResult?.id === recordingId && Date.now() < this.#lastResult.expiresAt) return this.#lastResult.result;
    if (this.#lastFailure?.id === recordingId) throw this.#lastFailure.error;
    const operation = this.#operation;
    if (!operation || operation.id !== recordingId) throw new VoiceBridgeError("VOICE_RECORDING_MISMATCH");
    if (operation.promise) return operation.promise;
    if (this.#state !== "recording") throw new VoiceBridgeError("VOICE_NOT_RECORDING");
    this.#state = "transcribing";
    this.#setTimer(operation, this.#adapter.finalTimeoutMs, "VOICE_FINAL_TIMEOUT");
    operation.promise = (async () => {
      try {
        const data = await interrupted(this.#client.stop(), operation.abort.signal);
        if (this.#operation !== operation) throw new VoiceBridgeError("VOICE_CANCELLED");
        if (typeof data?.text !== "string" || data.text.length > 20_000) throw new VoiceBridgeError("VOICE_TRANSCRIBE_FAILED", 502);
        const transcript = this.#adapter.transcript(data.text);
        const result = { recordingId, text: transcript.text, ...(transcript.warning ? { warning: transcript.warning } : {}) };
        clearTimeout(operation.timer);
        this.#operation = undefined;
        this.#state = "idle";
        this.#lastResult = { id: recordingId, result, expiresAt: Date.now() + 120_000 };
        this.#resultTimer = setTimeout(() => this.#forgetResult(), 120_000);
        this.#resultTimer.unref?.();
        return result;
      } catch (error) {
        const safe = publicError(error, "VOICE_TRANSCRIBE_FAILED");
        this.#fail(operation, safe);
        throw safe;
      }
    })();
    return operation.promise;
  }

  cancel({ recordingId } = {}) {
    if (typeof recordingId !== "string" || !recordingId) throw new VoiceBridgeError("VOICE_RECORDING_MISMATCH");
    const operation = this.#operation;
    if (!operation) {
      if (this.#lastCancelled === recordingId || this.#lastFailure?.id === recordingId || this.#lastResult?.id === recordingId) {
        this.#forgetResult();
        this.#lastFailure = undefined;
        this.#lastCancelled = recordingId;
        this.#state = this.#adapter ? "idle" : "unavailable";
        return { recordingId, cancelled: true };
      }
      throw new VoiceBridgeError("VOICE_RECORDING_MISMATCH");
    }
    if (operation.id !== recordingId) throw new VoiceBridgeError("VOICE_RECORDING_MISMATCH");
    this.#operation = undefined;
    this.#lastCancelled = recordingId;
    this.#forgetResult();
    this.#lastFailure = undefined;
    this.#state = "idle";
    clearTimeout(operation.timer);
    operation.abort.abort(new VoiceBridgeError("VOICE_CANCELLED"));
    // shutdown also aborts the existing client's ASR warmup during Starting.
    // cancel alone does not abort that client's lifetime warmup signal.
    this.#dropClient();
    return { recordingId, cancelled: true };
  }

  close() {
    this.#closed = true;
    const operation = this.#operation;
    this.#operation = undefined;
    if (operation) {
      clearTimeout(operation.timer);
      operation.abort.abort(new VoiceBridgeError("VOICE_CLOSED", 503));
    }
    this.#forgetResult();
    this.#state = "unavailable";
    this.#dropClient();
  }
}
