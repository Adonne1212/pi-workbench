import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";

// Pi's wire protocol is LF-delimited JSON. U+2028/U+2029 are ordinary string data.
export function createJsonLineReader(stream, onRecord, onError = () => {}, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const decoder = new StringDecoder("utf8");
  let buffer = "", dropping = false, closed = false;
  const report = error => { try { onError(error); } catch { /* Error handlers cannot break stream draining. */ } };
  function line(text) {
    if (text.endsWith("\r")) text = text.slice(0, -1);
    if (!text.trim()) return;
    let record;
    try { record = JSON.parse(text); }
    catch { report(new Error("Pi returned an invalid JSON record.")); return; }
    try { onRecord(record); } catch (error) { report(error); }
  }
  function consume(text) {
    if (closed) return;
    buffer += text;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const part = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!dropping) {
        if (Buffer.byteLength(part, "utf8") > maxBytes) report(new Error("Pi JSON record exceeded the size limit."));
        else line(part);
      }
      dropping = false;
    }
    if (Buffer.byteLength(buffer, "utf8") > maxBytes) {
      buffer = "";
      if (!dropping) report(new Error("Pi JSON record exceeded the size limit."));
      dropping = true;
    }
  }
  const data = chunk => consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
  const end = () => { consume(decoder.end()); if (buffer && !dropping) line(buffer); buffer = ""; close(); };
  const error = err => report(err);
  function close() {
    if (closed) return;
    closed = true;
    stream.off("data", data); stream.off("end", end); stream.off("error", error);
    buffer = "";
  }
  stream.on("data", data); stream.on("end", end); stream.on("error", error);
  return { close };
}

export async function* lfLines(stream, maxBytes = 8 * 1024 * 1024, keepCR = false) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      let value = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(value, "utf8") > maxBytes) throw new Error("History record exceeded the size limit.");
      if (!keepCR && value.endsWith("\r")) value = value.slice(0, -1);
      yield value;
    }
    if (Buffer.byteLength(buffer, "utf8") > maxBytes) throw new Error("History record exceeded the size limit.");
  }
  buffer += decoder.end();
  if (Buffer.byteLength(buffer, "utf8") > maxBytes) throw new Error("History record exceeded the size limit.");
  if (buffer) yield !keepCR && buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
}

// Only fixed labels cross the HTTP boundary. Provider errors may include
// endpoint URLs, credentials or request details.
function failureLabel(reason) {
  const text = typeof reason === "string" ? reason : "";
  if (/\b(?:401|403)\b|unauthori|forbidden|authentication|invalid api key/i.test(text)) return "模型访问验证失败";
  if (/\b429\b|rate limit|too many requests/i.test(text)) return "模型请求受限";
  if (/context.{0,32}(?:overflow|length|window)|too many tokens/i.test(text)) return "输入超出模型上下文";
  if (/\b5\d\d\b|service unavailable/i.test(text)) return "模型服务出错";
  if (/connection|connect failed|fetch failed|network|timed? ?out|ECONN|ENOTFOUND|socket hang up/i.test(text)) return "模型连接失败或超时";
  return "模型请求失败";
}

export function modelFailure(message) {
  if (message?.stopReason === "length") return "达到模型长度上限，回复未完成";
  if (message?.stopReason === "error") return failureLabel(message.errorMessage);
}

export function modelEvent(event) {
  if (event.type === "auto_retry_start") return { status:"retrying" };
  const message = event.message;
  if (event.type !== "message_end" || message?.role !== "assistant") return;
  const reason = modelFailure(message);
  if (reason) return { status:"failed", reason };
  if (["stop","toolUse"].includes(message.stopReason)) return { status:"responded" };
}

export class MessageAccumulator {
  compacted = false;
  constructor(limit = 120) { this.limit = limit; this.messages = new Map(); this.partial = null; }
  restore(messages) {
    // Persisted entries are final, including errors without any reply text.
    // A live update may already have arrived while reading this snapshot.
    for (const message of messages ?? []) this.record(message, true, true);
  }
  record(message, terminal = false, onlyIfMissing = false) {
    if (message?.role === "compactionSummary") this.compacted = true;
    if (!["user", "assistant"].includes(message?.role) || !Number.isFinite(message.timestamp)) return;
    const content = message.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter(block => block?.type === "text").map(block => String(block.text ?? "")).join("\n") : "";
    const reason = message.role === "assistant" && terminal && modelFailure(message);
    const error = Boolean(reason);
    const id = message.role + ":" + message.timestamp;
    if (onlyIfMissing && this.messages.has(id)) return;
    if (!text.trim() && !error) return;
    this.messages.set(id, { id, role: message.role, at: message.timestamp, error,
      text: error ? [text, reason + "。"].filter(Boolean).join("\n\n") : text });
    while (this.messages.size > this.limit) this.messages.delete(this.messages.keys().next().value);
  }
  handle(event) {
    if (event.type === "message_start") {
      if (event.message?.role === "assistant") this.partial = structuredClone(event.message);
      this.record(event.message);
    } else if (event.type === "message_update") {
      // Compatibility with older fixtures/SDK emitters, without requiring that field.
      if (event.message) { this.partial = structuredClone(event.message); this.record(this.partial); return; }
      const update = event.assistantMessageEvent;
      if (!this.partial || !update || !Number.isInteger(update.contentIndex) || update.contentIndex < 0 || update.contentIndex > 1024) return;
      if (!Array.isArray(this.partial.content)) this.partial.content = [];
      const index = update.contentIndex;
      if (update.type === "text_start") this.partial.content[index] = { type: "text", text: "" };
      else if (update.type === "text_delta") {
        const block = this.partial.content[index];
        if (block?.type !== "text") this.partial.content[index] = { type: "text", text: "" };
        this.partial.content[index].text += String(update.delta ?? "");
      } else if (update.type === "text_end") this.partial.content[index] = { type: "text", text: String(update.content ?? "") };
      this.record(this.partial);
    } else if (event.type === "message_end") {
      this.record(event.message, true);
      if (event.message?.role === "assistant") this.partial = null;
    }
  }
}

export async function firstUserAfter(file, start, limit) {
  if (limit != null && limit <= start) return null;
  const stream = createReadStream(file, limit == null ? { start } : { start, end: limit - 1 });
  for await (const line of lfLines(stream)) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type === "message" && entry.message?.role === "user") return entry.message;
  }
  return null;
}

export function userText(message) {
  return typeof message.content === "string" ? message.content :
    (message.content ?? []).filter(block => block.type === "text").map(block => block.text).join("\n");
}
