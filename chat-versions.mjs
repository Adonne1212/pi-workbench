import { readEarlier, transcript } from "./chat-history.mjs";
import { isResumeShortcut } from "./prompt.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, createReadStream, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { firstUserAfter, userText, lfLines, MessageAccumulator } from "./rpc-stream.mjs";

function conflict(message) { return Object.assign(new Error(message), { status: 409 }); }

function sessionPath(home, name) {
  if (typeof name !== "string" || basename(name) !== name || !name.endsWith(".jsonl") || /[:/\\]/.test(name))
    throw conflict("无法识别这个对话版本。");
  return join(home, "main-session", name);
}

export function selectedSession(home) {
  const file = join(home, "tasks.sqlite");
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_selection'").get()) return null;
    const row = db.prepare("SELECT file FROM chat_selection WHERE id=1").get();
    if (!row) return null;
    const selected = sessionPath(home, row.file);
    if (!existsSync(selected)) throw new Error("上次选择的对话版本文件缺失，请先恢复该文件：" + selected);
    return selected;
  } finally { db.close(); }
}

// Scan locally so a long transcript or a tool result never has to fit in one RPC frame.
// Pi timestamps identify existing web messages. Ambiguous legacy timestamps fail closed.
async function originalEntry(file, message) {
  const matches = [];
  for await (const line of lfLines(createReadStream(file))) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type === "message" && entry.message?.role === "user" && entry.message.timestamp === message.at)
      matches.push(entry);
  }
  if (matches.length !== 1 || userText(matches[0].message) !== message.text)
    throw conflict("无法唯一定位这条原消息，请刷新对话后重试。");
  if (Array.isArray(matches[0].message.content) && matches[0].message.content.some(block => block.type !== "text"))
    throw conflict("这条消息包含附件，当前编辑器只支持纯文字。");
  return matches[0].id;
}

export class ChatVersions {
  constructor(store, home) {
    this.db = store.db;
    this.home = home;
    this.pending = null;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_selection(id INTEGER PRIMARY KEY CHECK(id=1), file TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_versions(
        id TEXT PRIMARY KEY, family TEXT NOT NULL, message_id TEXT UNIQUE, file TEXT NOT NULL,
        request_id TEXT UNIQUE, target TEXT, body TEXT, prefix_end INTEGER);
      CREATE INDEX IF NOT EXISTS chat_versions_family ON chat_versions(family);
    `);
  }

  select(file) {
    this.db.prepare("INSERT INTO chat_selection VALUES(1,?) ON CONFLICT(id) DO UPDATE SET file=excluded.file").run(file);
  }

  async currentFile(chat) {
    const { sessionFile } = await chat.request("get_state");
    if (!sessionFile || dirname(resolve(sessionFile)) !== resolve(this.home, "main-session"))
      throw conflict("Pi 尚未保存这段对话，暂时无法编辑。");
    const name = basename(sessionFile);
    sessionPath(this.home, name);
    return name;
  }

  decorate(messages, chat, tasks) {
    const rows = this.db.prepare("SELECT id,family,message_id FROM chat_versions WHERE message_id IS NOT NULL ORDER BY rowid").all();
    const byMessage = new Map(), families = new Map();
    for (const row of rows) {
      byMessage.set(row.message_id, row);
      if (!families.has(row.family)) families.set(row.family, []);
      families.get(row.family).push({ id: row.id });
    }
    return messages.map(message => {
      if (message.role === "user") {
        const session = this.pending ? this.pending.session : chat.sessionFile;
        message = {...message, discussion:chat.receipts.discussionOf(message, session, tasks)};
      }
      const row = byMessage.get(message.id), versions = row && families.get(row.family);
      return versions?.length > 1 ? { ...message, versionId: row.id, versions } : message;
    });
  }

  async load(chat, file) {
    const path = sessionPath(this.home, file);
    if (!existsSync(path)) throw conflict("找不到这个版本的 Pi 会话文件。");
    const result = await chat.request("switch_session", { sessionPath: path });
    if (result.cancelled || await this.currentFile(chat) !== file) throw conflict("Pi 未切换到所选版本。");
    await this.reloadTranscript(chat, path);
  }

  async reloadTranscript(chat, file) {
    await chat.models?.restore(chat);
    await chat.receipts?.recover(file);
    const next = new MessageAccumulator();
    const { messages } = await transcript(chat, file, next);
    next.restore(messages);
    chat.accumulator = next;
    chat.selectSession(file);
  }

  run(chat, key, fn) {
    if (this.pending?.key === key) return this.pending.promise;
    if (this.pending || chat.busy || chat.connection !== "online") throw conflict("请等待当前回复结束再切换对话版本。");
    const visible = Array.from(chat.messages.values()), session = chat.sessionFile;
    const promise = fn().finally(() => { this.pending = null; });
    this.pending = { key, promise, visible, session, branch: chat.branch };
    return promise;
  }

  edit(chat, target, text, requestId) {
    const key = JSON.stringify(["edit", requestId, target, text]);
    if (this.pending?.key === key) return this.pending.promise;
    const saved = this.db.prepare("SELECT * FROM chat_versions WHERE request_id=?").get(requestId);
    if (saved) {
      if (saved.target !== target || saved.body !== text) throw conflict("此发送编号已经用于其他修改。");
      if (saved.message_id) return this.receipt(saved);
      return this.recoverReceipt(saved);
    }
    if (chat.submissions.has(requestId) || chat.receipts?.get(requestId)) throw conflict("该编号已用于发送普通消息。");
    return this.run(chat, key, () => this.fork(chat, target, text, requestId));
  }

  receipt(row) {
    return { ok: true, clientMessageId: row.request_id, messageId: row.message_id, versionId: row.id };
  }

  async recoverReceipt(row) {
    // Only the first user turn after the fork point can be this request. A retry
    // may come from another tab or after restart; it must never move that tab or send again.
    const path = sessionPath(this.home, row.file);
    if (existsSync(path)) {
      const message = await firstUserAfter(path, row.prefix_end);
      if (message && userText(message) === row.body) {
        row.message_id = "user:" + message.timestamp;
        this.db.prepare("UPDATE chat_versions SET message_id=? WHERE id=?").run(row.message_id, row.id);
        return this.receipt(row);
      }
    }
    throw conflict("这次重发的接收状态尚未确认，请先查看对话记录。");
  }

  async fork(chat, target, text, requestId) {
    const message = chat.messages.get(target) ?? await readEarlier(chat, target, { targetOnly: true });
    if (message?.role !== "user") throw conflict("这条消息不在当前对话中，请刷新后重试。");
    if (isResumeShortcut(text)) throw conflict("“继续”会操作任务，请从主输入框发送。");
    if (text.startsWith("/")) {
      const { commands } = await chat.request("get_commands");
      const name = text.slice(1).split(/\s/, 1)[0];
      if (!Array.isArray(commands) || commands.some(command => command.name === name))
        throw conflict("编辑只能重发对话文字。要运行 Pi 命令，请在主输入框单独发送。");
    }
    const source = await this.currentFile(chat);
    const discussion = chat.receipts.discussionOf(message, sessionPath(this.home,source), chat.store.read().tasks);
    if (discussion.kind === "changed")
      throw conflict("原消息的工作区已变更或无法确认。请核对目标后，在对应讨论中另发新消息。");
    const owner = discussion.taskId ?? null;
    this.pending.editingTask = owner;
    const entryId = await originalEntry(sessionPath(this.home, source), message);
    let original = this.db.prepare("SELECT * FROM chat_versions WHERE message_id=?").get(target);
    if (!original) {
      original = { id: randomUUID(), family: randomUUID() };
      this.db.prepare("INSERT INTO chat_versions(id,family,message_id,file) VALUES(?,?,?,?)")
        .run(original.id, original.family, target, source);
    }
    this.select(source);
    let submitted = false;
    const id = randomUUID();
    try {
      const result = await chat.request("fork", { entryId });
      if (result.cancelled) throw conflict("Pi 已取消此次编辑。");
      const file = await this.currentFile(chat);
      if (file === source) throw conflict("Pi 未创建新的对话版本。");
      await this.reloadTranscript(chat, sessionPath(this.home,file));
      const prefix = new Set(chat.messages.keys());
      const path = sessionPath(this.home, file);
      const prefixEnd = existsSync(path) ? statSync(path).size : 0;
      this.db.prepare("INSERT INTO chat_versions(id,family,file,request_id,target,body,prefix_end) VALUES(?,?,?,?,?,?,?)")
        .run(id, original.family, file, requestId, target, text, prefixEnd);
      const response = await chat.send(text, requestId, owner, { historical: true });
      if (response.handled) throw conflict("Pi 将这段文字作为本地命令处理，未生成对话版本。");
      submitted = true;
      for (let attempt = 0; attempt < 100; attempt++) {
        const edited = [...chat.messages.values()].find(item => item.role === "user" && !prefix.has(item.id) && item.text === text);
        if (edited) {
          this.db.exec("BEGIN IMMEDIATE");
          try {
            this.db.prepare("UPDATE chat_versions SET message_id=? WHERE id=?").run(edited.id, id);
            this.select(file);
            this.db.exec("COMMIT");
          } catch (error) { this.db.exec("ROLLBACK"); throw error; }
          return { ok: true, clientMessageId: requestId, messageId: edited.id, versionId: id };
        }
        await delay(25);
      }
      throw conflict("Pi 尚未确认新版消息，请保留草稿并核对本次发送。");
    } catch (error) {
      if (!submitted && !chat.deliveryUnknown && chat.connection === "online" && error.code !== "RPC_TIMEOUT") {
        try {
          if (await this.currentFile(chat) !== source) await this.load(chat, source);
          this.db.prepare("DELETE FROM chat_versions WHERE id=? AND message_id IS NULL").run(id);
        } catch { chat.disconnect(); }
      }
      // Keep the last confirmed session as the restart point if the runtime state
      // cannot be reconciled. No unrelated follow-up may land on an unconfirmed fork.
      if (submitted || chat.deliveryUnknown || error.code === "RPC_TIMEOUT") chat.disconnect();
      throw error;
    }
  }

  switch(chat, target, id) {
    return this.run(chat, JSON.stringify(["switch", target, id]), async () => {
      if (!chat.messages.has(target)) await readEarlier(chat, target, { targetOnly: true });
      const source = await this.currentFile(chat);
      const row = this.db.prepare(`SELECT v.* FROM chat_versions v JOIN chat_versions old ON old.family=v.family
        WHERE old.message_id=? AND v.id=? AND v.message_id IS NOT NULL`).get(target, id);
      if (!row) throw conflict("找不到这条消息的指定版本。");
      if (row.message_id !== target) {
        try { await this.load(chat, row.file); this.select(row.file); }
        catch (error) {
          try { await this.load(chat, source); } catch { chat.disconnect(); }
          throw error;
        }
      }
      return { ok: true, messageId: row.message_id, versionId: row.id };
    });
  }
}
