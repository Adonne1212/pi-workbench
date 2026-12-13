import { createReadStream, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { lfLines, MessageAccumulator } from "./rpc-stream.mjs";

function unavailable() {
  return Object.assign(new Error("无法确认当前版本的历史位置，请刷新对话后重试。"), { status: 409 });
}

// Keep byte ranges, never old tool payloads or all message bodies. The log
// is append-only. A fork/switch replaces the accumulator and its index.
const indexes = new WeakMap();
async function indexBranch(file, active) {
  const nodes = new Map();
  const display = new MessageAccumulator(1);
  let anchor, offset = 0;
  for await (const line of lfLines(createReadStream(file), undefined, true)) {
    const size = Buffer.byteLength(line);
    const start = offset;
    offset += size + 1;
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (!entry.id || entry.type === "session") continue;
    if (nodes.has(entry.id)) throw unavailable();
    display.messages.clear();
    if (entry.type === "message") display.record(entry.message, true);
    const message = display.messages.values().next().value;
    // On fresh open Pi uses the last entry. During live navigation start
    // from an actual visible message, never from an unrelated sibling.
    if (!active || (message && active.messages.get(message.id)?.text === message.text)) anchor = entry.id;
    nodes.set(entry.id, { parent: entry.parentId, range: message && { start, size, id: message.id, entry: entry.id } });
  }
  const ranges = [];
  while (anchor) {
    const node = nodes.get(anchor);
    if (!node) throw unavailable();
    nodes.delete(anchor);
    if (node.range) ranges.push(node.range);
    anchor = node.parent;
  }
  ranges.reverse();
  const positions = new Map();
  ranges.forEach(({id}, i) => positions.set(id, positions.has(id) ? -1 : i));
  return { file, ranges, positions };
}

async function readRange(index, start, end) {
  const file = await open(index.file, "r");
  const messages = [];
  try {
    for (const row of index.ranges.slice(start, end)) {
      if (index.positions.get(row.id) === -1) throw unavailable();
      const bytes = Buffer.alloc(row.size);
      let n = 0;
      while (n < bytes.length) {
        const { bytesRead } = await file.read(bytes, n, bytes.length - n, row.start + n);
        if (!bytesRead) throw unavailable();
        n += bytesRead;
      }
      const entry = JSON.parse(bytes.toString("utf8"));
      if (entry.id !== row.entry || entry.type !== "message" || entry.message.role + ":" + entry.message.timestamp !== row.id)
        throw unavailable();
      messages.push(entry.message);
    }
    return messages;
  } finally { await file.close(); }
}

// Pi's RPC exposes the model context, which can be only a summary after
// compaction. Restore the visible branch from the log in that case. Large
// sessions use the same bounded tail without risking an oversized RPC frame.
export async function transcript(chat, file, accumulator) {
  const size = file && statSync(file, { throwIfNoEntry:false })?.size;
  let context;
  if (!size || size < 6 * 1024 * 1024) {
    context = await chat.request("get_messages");
    if (!size || !context.messages?.some(m => m.role === "compactionSummary")) return context;
  }
  try {
    const index = await indexBranch(file);
    const messages = await readRange(index, Math.max(0, index.ranges.length - accumulator.limit), index.ranges.length);
    indexes.set(accumulator, index);
    return {messages};
  } catch (error) {
    // Conflicting historical anchors must not disconnect an otherwise
    // usable Pi process. Keep its confirmed tail and reject ambiguous paging.
    if (context && error.status === 409) return context;
    throw error;
  }
}

export async function readEarlier(chat, before, { targetOnly = false } = {}) {
  const active = chat.accumulator;
  const file = chat.sessionFile;
  if (!file || !before) throw unavailable();
  let index = indexes.get(active);
  if (!index || index.file !== file || !index.positions.has(before)) {
    index = await indexBranch(file, active);
    indexes.set(active, index);
  }
  const end = index.positions.get(before);
  if (!(end >= 0)) throw unavailable();
  const start = targetOnly ? end : Math.max(0, end - 50);
  const display = new MessageAccumulator();
  for (const message of await readRange(index, start, targetOnly ? end + 1 : end)) display.record(message, true);
  if (active !== chat.accumulator || file !== chat.sessionFile) throw unavailable();
  if (targetOnly) return display.messages.get(before);
  return { messages: [...display.messages.values()], more: start > 0 };
}
