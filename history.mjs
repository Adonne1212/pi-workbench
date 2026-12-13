import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { inspectWorkspace } from "./workspace.mjs";
import { lfLines, userText } from "./rpc-stream.mjs";

export async function readHistory(root, project, query, options = {}) {
  const scope = new Set(options.linkedRoots || [project]);
  const needle = query?.trim().toLowerCase();
  if (!needle || needle.length > 160) throw new Error("Use a short phrase to search the selected project's history.");
  const roots = [...new Set((Array.isArray(root) ? root : [root]).map(value => resolve(value)))];
  const entryGroups = await Promise.all(roots.map(value => readdir(value, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })));
  const paths = [...new Set(entryGroups.flat().filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map(entry => join(entry.parentPath, entry.name)))];
  function sourceOf(file) {
    if (options.activeFile && !relative(options.activeFile, file)) return "current_conversation";
    if (options.mainDir && !relative(options.mainDir, dirname(file))) return "other_conversation_version";
    if (options.workerDir) {
      const parts = relative(resolve(options.workerDir), file).split(sep);
      if (parts.length === 2 && parts[0] === options.taskId) return "current_task";
    }
    return "project_history";
  }
  const files = await Promise.all(paths.map(async file => {
    const source = sourceOf(file);
    if (source === "other_conversation_version" && !options.includeOtherVersions) return null;
    const info = await stat(file).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return info && { file, source, size: info.size, time: info.mtimeMs };
  }));
  const hits = [];
  const projects = new Map();
  let matchingFiles = 0;
  const rank = { current_conversation: 0, current_task: 1, project_history: 2, other_conversation_version: 3 };
  for (const { file, source } of files.filter(info => info && info.size <= 128 * 1024 * 1024)
    .sort((a, b) => rank[a.source] - rank[b.source] || b.time - a.time)) {
    const input = createReadStream(file);
    const recent = [];
    const ownedConversation = options.projectOfUser && ["current_conversation", "other_conversation_version"].includes(source);
    const entryProjects = new Map();
    let lineNumber = 0;
    try {
      for await (const line of lfLines(input)) {
        lineNumber++;
        if (lineNumber === 1) {
          const header = JSON.parse(line);
          if (header.type !== "session" || typeof header.cwd !== "string") break;
          if (ownedConversation) continue;
          if (!projects.has(header.cwd)) {
            try { projects.set(header.cwd, inspectWorkspace(header.cwd, "read").project); }
            catch { projects.set(header.cwd, null); }
          }
          if (!scope.has(projects.get(header.cwd))) break;
          matchingFiles++;
          continue;
        }
        if (!ownedConversation && !line.toLowerCase().includes(needle)) continue;
        let entry;
        try { entry = JSON.parse(line); }
        catch { continue; }
        if (ownedConversation) {
          const msg = entry.type === "message" && entry.message;
          const owner = msg?.role === "user"
            ? options.projectOfUser({ id: "user:" + msg.timestamp, text: userText(msg) }, file)
            : entryProjects.get(entry.parentId);
          entryProjects.set(entry.id, owner);
          if (!scope.has(owner)) continue;
        }
        if (source === "current_conversation" && options.branchIds && !options.branchIds.has(entry.id)) continue;
        const message = entry.type === "message" && entry.message;
        if (!message || !["user", "assistant"].includes(message.role)) continue;
        const content = typeof message.content === "string" ? message.content :
          Array.isArray(message.content) ? message.content.filter(item => item?.type === "text").map(item => item.text).join("\n") : "";
        const index = content.toLowerCase().indexOf(needle);
        if (index === -1) continue;
        recent.push({
          file, line: lineNumber, date: entry.timestamp, role: message.role, source,
          excerpt: content.slice(Math.max(0, index - 120), index + 350),
        });
        if (recent.length > 5) recent.shift();
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
    } finally {
      input.destroy();
    }
    hits.push(...recent.reverse());
    if (hits.length >= 5 || matchingFiles >= 12) break;
  }
  return hits.slice(0, 5);
}
