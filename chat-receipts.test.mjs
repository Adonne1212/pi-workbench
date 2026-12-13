import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ChatReceipts } from "./chat-receipts.mjs";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-receipt-crash-"));
  const database = join(directory, "tasks.sqlite");
  const session = join(directory, "session.jsonl");
  writeFileSync(session, JSON.stringify({ type: "session", version: 3, id: "fixture" }) + "\n");
  let db = new DatabaseSync(database);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let parentId = null;
  return {
    session,
    receipts: new ChatReceipts(db),
    restart() {
      db.close();
      db = new DatabaseSync(database);
      return new ChatReceipts(db);
    },
    appendUser(timestamp, text) {
      const entry = { type: "message", id: "entry-" + timestamp, parentId,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } };
      appendFileSync(session, JSON.stringify(entry) + "\n");
      parentId = entry.id;
      return { id: "user:" + timestamp, text };
    },
  };
}

test("draft provenance needs exactly one global receipt with matching text", t => {
  const {receipts,session} = fixture(t);
  const message = {id:"user:100",text:"整理草稿"};
  const find = () => receipts.globalRequest(message,session);
  assert.equal(find(),undefined);
  for (const id of ["one","two"]) {
    receipts.begin(id,message.text,null,null,session);
    receipts.recordMessage(id,message);
    assert.equal(find(),id === "one" ? id : undefined);
    assert.equal(receipts.globalRequest({...message,text:"其他内容"},session),undefined);
  }
  const other = {...message,id:"user:101"};
  receipts.begin("three",other.text,"task","task",session);
  receipts.recordMessage("three",other);
  assert.equal(receipts.globalRequest(other,session),undefined);
});

test("restart recovers a Pi user entry recorded before the web receipt was saved", async t => {
  const f = fixture(t);
  const text = "请核对之前的要求";
  f.appendUser(100, text);
  f.receipts.begin("crashed-request", text, "A", "A", f.session);
  const message = f.appendUser(101, text);
  const reopened = f.restart();
  await reopened.recover(f.session);
  assert.deepEqual(reopened.replay(reopened.get("crashed-request"), text, "A"), { ok: true, clientMessageId: "crashed-request" });
  assert.equal(reopened.focusOf(message, f.session), "A");
  assert.equal(reopened.focusOf({ id: "user:100", text }, f.session), null);
});

test("an unknown request cannot claim a later same-text user entry after another restart", async t => {
  const f = fixture(t);
  const text = "原样重说一次";
  f.receipts.begin("unknown-request", text, "A", "A", f.session);
  const reopened = f.restart();
  await reopened.recover(f.session);
  assert.throws(() => reopened.replay(reopened.get("unknown-request"), text, "A"), { status: 409 });

  reopened.begin("new-request", text, "B", "B", f.session);
  const message = f.appendUser(102, text);
  const next = f.restart();
  await next.recover(f.session);
  assert.throws(() => next.replay(next.get("unknown-request"), text, "A"), { status: 409 });
  assert.deepEqual(next.replay(next.get("new-request"), text, "B"), { ok: true, clientMessageId: "new-request" });
  assert.equal(next.focusOf(message, f.session), "B");
});

test("a handled shortcut replays its visible outcome after restart", t => {
  const f = fixture(t), id = "resume-on-done";
  f.receipts.begin(id,"继续","A","A",f.session);
  f.receipts.recordShortcut(id,"任务 A 已结项");
  f.receipts.acknowledge(id,true);
  const reopened = f.restart();
  assert.equal(reopened.replay(reopened.get(id),"继续","A").feedback,"任务 A 已结项");
});

test("migration only attributes provably unmoved legacy drafts and freezes that attribution", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE state(id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE chat_requests(id TEXT PRIMARY KEY,body TEXT,expected TEXT,focus TEXT,session TEXT,start_offset INTEGER,end_offset INTEGER,message_id TEXT,state TEXT)");
    const tasks = {a:{revision:1,workflowVersion:2,workspace:{project:"A"}},b:{revision:3,workflowVersion:2,workspace:{project:"B"}}};
    db.prepare("INSERT INTO state VALUES(1,?)").run(JSON.stringify({tasks}));
    for(const id of ["a","b"]) db.prepare("INSERT INTO chat_requests(id,body,focus,message_id,state) VALUES(?,'text',?,?,'sent')").run(id,id,id);
    let receipts = new ChatReceipts(db);
    const message = {id:"a",text:"text"};
    assert.equal(receipts.projectOf(message,null),"A");
    assert.equal(receipts.projectOf({...message,id:"b"},null),null);
    tasks.a.workspace.project="B"; tasks.a.revision++;
    db.prepare("UPDATE state SET body=?").run(JSON.stringify({tasks}));
    receipts=new ChatReceipts(db);
    assert.equal(receipts.projectOf(message,null),"A");
    receipts.begin("next","later","a","a",null);
    assert.equal(receipts.get("next").project,"B");
  } finally {db.close();}
});
