import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,writeFileSync,rmSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TaskStore} from "./store.mjs";
import {inspectWorkspace,git,prepareWorkspace} from "./workspace.mjs";
import {inspectDelivery,deliverDocument,recoveryOptions,recoverTask} from "./handoff.mjs";

function fixture(t){
  const base=mkdtempSync(join(tmpdir(),"pi-handoff-")), project=join(base,"project");
  mkdirSync(project);git(project,"init","-q","-b","original");
  git(project,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","--allow-empty","-qm","initial");
  const workspace=inspectWorkspace(project,"write"),store=new TaskStore(join(base,"home"));
  t.after(()=>{store.close();rmSync(base,{recursive:true,force:true});});
  const create=title=>store.create({title,objective:title,mode:"write",workspace,acceptance:["报告 2-4 行"],needsReview:true});
  return {base,project,workspace,store,create};
}
test("review file can be delivered once from a frozen run; existing files and other tasks stay untouched",t=>{
  const {project,store,create}=fixture(t);
  create("first writer");const other=create("isolated writer");const first=store.reserve();
  store.finish(first.id,first.run.id,{outcome:"ready",summary:"ready"});
  const run=store.reserve();assert.equal(run.id,other.id);
  const cwd=prepareWorkspace(run.workspace);mkdirSync(join(cwd,"docs"));writeFileSync(join(cwd,"docs","draft.md"),"first\nsecond\n");
  store.finish(run.id,run.run.id,{outcome:"ready",summary:"review",artifacts:["docs/draft.md","../private.md"]});
  writeFileSync(join(cwd,"docs","draft.md"),"later edit");
  const [file,invalid]=inspectDelivery(store,run.id); assert.equal(file.lines,2);assert.equal(invalid.token,undefined);
  const dest=join(project,"docs","draft.md");
  assert.equal(file.target,join(realpathSync.native(project),"docs","draft.md"));
  assert.ok(!existsSync(dest));
  const payload={id:run.id,index:0,token:file.token};
  assert.throws(()=>deliverDocument(store,{...payload,token:"stale"}));
  git(project,"switch","-q","-c","new-base");
  assert.throws(()=>deliverDocument(store,payload));assert.ok(!existsSync(dest));
  payload.token=inspectDelivery(store,run.id)[0].token;
  deliverDocument(store,payload);assert.equal(readFileSync(dest,"utf8"),"first\nsecond\n");
  assert.equal(inspectDelivery(store,run.id)[0].status,"目标位置内容一致");assert.equal(store.read().tasks[run.id].status,"ready");
  writeFileSync(dest,"owner edits");assert.throws(()=>deliverDocument(store,payload));
  assert.match(inspectDelivery(store,run.id)[0].difference,/第 1 行/);assert.equal(readFileSync(dest,"utf8"),"owner edits");
});
test("branch recovery binds the inspected choice to the task, keeps earlier work and never switches the project",t=>{
  const {project,store,create}=fixture(t);const item=create("blocked task");let run=store.reserve();
  store.finish(item.id,run.run.id,{outcome:"ready",summary:"previous result"});
  store.control("resume",item.id);run=store.reserve();git(project,"switch","-q","-c","other");
  store.finish(item.id,run.run.id,{outcome:"blocked",summary:"The saved directory or branch changed. Reopen the saved branch before continuing."});
  const opts=()=>recoveryOptions(store.read().tasks[item.id]);
  const stale=opts().options[1].token;git(project,"switch","-q","-c","another");
  assert.throws(()=>store.control("resume",item.id));assert.throws(()=>recoverTask(store,{id:item.id,token:stale}));
  const choice=opts().options[0];const payload={id:item.id,token:choice.token};
  recoverTask(store,payload);assert.throws(()=>recoverTask(store,payload));const next=store.reserve();
  assert.equal(next.resumeCheckpoint.summary,"previous result");assert.notEqual(prepareWorkspace(next.workspace),project);
  assert.equal(git(project,"branch","--show-current"),"another");assert.equal(git(next.workspace.cwd,"rev-parse","HEAD"),choice.revision);
});
