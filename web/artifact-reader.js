import { renderMarkdown } from "./ui-core.js";
import { literalMatches } from "./report-search.js";

function matchesIn(root, query) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const groups = [];
  let count = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement?.closest("button")) continue;
    const offsets = [];
    for (const {start} of literalMatches(node.data,query)) offsets.push(start);
    if (offsets.length) {
      groups.push({node, offsets, first:count});
      count += offsets.length;
    }
  }
  return {groups,count};
}

// Only wrap the active match. Restore the original text node before moving,
// so long documents don't accumulate marks or split text nodes.
function navigate(root, matches, query) {
  const bar = document.createElement("nav");
  bar.className = "report-find";
  bar.setAttribute("aria-label","正文查找");
  const counter = document.createElement("span");
  counter.setAttribute("aria-live","polite");
  let index = 0, restore;
  function show(step) {
    restore?.();
    index = (index + step + matches.count) % matches.count;
    const {node,offsets,first} = matches.groups.findLast(group => group.first <= index);
    const at = offsets[index-first];
    const holder = document.createElement("span"), mark = document.createElement("mark");
    mark.textContent = node.data.slice(at,at+query.length);
    holder.append(node.data.slice(0,at),mark,node.data.slice(at+query.length));
    node.replaceWith(holder);
    restore = () => holder.replaceWith(node);
    counter.textContent = (index+1) + " / " + matches.count;
    requestAnimationFrame(()=>mark.scrollIntoView({block:"center"}));
  }
  bar.append(counter);
  for (const [label,step] of [["上一处",-1],["下一处",1]]) {
    const button = document.createElement("button");
    button.className = "text-button";
    button.textContent = label;
    button.onclick = () => show(step);
    bar.append(button);
  }
  if (matches.count>1) root.before(bar);
  show(0);
}

const source = document.querySelector("#source");
if (source) {
  const rendered = renderMarkdown(document, source.textContent, {
    async onCopy(text, button) {
      try { await navigator.clipboard.writeText(text); button.textContent = "已复制"; }
      catch { button.textContent = "请选择代码复制"; }
    },
  });
  const query = new URLSearchParams(location.hash.slice(1)).get("find")?.trim();
  let root = rendered, matches;
  if (query && query.length<=100) {
    matches = matchesIn(rendered,query);
    // Link targets and Markdown delimiters may exist only in the source.
    const raw = matchesIn(source,query);
    if (raw.count>matches.count) { root=source; matches=raw; }
  }
  if (root === rendered) source.replaceWith(root);
  if (matches?.count) navigate(root,matches,query);
}
