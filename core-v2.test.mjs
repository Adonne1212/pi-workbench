import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { createJsonLineReader, lfLines, MessageAccumulator } from "./rpc-stream.mjs";
import { isInside, readProjectContext } from "./context.mjs";
import { listExistingSkills, parseSkillMetadata, skillRoots, verifySelectedSkills, querySkills, skillReadEvidence } from "./skills.mjs";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-workbench-core-v2-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function put(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

test("skill reading only verifies a complete returned body matching the pinned version", () => {
  const skill = { id: "method", name: "sample", path: "/skills/sample/SKILL.md", hash: "selected-version", instructions: "---\nname: sample\n---\nDo the work.\n" };
  const result = text => ({ content: [{ type: "text", text }] });
  const full = skillReadEvidence(skill, { path: skill.path }, result(skill.instructions));
  assert.equal(full.read.complete, true); assert.equal(full.read.version, "verified"); assert.equal(full.hash, skill.hash);
  for (const [args, output] of [
    [{ offset: 1, limit: 1 }, result("---\n\n[4 more lines in file. Use offset=2 to continue.]")],
    [{}, { ...result("---\nname: sample\n\n[Showing lines 1-2 of 5. Use offset=3 to continue.]"), details: { truncation: { truncated: true, content: "---\nname: sample", outputLines: 2 } } }],
    [{}, result(skill.instructions + "Changed after startup.\n")],
    [{}, undefined],
  ]) {
    const read = skillReadEvidence(skill, args, output);
    assert.equal(read.read.complete, false); assert.equal(read.read.version, "unverified");
    assert.equal(read.hash, null); assert.equal(read.selectedHash, skill.hash);
  }
  const partial = skillReadEvidence(skill, { offset: 1, limit: 1 }, result("---\n\n[4 more lines in file. Use offset=2 to continue.]"));
  assert.equal(partial.read.fromLine, 1); assert.equal(partial.read.toLine, 1); assert.equal(partial.read.limit, 1);
});

test("discussion discovers concise skill choices and reads only an explicitly selected real instruction", t => {
  const agentDir = fixture(t);
  put(join(agentDir, "skills", "method", "SKILL.md"), "---\nname: grilling\ndescription: clarify decisions\n---\nAsk one decision at a time.\n");
  put(join(agentDir, "skills", "other", "SKILL.md"), "---\nname: pdf\ndescription: read pdf files\n---\nPDF_PRIVATE_BODY\n");
  const runtime = { agentDir };
  const found = querySkills(runtime, { query: "需求" });
  assert.equal(found.skills.length, 1); assert.equal(found.skills[0].name, "grilling");
  assert.ok(!JSON.stringify(found).includes("Ask one decision"));
  const method = querySkills(runtime, { id: found.skills[0].id });
  assert.match(method.instructions, /Ask one decision/); assert.ok(!JSON.stringify(method).includes("PDF_PRIVATE_BODY"));
  assert.throws(() => querySkills(runtime, { id: "invented" }), /清单/);
});

function directoryLink(t, target, path) {
  try {
    symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    t.skip("This environment cannot create directory links; link containment remains unverified here.");
    return false;
  }
}

async function jsonRecords(chunks, options, consume = () => {}) {
  const stream = new PassThrough(), records = [], errors = [];
  createJsonLineReader(stream, record => { records.push(record); consume(record); }, error => errors.push(error), options);
  const ended = once(stream, "end");
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await ended;
  return { records, errors };
}

async function lines(chunks, maxBytes) {
  const result = [];
  for await (const line of lfLines(Readable.from(chunks), maxBytes)) result.push(line);
  return result;
}

function skillFixture(t) {
  const directory = fixture(t);
  const runtime = { agentDir: join(directory, "agent-custom"), userHome: join(directory, "user-fixture") };
  const roots = new Map(skillRoots(runtime));
  for (const root of roots.values()) mkdirSync(root, { recursive: true });
  return { directory, runtime, roots };
}

function skill(name, description = "A fixture skill for an explicit task.", body = "Read only the selected fixture.") {
  return "---\nname: " + name + "\ndescription: " + description + "\n---\n\n" + body + "\n";
}

function selection(item) {
  return { id: item.id, path: item.path, hash: item.hash };
}

test("RPC frames split only on LF; UTF-8 chunks preserve CJK, emoji, U+2028 and U+2029", async () => {
  const first = { type: "message_update", text: "中文🙂\u2028段落\u2029结束\n引用中的换行" };
  const second = { type: "response", success: true, value: "résumé" };
  const wire = Buffer.from(JSON.stringify(first) + "\r\n\n" + JSON.stringify(second));
  const splitEveryByte = [...wire].map(byte => Buffer.from([byte]));
  const { records, errors } = await jsonRecords(splitEveryByte);
  assert.deepEqual(records, [first, second]);
  assert.deepEqual(errors, []);
});

test("invalid, overlong and callback-failed RPC records do not discard later valid records", async () => {
  const { records, errors } = await jsonRecords([
    Buffer.from("not json\n"),
    Buffer.from('{"text":"'),
    Buffer.from("汉".repeat(12)),
    Buffer.from('"}\n{"step":1}\n{"step":2}\n'),
  ], { maxBytes: 20 }, record => {
    if (record.step === 1) throw new Error("fixture consumer rejected one record");
  });
  assert.deepEqual(records, [{ step: 1 }, { step: 2 }]);
  assert.equal(errors.length, 3);
  assert.match(errors[0].message, /invalid JSON/);
  assert.match(errors[1].message, /size limit/);
  assert.match(errors[2].message, /fixture consumer/);
});

test("RPC size accounting counts UTF-8 bytes and checks a trailing undecodable sequence", async () => {
  const fullLine = await jsonRecords([Buffer.from('{"s":"汉汉汉汉"}\n{"ok":1}\n')], { maxBytes: 18 });
  assert.deepEqual(fullLine.records, [{ ok: 1 }]);
  assert.equal(fullLine.errors.length, 1);
  assert.match(fullLine.errors[0].message, /size limit/);
  const tail = await jsonRecords([Buffer.from([0x61, 0x61, 0xe4])], { maxBytes: 2 });
  assert.deepEqual(tail.records, []);
  assert.equal(tail.errors.length, 1);
  assert.match(tail.errors[0].message, /size limit/);
});

test("history line iteration preserves Unicode separators, blank LF lines and final non-LF data", async () => {
  const input = Buffer.from("第一行🙂\u2028仍在第一行\r\n\n第二行\u2029仍在第二行");
  assert.deepEqual(await lines([...input].map(byte => Buffer.from([byte]))), [
    "第一行🙂\u2028仍在第一行", "", "第二行\u2029仍在第二行",
  ]);
});

test("history line limits apply to UTF-8 byte counts and to final decoder output", async () => {
  await assert.rejects(lines([Buffer.from("汉汉汉\n")], 8), /size limit/);
  await assert.rejects(lines([Buffer.from("漢漢"), Buffer.from("漢")], 8), /size limit/);
  // The incomplete final code point becomes U+FFFD only when decoder.end() runs.
  await assert.rejects(lines([Buffer.from([0x61, 0x61, 0xe4])], 2), /size limit/);
});

test("delta-only multi-block assistant output is readable; authoritative message_end replaces partial text", () => {
  const messages = new MessageAccumulator();
  const start = { role: "assistant", timestamp: 100, content: [] };
  messages.handle({ type: "message_start", message: start });
  const update = event => messages.handle({ type: "message_update", assistantMessageEvent: event });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: "第一" });
  update({ type: "text_delta", contentIndex: 0, delta: "段\u2028🙂" });
  update({ type: "text_end", contentIndex: 0, content: "第一段\u2028🙂" });
  update({ type: "thinking_start", contentIndex: 1 });
  update({ type: "thinking_delta", contentIndex: 1, delta: "internal fixture content must not render" });
  update({ type: "text_start", contentIndex: 2 });
  update({ type: "text_delta", contentIndex: 2, delta: "第二段" });
  assert.equal(messages.messages.get("assistant:100").text, "第一段\u2028🙂\n第二段");
  assert.deepEqual(start.content, []); // Event objects are not mutated by accumulation.
  messages.handle({ type: "message_end", message: {
    role: "assistant", timestamp: 100, stopReason: "stop",
    content: [
      { type: "text", text: "最终第一段" },
      { type: "toolCall", id: "fixture", name: "fixture_tool", arguments: { private: "do not render" } },
      { type: "text", text: "最终第二段" },
    ],
  } });
  assert.equal(messages.messages.get("assistant:100").text, "最终第一段\n最终第二段");
  update({ type: "text_delta", contentIndex: 0, delta: "late stale chunk" });
  assert.equal(messages.messages.get("assistant:100").text, "最终第一段\n最终第二段");
  assert.equal(messages.partial, null);
});

test("length stops remain visible after a reload even when only thinking blocks were produced", () => {
  const partial = { role:"assistant", timestamp:1, stopReason:"length", content:"第一段" };
  const empty = { ...partial, timestamp:2, content:[{ type:"thinking", thinking:"hidden" }] };
  const live = new MessageAccumulator(), restored = new MessageAccumulator();
  for (const message of [partial, empty]) live.handle({type:"message_end", message});
  restored.restore([partial, empty]);
  assert.deepEqual(live.messages, restored.messages);
  assert.match(live.messages.get("assistant:1").text, /^第一段\n\n.*长度上限/);
  assert.equal(live.messages.get("assistant:2").error, true);
  assert.doesNotMatch(live.messages.get("assistant:2").text, /hidden/);
});

test("legacy snapshots and missing-history fill do not overwrite newer authoritative assistant text", () => {
  const messages = new MessageAccumulator();
  messages.handle({ type: "message_start", message: { role: "assistant", timestamp: 101, content: [] } });
  messages.handle({ type: "message_update", message: {
    role: "assistant", timestamp: 101, content: [{ type: "text", text: "legacy partial" }],
  } });
  assert.equal(messages.messages.get("assistant:101").text, "legacy partial");
  messages.handle({ type: "message_end", message: {
    role: "assistant", timestamp: 101, content: [{ type: "text", text: "final result" }],
  } });
  messages.record({ role: "assistant", timestamp: 101, content: "older history" }, false, true);
  messages.record({ role: "user", timestamp: 101, content: "the user's prompt" }, false, true);
  assert.equal(messages.messages.get("assistant:101").text, "final result");
  assert.equal(messages.messages.get("user:101").text, "the user's prompt");
});

test("assistant errors remain visible without exposing raw provider errors; bounded history excludes tool messages", () => {
  const messages = new MessageAccumulator(2);
  messages.record({ role: "toolResult", timestamp: 1, content: "hidden tool fixture" });
  messages.record({ role: "assistant", content: "missing timestamp" });
  messages.record({ role: "user", timestamp: 1, content: "oldest prompt" });
  messages.record({ role: "user", timestamp: 2, content: "latest prompt" });
  messages.handle({ type: "message_end", message: {
    role: "assistant", timestamp: 3, content: [], stopReason: "error", errorMessage: "private provider diagnostic",
  } });
  assert.deepEqual([...messages.messages.keys()], ["user:2", "assistant:3"]);
  assert.equal(messages.messages.get("assistant:3").error, true);
  assert.ok(messages.messages.get("assistant:3").text.length > 0);
  assert.equal(JSON.stringify([...messages.messages.values()]).includes("private provider diagnostic"), false);
});

test("project context reports selected line numbers and permits normal auth/models/settings source files", t => {
  const directory = fixture(t), root = join(directory, "project"), cwd = join(root, "src");
  mkdirSync(cwd, { recursive: true });
  const path = put(join(root, "notes.md"), "标题\r\n第二行\u2028仍是同一行\r\n第三行\r\n第四行");
  const result = readProjectContext({ root, cwd }, { path: "../notes.md", fromLine: 2, maxLines: 2 });
  assert.equal(result.file, realpathSync(path));
  assert.equal(result.content, "2: 第二行\u2028仍是同一行\n3: 第三行");
  assert.equal(result.totalLines, 4);
  assert.equal(result.truncated, true);
  assert.match(result.interpretation, /不构成新的执行授权/);
  for (const name of ["auth.ts", "models.py", "settings.ts"]) {
    put(join(cwd, name), "fixture source");
    assert.equal(readProjectContext({ root, cwd }, { path: name }).content, "1: fixture source");
  }
});

test("project boundaries reject relative and absolute escape, including sibling names with the same prefix", t => {
  const directory = fixture(t), root = join(directory, "project");
  mkdirSync(root);
  const outside = put(join(directory, "project-backup", "private.txt"), "outside fixture");
  const workspace = { root, cwd: root };
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, outside), false);
  for (const path of [outside, "../project-backup/private.txt"]) {
    assert.throws(() => readProjectContext(workspace, { path }), /项目内/);
  }
});

test("project links are resolved before containment and links staying inside the project remain readable", t => {
  const directory = fixture(t), root = join(directory, "project");
  const outsideDirectory = join(directory, "outside"), insideDirectory = join(root, "materials");
  put(join(outsideDirectory, "notes.md"), "outside fixture");
  put(join(insideDirectory, "notes.md"), "inside fixture");
  if (!directoryLink(t, outsideDirectory, join(root, "external"))) return;
  if (!directoryLink(t, insideDirectory, join(root, "internal-alias"))) return;
  const workspace = { root, cwd: root };
  assert.throws(() => readProjectContext(workspace, { path: "external/notes.md" }), /项目内/);
  assert.equal(readProjectContext(workspace, { path: "internal-alias/notes.md" }).content, "1: inside fixture");
});

test("project reading refuses obvious binary files, sensitive config and overlarge files", t => {
  const root = fixture(t), workspace = { root, cwd: root };
  put(join(root, "nul.bin"), Buffer.from([0x61, 0x00, 0x62]));
  put(join(root, "invalid-utf8.bin"), Buffer.from([0xff, 0xfe, 0x80]));
  put(join(root, "large.txt"), Buffer.alloc(512 * 1024 + 1, 0x61));
  assert.throws(() => readProjectContext(workspace, { path: "nul.bin" }), /专用格式/);
  assert.throws(() => readProjectContext(workspace, { path: "invalid-utf8.bin" }), /UTF-8/);
  assert.throws(() => readProjectContext(workspace, { path: "large.txt" }), /512 KiB/);
  for (const path of [".env.local", ".git/config", "auth.json", "models.yaml", "settings.toml", "sessions/history.jsonl"]) {
    put(join(root, path), "synthetic configuration; no real credentials");
    assert.throws(() => readProjectContext(workspace, { path }), /项目内/);
  }
});

test("project context has bounded line and character ranges", t => {
  const root = fixture(t), workspace = { root, cwd: root };
  put(join(root, "long.txt"), "文".repeat(30_000));
  assert.throws(() => readProjectContext(workspace, { path: "long.txt", fromLine: 0 }), /1–240/);
  assert.throws(() => readProjectContext(workspace, { path: "long.txt", maxLines: 241 }), /1–240/);
  assert.throws(() => readProjectContext(workspace, { path: "long.txt", maxLines: 1.5 }), /1–240/);
  const result = readProjectContext(workspace, { path: "long.txt" });
  assert.equal(result.content.length, 24_000);
  assert.equal(result.truncated, true);
});

test("skill frontmatter handles folded/literal descriptions, BOM and quoted punctuation", () => {
  assert.deepEqual(parseSkillMetadata("\uFEFF---\r\nname: paper-writer\r\ndescription: >-\r\n  Read the selected paper.\r\n  Produce a cited outline.\r\n---\r\n"), {
    name: "paper-writer", description: "Read the selected paper. Produce a cited outline.",
  });
  assert.deepEqual(parseSkillMetadata("---\nname: code-review\ndescription: |-\n  Read the patch.\n  Explain risks.\n...\n"), {
    name: "code-review", description: "Read the patch.\nExplain risks.",
  });
  assert.deepEqual(parseSkillMetadata("---\nname: pdf\ndescription: Read the selected PDF.\n  Explain the quoted evidence.\n  Preserve the user's scope.\nlicense: MIT\n---\n"), {
    name: "pdf", description: "Read the selected PDF. Explain the quoted evidence. Preserve the user's scope.",
  });
  assert.equal(parseSkillMetadata('---\nname: pdf\ndescription: "Read PDFs: explain #1 first."\n---\n').description, "Read PDFs: explain #1 first.");
  assert.equal(parseSkillMetadata("---\nname: pdf\ndescription: 'The user''s selected PDF.'\n---\n").description, "The user's selected PDF.");
  assert.equal(parseSkillMetadata("---\nname: pdf\nname: xlsx\ndescription: Duplicate name is ambiguous.\n---\n").name, null);
  assert.deepEqual(parseSkillMetadata("# No metadata\nOrdinary markdown."), { name: null, description: null });
});

test("skill roots include Pi and the three existing clients without falling back to the real user's home", t => {
  const { directory, runtime, roots } = skillFixture(t);
  assert.deepEqual([...roots.keys()], ["Pi", "通用", "Codex", "Claude"]);
  for (const root of roots.values()) assert.equal(isInside(directory, root), true);
  const customOnly = skillRoots({ agentDir: join(directory, "isolated-agent") });
  for (const [, root] of customOnly) assert.equal(isInside(join(directory, "isolated-agent"), root), true);
  const inferredHome = join(directory, "inferred-user");
  const inferred = skillRoots({ agentDir: join(inferredHome, ".pi", "agent") });
  assert.equal(inferred.find(([source]) => source === "Codex")[1], join(inferredHome, ".codex", "skills"));
  assert.equal(listExistingSkills(runtime).skills.length, 0);
});

test("skill catalog deduplicates identical copies but keeps different same-name versions selectable", t => {
  const { runtime, roots } = skillFixture(t);
  const original = skill("paper-writer", "Write a sourced paper outline.", "Original instructions.");
  const changed = skill("paper-writer", "Write a sourced paper outline.", "Alternative reviewed instructions.");
  put(join(roots.get("Pi"), "paper-writer", "SKILL.md"), original);
  put(join(roots.get("通用"), "paper-writer", "SKILL.md"), original);
  put(join(roots.get("Codex"), "paper-writer", "SKILL.md"), changed);
  const { skills, warnings } = listExistingSkills(runtime);
  assert.deepEqual(warnings, []);
  assert.equal(skills.length, 2);
  assert.notEqual(skills[0].id, skills[1].id);
  const first = skills.find(item => item.source === "Pi");
  assert.equal(first.copies.length, 1);
  assert.equal(first.copies[0].source, "通用");
  assert.equal(first.available, true);
  assert.match(first.reason, /同名但不同内容/);
  const selected = verifySelectedSkills([selection(first)], runtime);
  assert.equal(selected[0].instructions, original);
  assert.equal(selected[0].hash, first.hash);
  assert.throws(() => verifySelectedSkills(skills.map(selection), runtime), /重复选择同名技能/);
});

test("skill selection binds to catalog identity, current file hash and path", t => {
  const { directory, runtime, roots } = skillFixture(t);
  const file = put(join(roots.get("Pi"), "pdf", "SKILL.md"), skill("pdf"));
  const selected = selection(listExistingSkills(runtime).skills[0]);
  assert.equal(verifySelectedSkills([selected], runtime)[0].name, "pdf");
  assert.throws(() => verifySelectedSkills([{ ...selected, hash: "0".repeat(64) }], runtime), /已变化|不在现有清单/);
  const arbitrary = put(join(directory, "outside", "SKILL.md"), skill("pdf"));
  assert.throws(() => verifySelectedSkills([{ ...selected, path: arbitrary }], runtime), /已变化|不在现有清单/);
  assert.throws(() => verifySelectedSkills([{ ...selected, id: "unknown-id" }], runtime), /已变化|不在现有清单/);
  writeFileSync(file, skill("pdf", "Changed description after the task was drafted."));
  assert.throws(() => verifySelectedSkills([selected], runtime), /已变化|不在现有清单/);
  const refreshed = selection(listExistingSkills(runtime).skills[0]);
  assert.equal(verifySelectedSkills([refreshed], runtime)[0].description, "Changed description after the task was drafted.");
});

test("broken skill metadata or binary instructions disable only that entry; valid skills remain usable", t => {
  const { runtime, roots } = skillFixture(t);
  put(join(roots.get("Pi"), "pdf", "SKILL.md"), skill("pdf"));
  put(join(roots.get("通用"), "broken", "SKILL.md"), "---\nname: broken\n---\nNo description.\n");
  put(join(roots.get("Claude"), "binary", "SKILL.md"), Buffer.from([0xff, 0xfe, 0x00]));
  const { skills, warnings } = listExistingSkills(runtime);
  assert.equal(skills.length, 2);
  const disabled = skills.find(item => item.name === "broken");
  assert.equal(disabled.available, false);
  assert.throws(() => verifySelectedSkills([selection(disabled)], runtime), /已变化|不在现有清单/);
  assert.ok(warnings.some(warning => warning.includes("无法作为技能读取")));
  assert.equal(verifySelectedSkills([selection(skills.find(item => item.name === "pdf"))], runtime)[0].name, "pdf");
});

test("skill directory links and linked roots warn locally while unrelated skills remain selectable", t => {
  const { directory, runtime, roots } = skillFixture(t);
  put(join(roots.get("Pi"), "pdf", "SKILL.md"), skill("pdf"));
  const externalSkill = join(directory, "external-skills", "ego-browser");
  put(join(externalSkill, "SKILL.md"), skill("ego-browser"));
  if (!directoryLink(t, externalSkill, join(roots.get("通用"), "ego-browser"))) return;
  rmSync(roots.get("Codex"), { recursive: true });
  if (!directoryLink(t, dirname(externalSkill), roots.get("Codex"))) return;
  const { skills, warnings } = listExistingSkills(runtime);
  assert.deepEqual(skills.map(item => item.name), ["pdf"]);
  assert.ok(warnings.some(warning => warning.includes("ego-browser") && warning.includes("链接")));
  assert.ok(warnings.some(warning => warning.includes("Codex") && warning.includes("根目录是链接")));
  assert.equal(verifySelectedSkills([selection(skills[0])], runtime)[0].name, "pdf");
});

test("skill selection rechecks links introduced after a draft was prepared", t => {
  const { directory, runtime, roots } = skillFixture(t);
  const originalDirectory = join(roots.get("Pi"), "pdf"), externalDirectory = join(directory, "external");
  const contents = skill("pdf");
  put(join(originalDirectory, "SKILL.md"), contents);
  put(join(externalDirectory, "SKILL.md"), contents);
  const selected = selection(listExistingSkills(runtime).skills[0]);
  rmSync(originalDirectory, { recursive: true });
  if (!directoryLink(t, externalDirectory, originalDirectory)) return;
  assert.throws(() => verifySelectedSkills([selected], runtime), /已变化|不在现有清单/);
});

test("skill count and body limits reject only oversized selections, not the whole catalog", t => {
  const { runtime, roots } = skillFixture(t);
  for (const name of ["one", "two", "three", "four"]) {
    put(join(roots.get("Pi"), name, "SKILL.md"), skill(name, "A substantial fixture workflow.", "x".repeat(45_000)));
  }
  const catalog = listExistingSkills(runtime).skills;
  assert.equal(catalog.length, 4);
  assert.equal(verifySelectedSkills(catalog.slice(0, 2).map(selection), runtime).length, 2);
  assert.throws(() => verifySelectedSkills(catalog.slice(0, 3).map(selection), runtime), /正文总量过大/);
  assert.throws(() => verifySelectedSkills(catalog.map(selection), runtime), /最多选择 3 个/);
  assert.deepEqual(verifySelectedSkills([], runtime), []);
  assert.throws(() => verifySelectedSkills("pdf", runtime), /最多选择 3 个/);
});

test("discussion can list a project directory without exposing excluded config or recursively reading files", t => {
  const root = fixture(t);
  put(join(root, "docs", "note.md"), "material");
  put(join(root, ".env"), "EXAMPLE=value");
  put(join(root, "models.py"), "class Model: pass");
  put(join(root, "settings.json"), "{}");
  const result = readProjectContext({ cwd: root, root }, { path: "." });
  assert.deepEqual(result.entries.map(item => item.name), ["docs", "models.py"]);
  assert.equal(result.entries[0].kind, "directory"); assert.equal(result.truncated, false);
});
