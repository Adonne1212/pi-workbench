import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelHealth } from "./model-health.mjs";

// Pi model objects can contain provider headers, URLs and other private fields.
// Only advertise a usable provider/id pair, never pass through registry objects.
export function modelKey(model) {
  const { provider, id } = model ?? {};
  if (typeof provider !== "string" || typeof id !== "string" ||
      !/^[\w][\w.-]{0,99}$/.test(provider) || !/^[\w][\w.:@+/-]{0,299}$/.test(id)) return null;
  return provider + "/" + id;
}

function conflict(message, code = "MODEL_CHANGED") {
  return Object.assign(new Error(message), { status: 409, code });
}

function savePin(home, key) {
  const file = join(home, "model.txt"), temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, key + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } catch {
    try { unlinkSync(temp); } catch {}
    throw conflict("模型选择未保存，请检查工作台数据目录的写入权限。");
  }
}

export class WorkbenchModels {
  key = null;
  changing = false;
  constructor(runtime, store) {
    this.runtime = runtime;
    this.store = store;
    this.pin = runtime.model || "";
    // An old web process may have stopped before its next dispatch.
    store.update(state => { state.webModel = null; });
  }

  async available(chat) {
    const { models } = await chat.request("get_available_models");
    if (!Array.isArray(models)) throw conflict("Pi 未返回模型目录，请检查 Pi CLI 版本。");
    return [...new Set(models.map(modelKey).filter(Boolean))].sort();
  }

  async activate(chat, key) {
    const slash = key.indexOf("/");
    await chat.request("set_model", { provider: key.slice(0, slash), modelId: key.slice(slash + 1) });
    if (modelKey((await chat.request("get_state")).model) !== key)
      throw conflict("Pi 返回的模型与所选模型不一致，请重新选择。");
  }

  commit(chat, key) {
    // Hand the verified selection to the scheduler in the Pi child. A running
    // worker already has its own immutable provider/model in its environment.
    this.store.update(state => { state.webModel = key; });
    this.key = key;
    this.health = modelHealth({ agentDir: this.runtime.agentDir, model: key });
    chat.model = key ? key.slice(key.indexOf("/") + 1) : "";
    chat.lastModelResponse = chat.modelResponse = { status: "unknown" };
  }

  async initialize(chat, model) {
    const actual = modelKey(model);
    const key = this.pin || actual;
    try {
      if (key && (await this.available(chat)).includes(key)) {
        if (key !== actual) await this.activate(chat, key);
        this.commit(chat, key);
        return;
      }
    } catch { /* Keep local work accessible when credentials or the pin are stale. */ }
    this.commit(chat, null);
  }

  async restore(chat) {
    // Forking or opening old Pi sessions can restore a historical provider.
    if (!this.key) return;
    try {
      if (modelKey((await chat.request("get_state")).model) !== this.key) await this.activate(chat, this.key);
    } catch {
      this.commit(chat, null);
      throw conflict("切换对话版本后无法确认模型。请重新选定模型后再发送。");
    }
  }

  check(expected) {
    if (this.changing || (expected !== undefined && expected !== this.key))
      throw conflict("模型已变化，请核对当前模型后再操作。");
    if (!this.key) throw conflict("请先在「模型」中接入并选择可用模型。", "MODEL_REQUIRED");
  }

  async requireReady(expected) {
    this.check(expected);
    const key = this.key;
    if (this.health && !await this.health.refresh())
      throw conflict("模型服务暂不可用，操作尚未执行。请检查本机转发和模型服务后重试。", "MODEL_UNAVAILABLE");
    this.check(key);
  }

  async change(chat, versions, { key, expectedModel }) {
    if (this.runtime.modelLocked) throw conflict("启动环境已指定模型。请先移除 PI_WORKBENCH_MODEL 并重启。");
    if (expectedModel !== this.key || this.changing) throw conflict("当前模型已有变化，请重新打开模型选择。");
    if (chat.busy || chat.compactRequest || versions.pending || chat.connection !== "online")
      throw conflict("请等当前对话或整理完成后再切换模型。");
    if (Object.values(this.store.read().tasks).some(task => task.status === "queued" && task.queuedModel !== key))
      throw conflict("仍有排队任务。请等它们开始执行，或逐项暂停后再切换，以免转交给其他模型。");
    this.changing = true;
    const prior = this.key;
    try {
      if (!(await this.available(chat)).includes(key)) throw conflict("Pi 尚未配置这个模型，请核对本机授权。");
      try {
        await this.activate(chat, key);
        savePin(this.runtime.home, key);
      } catch (error) {
        // A timed-out RPC can still complete later. Do not risk sending data
        // to another provider while its outcome is unknown.
        if (!prior || error.code === "RPC_TIMEOUT") this.commit(chat, null);
        else {
          try { await this.activate(chat, prior); }
          catch { this.commit(chat, null); }
        }
        throw error;
      }
      this.pin = key;
      this.commit(chat, key);
      return { key };
    } finally { this.changing = false; }
  }
}
