import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MessageAccumulator } from "./rpc-stream.mjs";
import { transcript, readEarlier } from "./chat-history.mjs";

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
