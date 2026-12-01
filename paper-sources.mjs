import { basename } from "node:path";

// The frontend extension creates receipts only for reads visible in the active Pi branch.
// Revising a draft may also keep a receipt already attached to that draft.
export function selectSources(ids, entries, attached = []) {
  if (!Array.isArray(ids) || ids.length > 4 || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length)
    throw new Error("每份简报最多附上四段不同的已读材料。");
  if (ids.length === 0) return [];
  const available = new Map(attached.map(source => [source.id, source]));
  const wanted = new Set(ids);
  for (const entry of entries) {
    const message = entry.message;
    if (message?.role !== "toolResult" || message.toolName !== "workbench_read" || message.isError) continue;
    const source = message.details?.paperSource;
    if (source && wanted.has(source.id) && !available.has(source.id)) available.set(source.id, source);
  }
  return ids.map(id => {
    const source = available.get(id);
    if (!source) throw new Error("所选摘录不在当前对话版本或草稿中，请重新查阅该页。");
    return source;
  });
}

export function sourceLabel({ id, file, page, fromLine, maxLines, truncated }) {
  return { id, name: basename(file), page, fromLine, maxLines, truncated };
}

export function saveSources(db, taskId, sources, previous = []) {
  const keep = new Set(sources.map(source => source.id));
  const remove = db.prepare("DELETE FROM paper_excerpts WHERE task = ? AND source = ?");
  for (const old of previous) if (!keep.has(old.id)) remove.run(taskId, old.id);
  const insert = db.prepare("INSERT INTO paper_excerpts(task,source,excerpt) VALUES(?,?,?)");
  return sources.map(source => {
    const existing = previous.find(old => old.id === source.id);
    if (existing) return existing;
    const { content, ...metadata } = source;
    if (typeof content !== "string" || !content.trim() || content.length > 24000)
      throw new Error("摘录为空或超出阅读范围，请重新选取。");
    insert.run(taskId, source.id, content);
    return metadata;
  });
}

export function savedExcerpt(db, task, sourceId) {
  const source = task?.sources?.find(item => item.id === sourceId);
  if (!source) throw new Error("这份任务没有附上该段材料。");
  const row = db.prepare("SELECT excerpt FROM paper_excerpts WHERE task = ? AND source = ?").get(task.id, sourceId);
  if (!row) throw new Error("已登记的摘录缺失，请重新核对简报。");
  return { ...sourceLabel(source), content: row.excerpt };
}
