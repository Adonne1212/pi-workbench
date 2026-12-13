import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PiConversation } from "./web.mjs";

function fakeChild() {
  const child = new EventEmitter(), commands = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(data, encoding, callback) { commands.push(JSON.parse(data.toString())); callback(); } });
  const reply = (command, data) => child.stdout.write(JSON.stringify({ type: "response", id: command.id, success: true, data }) + "\n");
  return { child, commands, reply };
}

test("only live assistant outcomes change model feedback and retries settle independently of Pi", async () => {
  const f = fakeChild(), chat = new PiConversation(f.child,"fixture");
  try {
    f.reply(f.commands[0],{});
    f.reply(f.commands[1],{messages:[{role:"assistant", timestamp:1, stopReason:"stop", content:"旧回复"}]});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(chat.modelResponse.status,"unknown");
    const end = (stopReason,errorMessage) => chat.handle({type:"message_end",message:{role:"assistant",timestamp:2,content:"部分回复",stopReason,errorMessage}});
    end("error","ECONNRESET private diagnostic");
    assert.equal(chat.connection,"online");
    assert.equal(chat.messages.get("assistant:2").text,"部分回复\n\n模型连接失败或超时。");
    chat.handle({type:"auto_retry_start"});
    assert.equal(chat.modelResponse.status,"retrying");
    end("aborted");
    chat.handle({type:"agent_settled"});
    assert.deepEqual(chat.modelResponse,{status:"failed",reason:"模型连接失败或超时"});
    chat.handle({type:"auto_retry_start"});
    end("stop");
    chat.handle({type:"agent_settled"});
    assert.equal(chat.modelResponse.status,"responded");
  } finally { chat.disconnect(); chat.reader.close(); f.child.stdout.destroy(); f.child.stderr.destroy(); f.child.stdin.destroy(); }
});

test("a late initialization snapshot cannot turn a settled conversation busy or overwrite live text", async () => {
  const f = fakeChild(); const chat = new PiConversation(f.child, "fixture");
  try {
    f.reply(f.commands.find(c => c.type === "get_state"), { isStreaming: true });
    f.child.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", timestamp: 10, content: "当前最终文本" } }) + "\n");
    f.child.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
    f.reply(f.commands.find(c => c.type === "get_messages"), { messages: [{ role: "assistant", timestamp: 10, content: "过时快照" }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(chat.connection, "online"); assert.equal(chat.busy, false);
    assert.equal(chat.messages.get("assistant:10").text, "当前最终文本");
  } finally { chat.disconnect(); chat.reader.close(); f.child.stdout.destroy(); f.child.stderr.destroy(); f.child.stdin.destroy(); }
});

test("Strata diagnostic survives cancellation and settlement; manual retry completes without an agent turn", async () => {
  const f = fakeChild(), db = new DatabaseSync(":memory:"), chat = new PiConversation(f.child,"fixture",db);
  try {
    f.reply(f.commands.find(c => c.type === "get_state"),{sessionFile:"first.jsonl"});
    f.reply(f.commands.find(c => c.type === "get_messages"),{messages:[]});
    await new Promise(resolve=>setImmediate(resolve));
    chat.handle({type:"compaction_start",reason:"overflow"});
    chat.handle({type:"extension_ui_request",method:"notify",notifyType:"error",message:"Strata compaction failed: generation hit the token cap (private diagnostic)"});
    chat.handle({type:"compaction_end",reason:"overflow",aborted:true,willRetry:false});
    assert.equal(chat.busy,true);
    chat.handle({type:"agent_settled"});
    chat.selectSession("other.jsonl");
    assert.equal(chat.compaction,null);
    chat.selectSession("first.jsonl");
    assert.equal(chat.compaction.phase,"failed"); assert.equal(chat.compaction.message,"摘要触及模型的输出上限");
    chat.compact(); assert.equal(chat.busy,true);
    assert.throws(()=>chat.compact(),/等待/);
    chat.handle({type:"compaction_end",reason:"manual",result:{summary:"synthetic"},willRetry:false});
    f.reply(f.commands.at(-1),{summary:"synthetic"});
    assert.equal(chat.compaction.phase,"succeeded"); assert.equal(chat.busy,false);
    chat.handle({type:"compaction_start",reason:"threshold"});
    chat.handle({type:"compaction_end",reason:"threshold",aborted:true});
    assert.equal(chat.compaction.phase,"cancelled");
    chat.handle({type:"compaction_start",reason:"overflow"});
    chat.handle({type:"compaction_end",reason:"overflow",result:{summary:"synthetic"},willRetry:true});
    assert.match(chat.compaction.message,/重试上一轮/); assert.equal(chat.busy,true);
  } finally { chat.disconnect(); chat.reader.close(); f.child.stdout.destroy(); f.child.stderr.destroy(); f.child.stdin.destroy(); db.close(); }
});

test("uncertain delivery preserves the busy gate and one retry ID until real settled", async () => {
  const f = fakeChild(); const chat = new PiConversation(f.child, "fixture");
  try {
    f.reply(f.commands.find(c => c.type === "get_state"), { isStreaming: false });
    f.reply(f.commands.find(c => c.type === "get_messages"), { messages: [] });
    await new Promise(resolve => setImmediate(resolve));
    let prompts = 0;
    chat.request = async () => { prompts++; const error = new Error("timeout"); error.code = "RPC_TIMEOUT"; throw error; };
    await assert.rejects(chat.send("同一条消息", "test-id-001"));
    assert.equal(chat.busy, true); assert.equal(chat.deliveryUnknown, true);
    await assert.rejects(chat.send("同一条消息", "test-id-001")); assert.equal(prompts, 1);
    await assert.rejects(chat.send("重复新请求", "test-id-002"), /正在处理/);
    chat.handle({ type: "agent_settled" }); assert.equal(chat.busy, false); assert.equal(chat.deliveryUnknown, false);
  } finally { chat.disconnect(); chat.reader.close(); f.child.stdout.destroy(); f.child.stderr.destroy(); f.child.stdin.destroy(); }
});
