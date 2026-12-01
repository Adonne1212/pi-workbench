import { renderMarkdown } from "./ui-core.js";

const source = document.querySelector("#source");
if (source) source.replaceWith(renderMarkdown(document, source.textContent, {
  async onCopy(text, button) {
    try { await navigator.clipboard.writeText(text); button.textContent = "已复制"; }
    catch { button.textContent = "请选择代码复制"; }
  },
}));
