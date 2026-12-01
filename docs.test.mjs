import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

const root = import.meta.dirname;
const docs = ["AGENTS.md", "README.md", ...readdirSync(join(root, "docs"))
  .filter(name => name.endsWith(".md")).map(name => `docs/${name}`)];
const read = path => readFileSync(path, "utf8").replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*/gm, "");

test("repository documentation resolves local file links and headings", () => {
  const missing = [];
  for (const doc of docs) {
    const file = join(root, doc);
    for (const match of read(file).matchAll(/\[[^\]\n]+\]\(<?([^)>\n]+)>?\)/g)) {
      const address = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(address)) continue;
      const [path, anchor] = address.split("#").map(decodeURIComponent);
      const target = path ? resolve(dirname(file), path) : file;
      if (relative(root, target).startsWith("..") || !existsSync(target)) {
        missing.push(`${doc}: ${address}`);
        continue;
      }
      if (anchor && target.endsWith(".md")) {
        const headings = [...read(target).matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)].map(([, title]) =>
          title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-"));
        if (!headings.includes(anchor)) missing.push(`${doc}: ${address}`);
      }
    }
  }
  assert.deepEqual(missing, [], "仓内文档引用或标题不存在");
});
