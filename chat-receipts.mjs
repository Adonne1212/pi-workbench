import { statSync } from "node:fs";
import { firstUserAfter, userText } from "./rpc-stream.mjs";

// A request identity survives page and Pi restarts. The in-flight promise stays in PiConversation.
export class ChatReceipts {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS chat_requests (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, expected TEXT NOT NULL, focus TEXT,
      session TEXT, start_offset INTEGER, end_offset INTEGER, message_id TEXT, state TEXT NOT NULL, project TEXT);
      CREATE TABLE IF NOT EXISTS shortcut_replies (id TEXT PRIMARY KEY, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_requests_message ON chat_requests(message_id)`);
    const hasTasks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='state'").get();
    const projectQuery = "SELECT json_extract(task.value,'$.workspace.project') FROM state,json_each(state.body,'$.tasks') AS task WHERE task.key=";
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("PRAGMA table_info(chat_requests)").all().some(column => column.name === "project")) {
        db.exec("ALTER TABLE chat_requests ADD COLUMN project TEXT");
        // Revision one in the draft workflow cannot have been rebound. Later revisions lack historical provenance.
        if (hasTasks) db.exec("UPDATE chat_requests SET project=(" + projectQuery +
          "chat_requests.focus AND json_extract(task.value,'$.workflowVersion')=2 AND json_extract(task.value,'$.revision')=1)");
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    this.hasTasks = Boolean(hasTasks);
    const project = hasTasks ? "(" + projectQuery + "?)" : "NULL";
    this.insert = db.prepare("INSERT INTO chat_requests(id,body,expected,focus,session,start_offset,state,project) " +
      "VALUES(?,?,?,?,?,?,'pending'," + project + ")");
    this.owners = db.prepare("SELECT id,focus,session,project FROM chat_requests WHERE message_id=? AND body=?");
  }

  get(id) { return this.db.prepare("SELECT * FROM chat_requests WHERE id=?").get(id); }

  begin(id, body, expectedFocus, focus, session) {
    const start = session ? statSync(session, { throwIfNoEntry: false })?.size || 0 : null;
    // The next request ends the previous request's evidence window, even when both have identical text.
    this.db.prepare("UPDATE chat_requests SET end_offset=? WHERE session=? AND end_offset IS NULL AND message_id IS NULL AND state IN ('sent','pending')")
      .run(start, session ?? null);
    this.insert.run(id, body, JSON.stringify([expectedFocus !== undefined, expectedFocus]), focus, session ?? null, start,
      ...(this.hasTasks ? [focus] : []));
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

  focusOf(message, session) { return this.owner(message, session, "focus"); }
  projectOf(message, session) { return this.owner(message, session, "project"); }

  matching(message, session) {
    const rows = this.owners.all(message.id, message.text);
    const local = rows.filter(row => row.session === session);
    // Forks retain prefix messages whose receipts belong to the parent file.
    return local.length ? local : rows;
  }

  globalRequest(message, session) {
    const rows = this.matching(message, session);
    if (rows.length === 1 && rows[0].focus === null && rows[0].project === null) return rows[0].id;
  }

  discussionOf(message, session, tasks) {
    const rows = this.matching(message, session);
    if (!rows.length) return { kind:"legacy" };
    const {focus, project} = rows[0];
    if (rows.some(row => row.focus !== focus || row.project !== project)) return { kind:"changed" };
    if (!focus && !project) return { kind:"global" };
    if (!project || tasks[focus]?.workspace.project !== project) return { kind:"changed" };
    return { kind:"task", taskId:focus };
  }

  owner(message, session, field) {
    const owners = new Set(this.matching(message, session).map(row => row[field]));
    return owners.size === 1 ? [...owners][0] : null;
  }
}
