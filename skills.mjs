import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isInside } from "./context.mjs";

const MAX_FILE = 64 * 1024;
const MAX_SELECTED = 3;
const sha = value => createHash("sha256").update(value).digest("hex");
const skip = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build"]);
const titles = { pdf: "PDF 阅读与处理", xlsx: "表格处理", grilling: "需求推敲", "grill-me": "需求推敲入口",
  "paper-writer": "论文写作", "paper-polish": "论文措辞与表达", "deep-research": "文献与深入研究",
  "idea-evaluator": "研究想法评估", "figure-designer": "论文图表设计", "code-review": "代码审阅",
  "diagnosing-bugs": "问题诊断", "latex-paper-en": "英文 LaTeX 论文", "latex-thesis-zh": "中文 LaTeX 论文" };
const purposes = {
  grilling: "讨论复杂需求，逐项明确取舍和验收标准。", "grill-me": "逐项追问方案中的未决选择。",
  "diagnosing-bugs": "根据报错和实际行为定位问题原因。", "code-review": "检查改动是否符合需求和代码规范。",
  "paper-writer": "把已有材料、方法和结果写成论文正文。", "paper-polish": "修改已有论文的语言与表达。",
  "deep-research": "检索、核对并综合多篇文献。", "idea-evaluator": "讨论研究想法的价值与可行性。",
  pdf: "阅读、提取或处理 PDF；使用前核对相应工具。", xlsx: "读取、计算或整理表格文件。",
};
const frequent = ["grilling", "diagnosing-bugs", "code-review", "paper-writer", "paper-polish", "pdf", "xlsx"];

export function skillRoots({ agentDir, userHome } = {}) {
  if (!agentDir) throw new Error("工作台未提供技能目录的用户上下文。");
  // A custom/test agent directory never silently falls back to the process user's private home.
  const home = userHome || (basename(agentDir) === "agent" && basename(dirname(agentDir)) === ".pi"
    ? dirname(dirname(agentDir)) : agentDir);
  return [["Pi", join(agentDir, "skills")], ["通用", join(home, ".agents", "skills")], ["Codex", join(home, ".codex", "skills")], ["Claude", join(home, ".claude", "skills")]];
}

export function parseSkillMetadata(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { name: null, description: null };
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0 || end > 160) return { name: null, description: null };
  function field(key) {
    const indexes = lines.slice(1, end).map((line, i) => new RegExp(`^${key}:`).test(line) ? i + 1 : -1).filter(i => i >= 0);
    if (indexes.length !== 1) return null;
    const i = indexes[0];
    let raw = lines[i].slice(key.length + 1).trim();
    if (/^[>|][+-]?$/.test(raw)) {
      const values = [];
      for (let j = i + 1; j < end && (/^\s/.test(lines[j]) || !lines[j]); j++) values.push(lines[j].replace(/^\s+/, ""));
      raw = values.join(raw[0] === ">" ? " " : "\n").trim();
    } else if (raw.startsWith('"')) {
      try { raw = JSON.parse(raw); } catch { return null; }
    } else if (raw.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(raw)) return null;
      raw = raw.slice(1, -1).replace(/''/g, "'");
    } else if (/^[&*!\[{]/.test(raw) || /\s#|:\s/.test(raw)) return null;
    else {
      const continuation = [];
      for (let j = i + 1; j < end && /^\s+\S/.test(lines[j]); j++) continuation.push(lines[j].trim());
      if (continuation.length) raw += " " + continuation.join(" ");
    }
    return typeof raw === "string" && raw.trim() && raw.length <= 4096 ? raw.trim() : null;
  }
  const name = field("name");
  return { name: name && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) ? name : null, description: field("description") };
}

function safeRead(file, root) {
  const resolvedRoot = realpathSync(root);
  let cursor = root;
  for (const part of relative(root, file).split(sep)) {
    if (!part || part === "." || part === "..") throw new Error("技能文件路径无效。");
    cursor = join(cursor, part);
    if (lstatSync(cursor).isSymbolicLink()) throw new Error("技能目录链接尚未核对。");
  }
  const actual = realpathSync(file), info = lstatSync(actual);
  if (!isInside(resolvedRoot, actual) || !info.isFile() || info.size > MAX_FILE) throw new Error("技能文件不可读取或超过大小限制。");
  const bytes = readFileSync(actual);
  let instructions;
  try { instructions = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("技能文件不是 UTF-8 文本。"); }
  return { path: actual, hash: sha(bytes), instructions, bytes: bytes.length };
}

export function listExistingSkills(runtime) {
  const result = [], warnings = [], duplicates = new Map();
  let count = 0, entries = 0;
  for (const [source, root] of skillRoots(runtime)) {
    if (!existsSync(root)) continue;
    if (lstatSync(root).isSymbolicLink()) { warnings.push(`${source}技能根目录是链接，本次未展开。`); continue; }
    function walk(dir, depth) {
      if (depth > 8) { warnings.push(`${source}技能目录层级超过读取范围。`); return; }
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (++entries > 6000 || count >= 256) { warnings.push("技能目录已达到单次读取上限。"); return; }
        if (entry.isSymbolicLink()) { warnings.push(`${source} / ${entry.name} 是链接，未展开；其他技能仍可使用。`); continue; }
        const file = join(dir, entry.name);
        if (entry.isDirectory() && !skip.has(entry.name)) walk(file, depth + 1);
        else if (entry.isFile() && entry.name === "SKILL.md") {
          count++;
          try {
            const loaded = safeRead(file, root), meta = parseSkillMetadata(loaded.instructions);
            const key = (meta.name || relative(root, file)) + ":" + loaded.hash;
            if (duplicates.has(key)) { duplicates.get(key).copies.push({ source, path: loaded.path }); continue; }
            const item = { id: sha(key).slice(0, 24), name: meta.name, title: titles[meta.name] || meta.name || basename(dir),
              description: meta.description || "说明元数据未能解析，请先核对该文件。", purpose: purposes[meta.name] || "", frequent: frequent.includes(meta.name), path: loaded.path, hash: loaded.hash, source,
              available: Boolean(meta.name && meta.description), readiness: "instructions_only",
              reason: meta.name && meta.description ? "说明可读取；外部工具和依赖仍需按任务核对。" : "元数据不完整，尚不能选择。", copies: [] };
            duplicates.set(key, item); result.push(item);
          } catch { warnings.push(`${source} / ${relative(root, file)} 无法作为技能读取。`); }
        }
      }
    }
    try { walk(root, 0); } catch { warnings.push(`${source}技能目录暂不可读取。`); }
  }
  const names = new Map();
  for (const item of result) if (item.name) names.set(item.name, (names.get(item.name) || 0) + 1);
  for (const item of result) if (names.get(item.name) > 1) item.reason = "存在同名但不同内容的说明，请按来源选择；依赖待核对。";
  return { skills: result, warnings: [...new Set(warnings)].slice(0, 30) };
}

// Discovery returns only metadata. The foreground can then read one actual method
// even when its skill root is outside the confirmed project's read boundary.
export function querySkills(runtime, { query = "", id } = {}) {
  const catalog = listExistingSkills(runtime);
  if (id) {
    const item = catalog.skills.find(skill => skill.id === id);
    if (!item?.available) throw new Error("请选择现有清单中的可用技能。");
    const [loaded] = verifySelectedSkills([item], runtime);
    return { id, name: item.name, path: loaded.path, hash: loaded.hash, instructions: loaded.instructions,
      interpretation: "按当前讨论目标采用此方法；引用文件和外部依赖仍需核对。" };
  }
  const terms = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
  const byName = new Map();
  for (const skill of catalog.skills) {
    if (terms.length && !terms.some(term => [skill.name, skill.title, skill.purpose, skill.description].some(text => String(text || "").toLowerCase().includes(term)))) continue;
    if (!byName.has(skill.name) || (!byName.get(skill.name).available && skill.available)) byName.set(skill.name, skill);
  }
  const matching = [...byName.values()].sort((a, b) => Number(b.frequent) - Number(a.frequent));
  return { skills: matching.slice(0, 12).map(({ id, name, title, purpose, description, source, available }) =>
    ({ id, name, title, purpose, description: description.slice(0, 240), source, available })),
    total: matching.length, truncated: matching.length > 12, warnings: catalog.warnings };
}

export function verifySelectedSkills(items = [], runtime) {
  if (!Array.isArray(items) || items.length > MAX_SELECTED) throw new Error("每个任务最多选择 3 个已有技能。");
  if (!items.length) return [];
  const catalog = listExistingSkills(runtime).skills;
  const result = [], names = new Set();
  let total = 0;
  for (const requested of items) {
    if (!requested || typeof requested.id !== "string") throw new Error("请选择清单中的真实技能。");
    const item = catalog.find(candidate => candidate.id === requested.id);
    if (!item?.available || item.hash !== requested.hash || resolve(item.path) !== resolve(requested.path || "")) throw new Error("技能文件已变化或不在现有清单，请刷新后重新选择。");
    if (names.has(item.name)) throw new Error("同一任务不能重复选择同名技能。");
    const root = skillRoots(runtime).find(([, value]) => isInside(resolve(value), resolve(item.path)))?.[1];
    if (!root) throw new Error("技能不在允许的目录内。");
    const loaded = safeRead(item.path, root);
    if (loaded.hash !== item.hash) throw new Error("技能在发布时发生变化，请重新核对。");
    total += loaded.bytes;
    if (total > 128 * 1024) throw new Error("所选技能正文总量过大，请缩小本次流程。");
    names.add(item.name); result.push({ id: item.id, name: item.name, description: item.description, ...loaded });
  }
  return result;
}

// Compare delivered text with the already pinned snapshot. This verifies what
// the model received, without claiming that the file stayed unchanged on disk.
export function skillReadEvidence(skill, args, result) {
  const chunks = result?.content?.filter(item => item?.type === "text" && typeof item.text === "string") ?? [];
  const text = chunks.length ? chunks.map(item => item.text).join("\n") : null;
  const truncation = result?.details?.truncation;
  const truncated = typeof truncation?.truncated === "boolean" ? truncation.truncated : text === null ? null : false;
  const fromLine = args.offset === undefined ? 1 : Number.isInteger(args.offset) && args.offset > 0 ? args.offset : null;
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : null;
  const validRequest = fromLine !== null && (args.limit === undefined || limit !== null);
  const complete = validRequest && fromLine === 1 && (limit === null || limit >= skill.instructions.split("\n").length)
    && truncated === false && chunks.length === 1 && text === skill.instructions;
  const body = typeof truncation?.content === "string" ? truncation.content
    : text?.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, "");
  const lines = complete ? skill.instructions.split("\n").length : body ? body.split("\n").length : 0;
  return {
    id: skill.id, name: skill.name, path: skill.path, selectedHash: skill.hash, hash: complete ? skill.hash : null,
    read: { fromLine, toLine: fromLine !== null && lines ? fromLine + lines - 1 : null, limit, truncated,
      complete, version: complete ? "verified" : "unverified" },
  };
}
