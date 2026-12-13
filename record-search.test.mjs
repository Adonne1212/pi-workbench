import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageAccumulator } from "./rpc-stream.mjs";
import { searchRecords } from "./record-search.mjs";

test("a reply at the window boundary inherits its archived user's project, not the next project's", async () => {
  const dir = await mkdtemp(join(tmpdir(),"pi-search-"));
  try {
    const sessionFile = join(dir,"conversation.jsonl");
    const accumulator = new MessageAccumulator(2);
    const messages = [
      { role:"user", timestamp:1, content:"原问题" },
      { role:"assistant", timestamp:2, content:"跨页命中" },
      { role:"user", timestamp:3, content:"下个项目命中" },
    ];
    for (const m of messages) accumulator.record(m);
    const entries = messages.map((message,i) => ({id:String(i+1),parentId:i ? String(i) : null,type:"message",message}));
    await writeFile(sessionFile,entries.map(e=>JSON.stringify(e)).join("\n"));
    const chat = { branch:"active", accumulator, messages:accumulator.messages, sessionFile,
      receipts:{projectOf:m=>m.id==="user:1" ? "a" : "b",focusOf:()=>null} };
    const store = { projects:{list:()=>["a","b"].map(id=>({id,name:id,roots:[{identity:id}]}))},
      decisions:{history:()=>[]}, read:()=>({tasks:{}}) };
    const find = async project => (await searchRecords(store,chat,{query:"命中",project})).messages.map(hit=>hit.id);
    assert.deepEqual(await find("a"),["assistant:2"]);
    assert.deepEqual(await find("b"),["user:3"]);
    assert.deepEqual(await find(""),["user:3","assistant:2"]);
    await assert.rejects(find("deleted"), {status:409});
  } finally { await rm(dir,{recursive:true,force:true}); }
});
