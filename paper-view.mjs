import { basename } from "node:path";
import { openSourcePdf } from "./context.mjs";
import { savedExcerpt } from "./paper-sources.mjs";

const escape = value => String(value).replace(/[&<>"']/g, word =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[word]);

export async function servePaperSource(res, store, taskId, sourceId, original) {
  const task = store.read().tasks[taskId];
  const source = task?.sources?.find(item => item.id === sourceId);
  if (!source) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("这份任务没有附上该摘录。"); return;
  }
  if (original) {
    let bytes;
    try { bytes = await openSourcePdf(source); }
    catch {
      res.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("原 PDF 已移动、更新或无法读取。请返回任务查看保存的摘录。"); return;
    }
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": "inline", "Content-Length": bytes.length });
    res.end(bytes); return;
  }
  const { content } = savedExcerpt(store.db, task, sourceId);
  const title = escape(basename(source.file)) + " · 第 " + source.page + " 页";
  const link = "/api/tasks/" + encodeURIComponent(taskId) + "/sources/" + encodeURIComponent(sourceId) + "/pdf#page=" + source.page;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + title + '</title><link rel="stylesheet" href="/app.css"><main class="source-reader"><h1>' + title +
    '</h1><p>讨论时留存的摘录 · <a href="' + link + '">打开原 PDF 此页</a></p><pre>' + escape(content) + '</pre></main></html>');
}
