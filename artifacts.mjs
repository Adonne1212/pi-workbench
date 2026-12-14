import { currentReport, reportReviewLabel } from "./web/task-rules.js";
import { closeSync, createReadStream, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { isInside, isSensitive } from "./context.mjs";

const inlineTypes = new Map(Object.entries({
  ".pdf":"application/pdf", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg",
  ".webp":"image/webp", ".gif":"image/gif", ".txt":"text/plain; charset=utf-8",
  ".csv":"text/plain; charset=utf-8", ".json":"text/plain; charset=utf-8", ".log":"text/plain; charset=utf-8",
}));
const officeTypes = { ".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx":"application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".zip":"application/zip" };
function failure(status, message) { return Object.assign(new Error(message), { status }); }
const escape = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const plainName = name => !name.startsWith(".") && !/[:\\/\x00-\x1f]/.test(name) && !isSensitive(name) &&
  !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:p12|pfx|pem|key))$/i.test(name);
export function checkPath(root, file) {
  if (!isInside(root,file) || relative(root,file).split(sep).some(name => name && !plainName(name)))
    throw failure(403,"该位置不在本次交付范围内。");
}
const byteLimit = 64 * 1024 * 1024;

// Inspect the retained bytes only. These are warning signs, not proof that
// a document renders correctly. Never expand an archive while holding SQLite.
const officeParts = new Map([
  [".docx",["Word","word/document.xml"]],
  [".pptx",["PowerPoint","ppt/presentation.xml"]],
  [".xlsx",["Excel","xl/workbook.xml"]],
]);
function documentWarning(path, bytes) {
  if (!bytes.length) return "空文件（0 字节），请核对交付内容。";
  const extension = extname(path).toLowerCase();
  if (extension === ".pdf" && (!bytes.subarray(0,1024).includes("%PDF-") || !bytes.subarray(-1024).includes("%%EOF")))
    return "PDF 文件头或结束标记缺失，文件可能不完整。";
  const office = officeParts.get(extension);
  if (office) {
    const [name,part] = office;
    if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50 ||
        !bytes.subarray(-65557).includes("PK\x05\x06") || !bytes.includes("[Content_Types].xml") || !bytes.includes(part))
      return "未识别到常规 " + name + " 文档结构，请核对格式、加密情况和文件完整性。";
  }
}

// Called inside the transaction that publishes a run's report. Only individually
// listed files are retained. A directory or a URL always points to its live contents.
export function captureArtifacts(db, task) {
  let remaining = byteLimit;
  return task.report.artifacts.map((reported, index) => {
    if (typeof reported !== "string" || !reported.trim()) return "missing";
    if (/^https?:\/\//i.test(reported)) return "external";
    let fd, bytes;
    try {
      const workspace = realpathSync(task.workspace.cwd), requested = resolve(workspace, reported);
      checkPath(workspace, requested);
      const file = realpathSync(requested);
      checkPath(workspace, file);
      if (file === workspace) return "restricted";
      const info = statSync(file);
      if (info.isDirectory()) return "directory";
      if (!info.isFile()) return "restricted";
      fd = openSync(file, "r");
      const before = fstatSync(fd);
      if (!before.isFile() || before.dev !== info.dev || before.ino !== info.ino) return "unreadable";
      if (before.size > remaining) return "oversize";
      bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) return "unreadable";
        offset += count;
      }
      const after = fstatSync(fd);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return "unreadable";
    } catch (error) {
      return error.status === 403 ? "restricted" : error.code === "ENOENT" ? "missing" : "unreadable";
    } finally { if (fd !== undefined) closeSync(fd); }
    db.prepare("INSERT INTO artifact_versions(task, run, position, content) VALUES(?,?,?,?)")
      .run(task.id, task.report.runId, index, bytes);
    const warning = documentWarning(reported, bytes);
    if (warning) (task.report.artifactWarnings ??= {})[index] = warning;
    remaining -= bytes.length;
    return "saved";
  });
}
function page(res, title, body, markdown = false, status = 200) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; " +
    (markdown ? "script-src 'self'; " : "") + "frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
  res.writeHead(status, { "Content-Type":"text/html; charset=utf-8" });
  res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(title) + '</title><link rel="stylesheet" href="/app.css"><body class="artifact-page"><main class="artifact-reader"><h1>' +
    escape(title) + '</h1>' + body + '</main>' + (markdown ? '<script type="module" src="/artifact-reader.js"></script>' : '') + '</body></html>');
}
export function reportContent(store, taskId, report) {
  if (!report.fullText) return report.summary;
  const row = store.db.prepare("SELECT content FROM report_text WHERE task=? AND run=?").get(taskId,report.runId);
  return row && Buffer.from(row.content.buffer,row.content.byteOffset,row.content.byteLength).toString("utf8");
}

export function serveReportText(res, store, taskId, runId, viewing) {
  const task = store.read().tasks[taskId];
  const report = task && [task.report, ...(task.reportHistory ?? [])].find(item => item?.runId === runId);
  const content = report && reportContent(store,taskId,report);
  if (!content) throw failure(404, "找不到这次运行的结果全文。");
  if (!viewing) {
    res.writeHead(200, {"Content-Type":"text/markdown; charset=utf-8",
      "Content-Disposition":'attachment; filename="report-' + runId + '.md"'});
    res.end(content);
    return;
  }
  const download = "/api/tasks/" + encodeURIComponent(taskId) + "/reports/" + encodeURIComponent(runId);
  const version = (currentReport(task) === report ? "本轮结果" : "历史运行") + " · " + reportReviewLabel(task, report);
  page(res, task.title, '<p>' + version + ' · ' + escape(new Date(report.at).toLocaleString("zh-CN")) +
    '</p><nav><a href="' + download + '">下载全文 Markdown</a></nav><pre id="source">' +
    escape(content) + '</pre>', true);
}

export async function serveArtifact(res, store, task, index, url, viewing) {
  try { await sendArtifact(res,store,task,index,url,viewing); }
  catch (error) {
    if (!viewing || !error.status || res.headersSent) throw error;
    page(res,"暂时无法打开交付物","<p>"+escape(error.message)+"</p>",false,error.status);
  }
}
async function sendArtifact(res, store, task, index, url, viewing) {
  if (!task) throw failure(404,"找不到这项任务。");
  const requestedVersion = url.searchParams.get("v");
  const current = !["queued","running"].includes(task.status) && task.report;
  let report = current;
  if (requestedVersion !== null && requestedVersion !== String(current?.runId ?? current?.at ?? "")) {
    report = [task.report, ...(task.reportHistory || [])].find(item => item?.runId === requestedVersion && item.artifactStates?.[index] === "saved");
    if (!report) throw failure(409,"这次运行没有留存该项交付物。");
  }
  const reported = report?.artifacts?.[index], capture = report?.artifactStates?.[index];
  if (typeof reported !== "string" || !reported) throw failure(404,"当前报告没有这项交付物。");
  const version = String(report.runId ?? report.at ?? "");
  const sub = url.searchParams.get("path") || "";
  const segments = sub ? sub.split("/") : [];
  if (segments.some(s => !s || !plainName(s))) throw failure(403,"请选择清单中的文件。");
  const base = "/api/tasks/" + encodeURIComponent(task.id) + "/artifacts/" + index;
  const href = (view, part) => {
    const query = new URLSearchParams({ v: version });
    if (part) query.set("path",part);
    return escape(base + (view ? "/open" : "") + "?" + query);
  };
  try {
    let file, info, content;
    if (capture && !["saved","directory"].includes(capture)) {
      if (capture === "restricted") throw failure(403,"该位置不在本次交付范围内。");
      if (capture === "oversize") throw failure(413,"超出本次 64 MB 留存额度，可从报告中的工作区位置查看。");
      throw failure(404,"提交时未能取得这个文件，请查看报告中的位置。");
    }
    if (capture === "saved") {
      if (segments.length) throw failure(404,"这项交付物是文件。");
      const row = store.db.prepare("SELECT content FROM artifact_versions WHERE task=? AND run=? AND position=?").get(task.id, version, index);
      if (!row) throw failure(404,"找不到该次留存的文件。");
      content = Buffer.from(row.content.buffer, row.content.byteOffset, row.content.byteLength);
      file = reported;
      info = { size: content.length, isDirectory: () => false, isFile: () => true };
    } else {
      const workspace = await realpath(task.workspace.cwd);
      const lexical = resolve(workspace,reported);
      checkPath(workspace,lexical);
      const root = await realpath(lexical);
      checkPath(workspace,root);
      if (root === workspace) throw failure(403,"交付目录需要指向项目下的具体文件夹。");
      file = segments.length ? await realpath(resolve(root,...segments)) : root;
      checkPath(root,file); checkPath(workspace,file);
      info = await stat(file);
      if (capture === "directory" && !(await stat(root)).isDirectory()) throw failure(409,"原交付目录已变更。");
    }
    const title = basename(file);
    const parent = segments.length ? '<a href="' + href(true,segments.slice(0,-1).join("/")) + '">上一级目录</a>' : "";
    const download = '<a download href="' + href(false,sub) + '">下载原文件</a>';
    if (info.isDirectory()) {
      if (!viewing) throw failure(400,"这是一个目录，请打开目录查看文件。");
      const entries = (await readdir(file,{withFileTypes:true})).filter(e => plainName(e.name) && (e.isFile() || e.isDirectory()))
        .sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory()) || a.name.localeCompare(b.name,"zh-CN",{numeric:true}));
      const list = entries.map(e => '<li><a href="' + href(true,[...segments,e.name].join("/")) + '">' +
        escape(e.name) + (e.isDirectory() ? "/" : "") + '</a></li>').join("");
      page(res,title,parent + (list ? '<ul class="artifact-list">' + list + '</ul>' : '<p>此目录没有可查看的条目。</p>')); return;
    }
    if (!info.isFile()) throw failure(400,"请选择普通文件。");
    if (info.size > byteLimit) throw failure(413,"该文件超过 64 MB，请从报告中的本机位置打开。");
    const extension = extname(file).toLowerCase(), mime = inlineTypes.get(extension);
    const warning = capture === "saved" && report.artifactWarnings?.[index];
    if (viewing && warning) {
      page(res,title,"<p>" + escape(warning) + "</p><nav>" + download + "</nav>");
      return;
    }
    if (viewing && !mime) {
      const markdown = [".md",".markdown"].includes(extension) && info.size <= 1024*1024;
      const body = '<nav>' + parent + download + '</nav>' + (markdown ?
        '<pre id="source">' + escape(content ? content.toString("utf8") : await readFile(file,"utf8")) + '</pre>' :
        '<p>请下载原文件，使用支持该格式的应用打开。</p>');
      page(res,title,body,markdown); return;
    }
    const encoded = encodeURIComponent(title).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16));
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("Content-Disposition",(viewing ? "inline" : "attachment") + "; filename*=UTF-8''" + encoded);
    res.writeHead(200,{"Content-Type":mime || officeTypes[extension] || ([".md",".markdown"].includes(extension) ? "text/plain; charset=utf-8" : "application/octet-stream"), "Content-Length":info.size});
    if (content) res.end(content);
    else await pipeline(createReadStream(file),res);
  } catch (error) {
    if (error.status || res.headersSent) throw error;
    throw failure(404,"交付物不存在或当前不可读取，请核对报告中的文件位置。");
  }
}
