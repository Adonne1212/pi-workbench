import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibilityVersion } from './store.mjs';
import { MessageAccumulator } from "./rpc-stream.mjs";
import { recallDiscussion, searchRecords } from "./record-search.mjs";

test("Pi recall requires the original task and workspace and returns only past text from that task", () => {
  const tasks = {a:{id:"a",workspace:{project:"root"}},b:{id:"b",workspace:{project:"root"}}};
  const receipts = {discussionOf: m => ({taskId:({"user:1":"a","user:5":"b","user:9":"a"})[m.id]})};
  const entry = (role,timestamp,content) => ({type:"message",message:{role,timestamp,content}});
  const branch = [
    entry("user",1,"最初提问"), entry("toolResult",2,"工具内容"),
    entry("assistant",3,[{type:"thinking",thinking:"不可见"},{type:"text",text:"回忆答复"}]),
    {type:"compaction",summary:"跨项目摘要"}, entry("user",5,"同目录其他任务"),
    entry("assistant",6,"其他回答"),entry("user",7,"无归属"),entry("assistant",8,"无归属回答"),
    entry("user",9,"本轮提问")
  ];
  const binding = {id:"a",project:"root"};
  const read = query => recallDiscussion(branch,receipts,"session",tasks,binding,query);
  assert.deepEqual(read().messages.map(m=>m.excerpt),["最初提问","回忆答复"]);
  assert.deepEqual(read("答复").messages.map(m=>m.id),["assistant:3"]);
  assert.throws(()=>recallDiscussion(branch,receipts,"session",tasks,null));
  branch.splice(1,0,...Array.from({length:12},(_,i)=>entry("assistant",100+i,"片段"+i)));
  assert.equal(read().more,true);
  assert.equal(read().messages.length,8);
  assert.equal(read().messages[0].id,"user:1");
  tasks.a.workspace.project="moved";
  assert.throws(()=>read());
});

test("report search filters by project, excludes hidden tasks and labels old runs",async()=>{
  const task={id:"one",title:"书目",workspace:{project:"a"},status:"ready",report:{runId:"r1",at:10,summary:"结果-Alpha"}};
  const chat={branch:"one",messages:new Map()};
  const store={projects:{list:()=>["a","b"].map(id=>({id,name:id,roots:[{identity:id}]}))},
    decisions:{history:()=>[]},read:()=>({tasks:{one:task}})};
  const hits=async project=>(await searchRecords(store,chat,{query:"alpha",project})).reports;
  assert.equal((await hits("a"))[0].historical,false);
  assert.deepEqual(await hits("b"),[]);
  task.status="queued";
  assert.equal((await hits(""))[0].historical,true);
  task.status="ready";
  task.hiddenAtVersion=visibilityVersion(task);
  assert.deepEqual(await hits(""),[]);
});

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
    const task = {id:"one",title:"报告",status:"queued",workspace:{project:"a"},report:{summary:"旧结论",next:"旧安排"}};
    store.read=()=>({tasks:{one:task}});
    chat.receipts.discussionOf=m=>m.id==="user:1"?{kind:"task",taskId:"one"}:{kind:"global"};
    const review = (taskId,query="")=>searchRecords(store,chat,{query,project:"",taskId});
    assert.deepEqual((await review("one")).messages.map(m=>m.id),["user:1","assistant:2"]);
    assert.deepEqual((await review("one","命中")).messages.map(m=>m.id),["assistant:2"]);
    await assert.rejects(review("unknown"),{status:409});
    const results=async()=> (await searchRecords(store,chat,{query:"旧结论",project:""})).tasks;
    assert.deepEqual(await results(),[]);
    task.status="ready";
    assert.equal((await results())[0].taskId,task.id);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
