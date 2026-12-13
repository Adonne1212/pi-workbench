import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MessageAccumulator } from "./rpc-stream.mjs";
import { transcript, readEarlier } from "./chat-history.mjs";

test("summary-only context restores the active branch even without a visible paging anchor", async () => {
  const dir = await mkdtemp(join(tmpdir(),"pi-summary-"));
  try {
    const file = join(dir,"short.jsonl");
    const entries = [
      {type:"session",id:"s"},
      {type:"message",id:"u",parentId:null,message:{role:"user",timestamp:1,content:"原问题"}},
      {type:"message",id:"old",parentId:"u",message:{role:"assistant",timestamp:2,content:"旁支内容"}},
      {type:"message",id:"a",parentId:"u",message:{role:"assistant",timestamp:3,content:"当前回答"}},
      {type:"compaction",id:"c",parentId:"a",firstKeptEntryId:"c",summary:"内部摘要"}
    ];
    await writeFile(file,entries.map(e=>JSON.stringify(e)).join("\n")+"\n");
    const accumulator=new MessageAccumulator();
    const context={messages:[{role:"compactionSummary",summary:"内部摘要"}]};
    const chat={accumulator,sessionFile:file,request:async()=>context};
    accumulator.restore((await transcript(chat,file,accumulator)).messages);
    assert.deepEqual([...accumulator.messages.values()].map(m=>m.text),["原问题","当前回答"]);
    assert.equal(accumulator.compacted,false);
    assert.deepEqual(await readEarlier(chat,"user:1"),{messages:[],more:false});
    assert.equal(context.messages.length,1);
    const fallback=new MessageAccumulator();
    entries[2].parentId="u";
    entries[3].parentId="old";
    entries[2].message.timestamp=3;
    await writeFile(file,entries.map(e=>JSON.stringify(e)).join("\n")+"\n");
    context.messages.push(entries[3].message);
    fallback.restore((await transcript(chat,file,fallback)).messages);
    assert.deepEqual([...fallback.messages.values()].map(m=>m.text),["当前回答"]);
    assert.equal(fallback.compacted,true);
    await assert.rejects(readEarlier({...chat,accumulator:fallback},"assistant:3"),{status:409});
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("large CRLF sessions read the active tail and old UTF-8 ranges without a full RPC response", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-pages-"));
  try {
    const file = join(dir,"long.jsonl");
    const entries = [{type:"session",id:"session"}];
    for (let i=0; i<140; i++) {
      entries.push({type:"message",id:"m"+i,parentId:i ? entries.at(-1).id : null,
        message:{role:"user",timestamp:i,content:"中文\u2028段落 " + i}});
      if (i<9) entries.push({type:"message",id:"tool"+i,parentId:"m"+i,
        message:{role:"toolResult",timestamp:i,content:"x".repeat(1024*1024)}});
    }
    await writeFile(file,entries.map(e=>JSON.stringify(e)).join("\r\n"));
    const accumulator = new MessageAccumulator();
    const chat = {accumulator,sessionFile:file,request(){assert.fail("oversized request");}};
    const {messages} = await transcript(chat,file,accumulator);
    assert.equal(messages.length,120);
    for (const m of messages) accumulator.record(m);
    const page = await readEarlier(chat,"user:40");
    assert.equal(page.messages.length,40);
    assert.equal(page.messages[39].text,"中文\u2028段落 39");
    assert.equal(page.more,false);
    await assert.rejects(readEarlier(chat,"user:999"),{status:409});
  } finally { await rm(dir,{recursive:true,force:true}); }
});
