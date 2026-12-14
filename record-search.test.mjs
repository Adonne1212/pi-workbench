import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { literalMatches, reportPassages } from "./web/report-search.js";
import { visibilityVersion } from './store.mjs';
import { MessageAccumulator } from "./rpc-stream.mjs";
import { recallDiscussion, recallResults, searchRecords } from "./record-search.mjs";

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

test("Pi continues a long turn without dropping early answers or following an unrelated branch",()=>{
  const tasks={a:{id:"a",workspace:{project:"root"}}},binding={id:"a",project:"root"};
  const receipts={discussionOf:m=>({taskId:m.text==="不相关"?"b":"a"})};
  const entry=(id,role,content)=>({id:"entry-"+id,type:"message",message:{timestamp:id,role,content}});
  const branch=[entry(1,"user","前一轮"),entry(2,"user","不相关"),entry(3,"assistant","其他任务的回答"),
    entry(4,"user","原问题"),...Array.from({length:18},(_,i)=>entry(i+5,"assistant","答复"+i)),entry(23,"user","现在")];
  const read=cursor=>recallDiscussion(branch,receipts,"s",tasks,binding,"",cursor);
  const first=read();
  assert.ok(first.nextCursor);
  const second=read(first.nextCursor);
  const last=read(second.nextCursor);
  assert.deepEqual([first,second,last].flatMap(p=>p.messages.map(m=>m.excerpt)),
    ["原问题",...Array.from({length:18},(_,i)=>"答复"+i),"前一轮"]);
  assert.equal(last.more,false);
  assert.throws(()=>read("entry-3"));
  branch.splice(4,18);
  assert.throws(()=>read(first.nextCursor));
});

test("Pi retrieves older matching runs across new arrivals and scopes passage reads by run",()=>{
  const make=n=>({runId:"run-"+n,at:n,summary:"代号"+n+"甲".repeat(160)+"代号尾部"+n});
  const task={id:"a",workspace:{project:"root"},status:"ready",report:make(12),
    reportHistory:Array.from({length:11},(_,i)=>make(i+1))};
  const store={read:()=>({tasks:{a:task}})};
  const read=(cursor,query="代号")=>recallResults(store,{id:"a",project:"root"},query,cursor);
  const first=read();
  assert.ok(first.nextCursor);
  task.reportHistory.push(task.report);
  task.report=make(13);
  const second=read(first.nextCursor);
  assert.deepEqual(second.reports.map(r=>r.excerpt.slice(0,3)),["代号4","代号3","代号2","代号1"]);
  assert.equal(second.more,false);
  assert.equal(second.reports[0].version,"9 轮前");
  assert.doesNotMatch(JSON.stringify([first,second]),/runId|run-\d/);
  assert.throws(()=>read("foreign"));
  assert.throws(()=>read(first.nextCursor,"尾部"));
  const other={...task,id:"b"};
  assert.throws(()=>recallResults({read:()=>({tasks:{a:task,b:other}})},
    {id:"b",project:"root"},"代号",first.nextCursor));
});

test("literal result matches retain source offsets and group nearby hits without treating punctuation as regex",()=>{
  const text="İ[A+B] [a+b] "+ "段".repeat(160) +"[a+b]";
  const query="[a+b]";
  assert.deepEqual([...literalMatches(text,query)].map(m=>text.slice(m.start,m.end)),["[A+B]","[a+b]","[a+b]"]);
  const web=reportPassages(text,query);
  assert.equal(web.matchCount,3);
  assert.equal(reportPassages("校验报告","校验",0).omittedChars,0);
  assert.equal(reportPassages("码"+"甲".repeat(60)+"码"+"乙".repeat(160),"码",0).omittedChars,70);
  assert.equal(web.additionalExcerpts,undefined);
  assert.equal(reportPassages(text,query,0).additionalExcerpts.length,1);
});

test("result recall separates versions, covers headings and conclusions and pages omitted passages",()=>{
  const gap="中间内容".repeat(80);
  const report=(runId,value)=>({runId,at:1,summary:["# 校验代号","核对校验代号",...["甲","乙","丙","丁"].map(x=>"校验代号"+x),"校验代号为"+value].join(gap)});
  const task={id:"a",workspace:{project:"root"},report:report("now","新稿726"),
    reportHistory:[report("old","初稿342"),{runId:"other",at:1,summary:"不含要找的内容"}]};
  const store={read:()=>({tasks:{a:task}})};
  const find=offset=>recallResults(store,{id:"a",project:"root"},"校验代号",offset);
  const [now,old]=find().reports;
  assert.match(JSON.stringify(now),/新稿726/);
  assert.match(JSON.stringify(old),/初稿342/);
  assert.equal(now.version,"本轮");
  assert.equal(old.version,"2 轮前");
  assert.equal(now.matchCount,7);
  assert.ok(now.omittedChars>1000);
  assert.match(find().coverage,/未展示/);
  assert.ok(JSON.stringify(now).length<1050);
  assert.equal(typeof now.nextPassage,"string");
  assert.doesNotMatch(now.nextPassage,/now/);
  task.status="queued";
  assert.equal(find(now.nextPassage).reports[0].version,"上一轮");
  task.reportHistory.push(task.report);
  task.status="running"; task.report=null;
  assert.equal(find(now.nextPassage).reports[0].version,"上一轮");
  task.status="ready"; task.report=report("later","再版789");
  const continued=find(now.nextPassage);
  assert.equal(continued.reports.length,1);
  assert.doesNotMatch(JSON.stringify(continued),/再版789|初稿342/);
  const page=continued.reports[0];
  assert.equal(page.version,"上一轮");
  assert.match(JSON.stringify(page),/新稿726/);
  assert.match(page.excerpt,/校验代号甲/);
  assert.match(JSON.stringify(page),/校验代号乙/);
  assert.match(JSON.stringify(find(page.nextPassage)),/校验代号丁/);
  assert.throws(()=>find(-1));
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
