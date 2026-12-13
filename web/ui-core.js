export { createSearchView } from "./search-view.js";
export { createDecisionView } from "./decision-view.js";
export { compareExecutionOrder, reviewRows, needsReviewReason, missingDeliverableFiles } from "./task-rules.js";

// Shared, dependency-free browser helpers. Rendering always uses DOM text nodes.
export function splitLines(value) {
  return String(value ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
export function combineTranscript(current, transcript) {
  const text = String(transcript ?? "").trim();
  if (!text) return String(current ?? "");
  const before = String(current ?? "");
  return before.trim() ? before + (before.endsWith("\n") ? "" : "\n") + text : text;
}
export function safeExternalUrl(value) {
  try {
    const url = new URL(String(value));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
export function currentReport(task) {
  if (!task?.report || ["queued", "running"].includes(task.status)) return null;
  return task.report;
}
export function fieldsFromTask(task, directory = "") {
  const lines = value => Array.isArray(value) ? value.join("\n") : "";
  return {
    title: task?.title ?? "", objective: task?.objective ?? "",
    directory: task?.workspace?.root || task?.workspace?.cwd || directory,
    mode: task?.mode === "write" ? "write" : "read",
    acceptance: lines(task?.acceptance), checks: lines(task?.checks), steps: lines(task?.steps),
    constraints: lines(task?.constraints), deliverables: lines(task?.deliverables),
    sourceIds: (task?.sources ?? []).map(source => source.id),
    unresolved: lines(task?.unresolved), selectedSkills: [...(task?.selectedSkills ?? [])],
  };
}
export function draftPayload(fields) {
  return {
    title: String(fields.title ?? "").trim(), objective: String(fields.objective ?? "").trim(),
    directory: String(fields.directory ?? "").trim(), mode: fields.mode === "write" ? "write" : "read",
    acceptance: splitLines(fields.acceptance), checks: splitLines(fields.checks), steps: splitLines(fields.steps),
    constraints: splitLines(fields.constraints), deliverables: splitLines(fields.deliverables),
    ...(fields.sourceIds ? { sourceIds: [...fields.sourceIds] } : {}),
    unresolved: splitLines(fields.unresolved), selectedSkills: [...(fields.selectedSkills ?? [])],
  };
}
export function missingDraftFields(fields) {
  const draft = draftPayload(fields), missing = [];
  for (const [key, label] of [["title", "任务名称"], ["objective", "目标"], ["directory", "工作目录"]]) {
    if (!draft[key]) missing.push("补充" + label);
  }
  for (const [key, label] of [["deliverables", "交付内容"], ["steps", "执行步骤"], ["acceptance", "验收条件"]]) {
    if (!draft[key].length) missing.push("补充" + label);
  }
  for (const [key, label, limit] of [["acceptance", "验收条件", 1000], ["checks", "检查命令", 1000], ["steps", "执行步骤", 1600], ["constraints", "范围与停止条件", 1200], ["deliverables", "交付内容", 1000], ["unresolved", "待讨论问题", 1000]]) {
    if (draft[key].length > 12) missing.push(label + "最多 12 项");
    if (draft[key].some(item => item.length > limit)) missing.push(label + "每项最多 " + limit + " 字符");
  }
  if (draft.selectedSkills.length > 3) missing.push("最多选择 3 个已有技能");
  if (draft.unresolved.length) missing.push("解决尚待讨论的问题");
  if (draft.mode === "read" && draft.checks.length) missing.push("只读任务不运行命令，请调整检查方式或任务权限");
  return missing;
}
function tableCells(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const result = [];
  let cell = "", escaped = false, code = false;
  for (const char of text) {
    if (escaped) { cell += ["|", "`", "\\"].includes(char) ? char : "\\" + char; escaped = false; }
    else if (char === "\\") escaped = true;
    else if (char === "`") { code = !code; cell += char; }
    else if (char === "|" && !code) { result.push(cell.trim()); cell = ""; }
    else cell += char;
  }
  if (escaped) cell += "\\";
  result.push(cell.trim());
  return result;
}
export function renderMarkdown(document, input, { onCopy = () => {} } = {}) {
  const node = (tag, className = "", text) => {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };
  const inline = (parent, text) => {
    // Raw HTML, images, file URLs and arbitrary URL schemes are never interpreted.
    const pattern = /(`[^`\n]+?`|\*\*[^*\n]+?\*\*|\[[^\]\n]+\]\([^\s)]+\))/g;
    let offset = 0;
    for (const part of String(text).matchAll(pattern)) {
      parent.append(text.slice(offset, part.index));
      const token = part[0];
      if (token.startsWith("`")) parent.append(node("code", "", token.slice(1, -1)));
      else if (token.startsWith("**")) parent.append(node("strong", "", token.slice(2, -2)));
      else {
        const [, label, href] = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        const safe = safeExternalUrl(href);
        if (safe) {
          const link = node("a", "", label);
          link.href = safe; link.target = "_blank"; link.rel = "noopener noreferrer"; parent.append(link);
        } else parent.append(label + "（" + href + "）");
      }
      offset = part.index + token.length;
    }
    parent.append(text.slice(offset));
  };
  const root = node("div", "prose");
  const lines = String(input ?? "").replace(/\r\n?/g, "\n").split("\n");
  let paragraph = [];
  const flush = () => {
    if (!paragraph.length) return;
    const p = node("p"); inline(p, paragraph.join("\n")); root.append(p); paragraph = [];
  };
  const codeBlock = (text, language) => {
    const block = node("div", "code-block"), tools = node("div", "code-toolbar");
    const copy = node("button", "text-button", "复制代码"); copy.type = "button";
    copy.addEventListener("click", () => onCopy(text, copy)); tools.append(node("span", "", language || "代码"), copy);
    const pre = node("pre"); pre.append(node("code", "", text)); block.append(tools, pre); return block;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fence = line.match(/^\s*(`{3,}|~{3,})([^\s]*)\s*$/);
    if (fence) {
      flush(); const content = [];
      const end = new RegExp("^\\s*" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
      while (++index < lines.length && !end.test(lines[index])) content.push(lines[index]);
      root.append(codeBlock(content.join("\n"), fence[2])); continue;
    }
    const nextCells = index + 1 < lines.length ? tableCells(lines[index + 1]) : [];
    if (line.includes("|") && nextCells.length > 1 && nextCells.every(cell => /^:?-{3,}:?$/.test(cell))) {
      flush(); const headings = tableCells(line);
      if (headings.length !== nextCells.length) { paragraph.push(line); continue; }
      const wrapper = node("div", "table-wrap"), table = node("table"), head = node("thead"), headRow = node("tr");
      for (const title of headings) { const cell = node("th"); cell.scope = "col"; inline(cell, title); headRow.append(cell); }
      head.append(headRow); table.append(head); const body = node("tbody"); index += 1;
      while (index + 1 < lines.length && lines[index + 1].includes("|") && lines[index + 1].trim()) {
        const values = tableCells(lines[index + 1]);
        if (values.length !== headings.length) break;
        index += 1; const row = node("tr");
        values.forEach((value, column) => {
          const cell = node("td");
          if (nextCells[column].startsWith(":") && nextCells[column].endsWith(":")) cell.className = "align-center";
          else if (nextCells[column].endsWith(":")) cell.className = "align-end";
          inline(cell, value); row.append(cell);
        });
        body.append(row);
      }
      table.append(body); wrapper.append(table); root.append(wrapper); continue;
    }
    if (!line.trim()) { flush(); continue; }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) { flush(); const item = node("h" + Math.min(6, heading[1].length + 1)); inline(item, heading[2]); root.append(item); continue; }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) { flush(); root.append(node("hr")); continue; }
    if (/^\s*>\s?/.test(line)) {
      flush(); const quotes = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) quotes.push(lines[index++].replace(/^\s*>\s?/, ""));
      index -= 1; const quote = node("blockquote"); inline(quote, quotes.join("\n")); root.append(quote); continue;
    }
    const listPattern = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.+)$/;
    const listMatch = line.match(listPattern);
    if (listMatch) {
      flush(); const baseIndent = listMatch[1].length, stack = [];
      while (index < lines.length) {
        const match = lines[index].match(listPattern);
        if (!match) {
          if (!lines[index].trim()) {
            let next = index + 1; while (next < lines.length && !lines[next].trim()) next += 1;
            if (next === lines.length) break;
            const nextIndent = /^\s*/.exec(lines[next])[0].length;
            if (nextIndent < baseIndent || (nextIndent === baseIndent && !listPattern.test(lines[next]))) break;
            index = next; continue;
          }
          const indent = /^\s*/.exec(lines[index])[0].length;
          if (indent <= baseIndent) break;
          while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
          const fence = lines[index].trimStart().match(/^(`{3,}|~{3,})([^\s]*)\s*$/);
          if (fence) {
            const content = [], end = new RegExp("^\\s*" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
            while (++index < lines.length && !end.test(lines[index])) content.push(lines[index].slice(Math.min(indent, /^\s*/.exec(lines[index])[0].length)));
            stack.at(-1).last.append(codeBlock(content.join("\n"), fence[2])); index += 1; continue;
          }
          const p = node("p"); inline(p, lines[index].trim()); stack.at(-1).last.append(p);
          index += 1; continue;
        }
        const indent = match[1].length, ordered = Boolean(match[3]);
        if (indent < baseIndent) break;
        while (stack.length && indent < stack.at(-1).indent) stack.pop();
        if (stack.length && indent === stack.at(-1).indent && ordered !== stack.at(-1).ordered) stack.pop();
        if (!stack.length || indent > stack.at(-1).indent) {
          const list = node(ordered ? "ol" : "ul"); if (ordered) list.start = Number(match[3]);
          (stack.at(-1)?.last || root).append(list); stack.push({ indent, ordered, list, last: null });
        }
        const li = node("li"), check = match[4].match(/^\[([ xX])\]\s+(.*)$/);
        if (check) { li.className = "check-item"; li.append(node("span", "check-mark", check[1].trim() ? "✓" : "○")); inline(li, check[2]); }
        else inline(li, match[4]);
        stack.at(-1).list.append(li); stack.at(-1).last = li; index += 1;
      }
      index -= 1; continue;
    }
    paragraph.push(line);
  }
  flush(); return root;
}

// Use the shortest distinguishing suffix only for projects with the same basename.
export function projectLabels(tasks) {
  const groups = new Map(), labels = new Map();
  for (const task of tasks) {
    const root = task.workspace?.projectRoot;
    if (!root) continue;
    const parts = root.split(/[\\/]/).filter(Boolean), name = parts.at(-1)?.toLowerCase();
    if (!name) continue;
    if (!groups.has(name)) groups.set(name, new Map());
    groups.get(name).set(root, parts);
  }
  for (const paths of groups.values()) for (const [root, parts] of paths) {
    let depth = 1;
    while (depth < parts.length && [...paths].some(([other, segments]) =>
      other !== root && segments.slice(-depth).join("/").toLowerCase() === parts.slice(-depth).join("/").toLowerCase())) depth++;
    labels.set(root, parts.slice(-depth).join("/"));
  }
  return labels;
}
