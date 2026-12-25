import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { checkPath } from "./artifacts.mjs";
import { isolateWorkspace, inspectWorkspace, git, isBranchBlock } from "./workspace.mjs";
import { enqueueTask, reviewToken } from "./store.mjs";

const docs = new Set([".md",".markdown",".txt",".csv",".pdf",".docx",".pptx",".xlsx",".png",".jpg",".jpeg",".webp"]);
const textTypes = new Set([".md",".markdown",".txt",".csv"]);
const limit = 64 * 1024 * 1024;
const fingerprint = (...parts) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

function pathIn(root, file, create = false) {
  checkPath(root, file);
  let current = root;
  for (const part of relative(root,file).split(sep)) {
    current = join(current,part);
    const stat = lstatSync(current,{throwIfNoEntry:false});
    if (stat?.isSymbolicLink()) throw Error("路径中含链接，请手动核对交付位置。");
    if (stat && current !== file && !stat.isDirectory()) throw Error("目标路径不可用。");
    if (!stat && create && current !== file) mkdirSync(current);
  }
}

function documentInfo(store, task, index) {
  const path = task.report.artifacts[index], metadata = task.report.artifactStates?.[index];
  const info = {index, name: typeof path === "string" ? basename(path) : "", status:"仅供查看"};
  if (typeof path !== "string" || /^https?:\/\//i.test(path) || !docs.has(extname(path).toLowerCase())) return {info};
  if (metadata && metadata !== "saved") return {info:{...info,status:"提交时未留存普通文件"}};
  const cwd = resolve(task.workspace.cwd), source = resolve(cwd,path);
  checkPath(cwd,source);
  let bytes;
  if (metadata === "saved") {
    const row = store.db.prepare("SELECT content FROM artifact_versions WHERE task=? AND run=? AND position=?").get(task.id,task.report.runId,index);
    if (!row) throw Error("留存文件缺失。");
    bytes = Buffer.from(row.content);
  } else {
    pathIn(realpathSync(cwd),source);
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.size > limit) throw Error("审阅文件不可读或超过 64 MB。");
    bytes = readFileSync(source);
  }
  const root = realpathSync.native(task.workspace.isolated ? task.workspace.sourceCwd || task.workspace.root : cwd);
  const target = resolve(root,relative(cwd,source));
  pathIn(root,target);
  const extension = extname(source).toLowerCase();
  const lines = textTypes.has(extension) ? bytes.toString("utf8").split(/\r\n|\n|\r/) : null;
  if (lines?.at(-1) === "") lines.pop();
  Object.assign(info,{target,lines:lines?.length,bytes:bytes.length});
  const existing = lstatSync(target,{throwIfNoEntry:false});
  if (existing) {
    info.status = "同名内容不同";
    if (existing.isFile() && existing.size <= limit) {
      const old = readFileSync(target);
      if (old.equals(bytes)) info.status = "目标位置内容一致";
      else if (lines) {
        const prior = old.toString("utf8").split(/\r\n|\n|\r/);
        let n=0; while(n<lines.length && n<prior.length && lines[n]===prior[n]) n++;
        info.difference = "首处差异在第 "+(n+1)+" 行。目标："+(prior[n]??"〈结束〉").slice(0,100)+"；审阅稿："+(lines[n]??"〈结束〉").slice(0,100);
      }
    }
  } else info.status = "目标位置尚无文件";
  if (!existing && task.mode === "write" && task.workspace.isolated && !task.run?.stopUnconfirmed) {
    const project = inspectWorkspace(root,"write");
    if (project.project !== task.workspace.project) throw Error("目标项目身份已变化。");
    info.branch = project.branch;
    info.token = fingerprint(JSON.stringify([reviewToken(task),index,target,project.branch,project.commit]),bytes);
  }
  return {info,bytes,root};
}

function resultTask(state,id) {
  const task = state.tasks[id];
  if (!task?.report || !["ready","done"].includes(task.status)) throw Error("请打开当前待审或已完成的成果。");
  return task;
}
export function inspectDelivery(store,id) {
  const task = resultTask(store.read(),id);
  return (task.report.artifacts || []).map((_,i)=>{
    try { return documentInfo(store,task,i).info; }
    catch (error) { return {index:i,name:basename(String(task.report.artifacts[i])),status:"无法核对",detail:error.code ? "文件或目录不可读取。" : error.message}; }
  });
}

export function deliverDocument(store,{id,index,token}) {
  return store.update(state=>{
    const task = resultTask(state,id);
    if (!Number.isSafeInteger(index) || typeof token !== "string" || !token) throw Error("请选择已核对的文件。");
    const {info,bytes,root} = documentInfo(store,task,index);
    if (info.token !== token) throw Error("文件、目标位置或审核状态已变化，请重新核对。");
    pathIn(root,info.target,true);
    const temp = join(dirname(info.target),".pi-delivery-"+randomUUID());
    try {
      writeFileSync(temp,bytes,{flag:"wx"});
      linkSync(temp,info.target); // Publish complete bytes atomically, without replacing an existing file.
    } finally { try { unlinkSync(temp); } catch (e) { if(e.code !== "ENOENT") throw e; } }
    task.lastDelivery = {at:Date.now(),runId:task.report.runId,index,target:info.target};
    return {target:info.target};
  });
}

export function recoveryOptions(task) {
  if (!isBranchBlock(task) || task.run?.stopUnconfirmed) throw Error("当前任务不能通过分支选择恢复。");
  const old=task.workspace, live=inspectWorkspace(old.root,"write");
  if (live.project!==old.project) throw Error("项目身份已变化，请先找回原项目。");
  const options=[];
  for (const [kind,label,revision] of [["recorded","原登记提交",old.commit],["current","当前分支 "+live.branch,live.commit]]) {
    if (!/^[0-9a-f]{40,64}$/i.test(revision || "")) continue;
    try { git(live.root,"cat-file","-e",revision+"^{commit}"); } catch { continue; }
    options.push({kind,label,revision,token:fingerprint(JSON.stringify([task.id,reviewToken(task),old.cwd,kind,live.branch,revision]))});
  }
  return {registered:old.branch,current:live.branch,options};
}
export function recoverTask(store,{id,token}) {
  return store.update(state=>{
    const task=state.tasks[id], choice=recoveryOptions(task).options.find(o=>o.token===token);
    if (!choice) throw Error("分支或任务已更新，请重新查看续做位置。");
    const old=task.workspace;
    task.workspace=isolateWorkspace(old, join(store.directory,"worktrees",task.id+"-"+randomUUID()), choice.revision);
    task.recovery={at:Date.now(),from:old.cwd,branch:old.branch,selected:choice.label,commit:choice.revision,blockedRun:task.run?.id};
    task.notes.push("已选择从"+choice.label+"（"+choice.revision+"）的独立工作树续做。原工作目录："+old.cwd+"。仅在新工作树执行本轮修改。原项目内的目标路径映射为新工作树中的相对路径；先核对上一次成果，未提交改动不会自动带入。");
    enqueueTask(state,task,"已确认续做位置，等待执行");
    task.updatedAt=Date.now();
    return {status:task.status};
  });
}
