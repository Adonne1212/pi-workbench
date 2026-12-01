import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

const sizeLimit = 64 * 1024 * 1024;

// Read from one handle and use the same bytes for extraction and version checks.
export async function pdfBytes(file) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > sizeLimit) throw new Error("请选择不超过 64 MiB 的 PDF 文件。");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("读取期间文件发生变化，请重新查阅。");
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== info.size || after.ctimeMs !== info.ctimeMs) throw new Error("读取期间文件发生变化，请重新查阅。");
    if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new Error("文件缺少 PDF 标识。");
    return bytes;
  } finally { await handle.close(); }
}

export const pdfVersion = bytes => createHash("sha256").update(bytes).digest("hex");

export function pageText(bytes, page) {
  return new Promise((resolve, reject) => {
    const child = execFile("pdftotext", ["-f", String(page), "-l", String(page), "-enc", "UTF-8", "-nopgbrk", "-", "-"],
      { cwd: dirname(process.execPath), windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (error.code === "ENOENT") return reject(new Error("查阅 PDF 需要本机可用的 pdftotext（Poppler）。"));
        if (/page range|first page.*last page/i.test(stderr)) return reject(new Error("所选页码超出这份 PDF 的范围。"));
        reject(new Error("无法提取这一页，请核对文件是否受保护、损坏或页面过大。"));
      });
    // Poppler can close stdin early for a corrupt, encrypted or invalid-range PDF.
    child.stdin.on("error", error => { if (error.code !== "EPIPE" && error.code !== "EOF") reject(error); });
    child.stdin.end(bytes);
  });
}
