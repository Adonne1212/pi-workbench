import { renderMarkdown } from "./ui-core.js";

const source = document.querySelector("#source");
function markMatch(root, query) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement?.closest("button")) continue;
    const at = node.data.toLowerCase().indexOf(query);
    if (at < 0 || at + query.length > node.length) continue;
    const mark = document.createElement("mark");
    const match = node.splitText(at);
    match.splitText(query.length);
    match.replaceWith(mark);
    mark.append(match);
    return mark;
  }
}

const rendered = source && renderMarkdown(document, source.textContent, {
  async onCopy(text, button) {
    try { await navigator.clipboard.writeText(text); button.textContent = "已复制"; }
    catch { button.textContent = "请选择代码复制"; }
  },
});
if (source) {
  const query = new URLSearchParams(location.hash.slice(1)).get("find")?.trim().toLowerCase();
  // A Markdown delimiter or a hidden link target may only exist in the source.
  let match;
  if (query && query.length <= 100) match = markMatch(rendered,query) || markMatch(source,query);
  if (!source.contains(match ?? null)) source.replaceWith(rendered);
  if (match) requestAnimationFrame(()=>match.scrollIntoView({block:"center"}));
}
