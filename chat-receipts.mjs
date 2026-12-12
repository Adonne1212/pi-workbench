import { statSync } from "node:fs";
import { firstUserAfter, userText } from "./rpc-stream.mjs";

// A request identity survives page and Pi restarts. The in-flight promise stays in PiConversation.
export class ChatReceipts {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS chat_requests (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, expected TEXT NOT NULL, focus TEXT,
      session TEXT, start_offset INTEGER, end_offset INTEGER, message_id TEXT, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shortcut_replies (id TEXT PRIMARY KEY, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_requests_message ON chat_requests(message_id)`);
    this.owners = db.prepare("SELECT focus,session FROM chat_requests WHERE message_id=? AND body=?");
  }

  get(id) { return this.db.prepare("SELECT * FROM chat_requests WHERE id=?").get(id); }

  begin(id, body, expectedFocus, focus, session) {
    const start = session ? statSync(session, { throwIfNoEntry: false })?.size || 0 : null;
    // The next request ends the previous request's evidence window, even when both have identical text.
    this.db.prepare("UPDATE chat_requests SET end_offset=? WHERE session=? AND end_offset IS NULL AND message_id IS NULL AND state IN ('sent','pending')")
      .run(start, session ?? null);
    this.db.prepare("INSERT INTO chat_requests(id,body,expected,focus,session,start_offset,state) VALUES(?,?,?,?,?,?,'pending')")
      .run(id, body, JSON.stringify([expectedFocus !== undefined, expectedFocus]), focus, session ?? null, start);
  }

  async recover(session) {
    if (!session) return;
    const rows = this.db.prepare("SELECT * FROM chat_requests WHERE session=? AND message_id IS NULL AND state IN ('sent','pending') ORDER BY rowid").all(session);
    for (const row of rows) {
      let message;
      try { message = await firstUserAfter(session, row.start_offset, row.end_offset); }
      catch { /* No readable transcript evidence. Preserve the original RPC outcome. */ }
      if (message && Number.isFinite(message.timestamp) && userText(message) === row.body) {
        this.recordMessage(row.id, { id: "user:" + message.timestamp, text: row.body });
      } else {
        this.db.prepare("UPDATE chat_requests SET state=? WHERE id=? AND message_id IS NULL")
          .run(row.state === "sent" ? "acknowledged" : "unknown", row.id);
      }
    }
  }

  replay(row, body, expectedFocus) {
    const conflict = message => Object.assign(new Error(message), { status: 409 });
    if (row.body !== body || row.expected !== JSON.stringify([expectedFocus !== undefined, expectedFocus]))
      throw conflict("同一发送编号不能用于不同内容或任务。");
    if (["pending","unknown"].includes(row.state)) throw Object.assign(conflict("这条消息曾经提交，接收结果尚未确认。请先核对对话和任务记录，避免重复执行。"), { code: "CHAT_DELIVERY_UNKNOWN" });
    return { ok: true, clientMessageId: row.id, ...(row.state === "handled" && { handled: true, ...this.shortcut(row.id) }) };
  }

  shortcut(id) {
    return this.db.prepare("SELECT text AS feedback FROM shortcut_replies WHERE id=?").get(id) || {};
  }

  recordShortcut(id, text) {
    this.db.prepare("INSERT OR REPLACE INTO shortcut_replies VALUES(?,?)").run(id, text);
  }

  recordMessage(id, message) {
    this.db.prepare("UPDATE chat_requests SET message_id=?,state='sent' WHERE id=? AND body=?")
      .run(message.id, id, message.text);
  }

  acknowledge(id, handled) {
    this.db.prepare("UPDATE chat_requests SET state=? WHERE id=?").run(handled ? "handled" : "sent", id);
  }

  rejected(id) { this.db.prepare("DELETE FROM chat_requests WHERE id=? AND state='pending'").run(id); }

  focusOf(message, session) {
    const rows = this.owners.all(message.id, message.text);
    const local = rows.filter(row => row.session === session);
    // Forked sessions retain prefix messages. Ambiguous and pre-upgrade messages belong to global discussion.
    const owners = new Set((local.length ? local : rows).map(row => row.focus));
    return owners.size === 1 ? [...owners][0] : null;
  }
}
