// Match literal text using original UTF-16 offsets, including when lowercasing
// would change the length of a character before the match.
export function* literalMatches(text, query) {
  if (!query || !text) return;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"giu");
  for (const match of text.matchAll(pattern)) yield {start:match.index,end:match.index+match[0].length};
}

// Count all occurrences, but group nearby hits. For Pi retain the next two
// passages and the last one, so a table of contents cannot hide the conclusion.
export function reportPassages(text, query, offset) {
  let matchCount=0, count=0, covered=0, last;
  const positions=[];
  for (const {start,end} of literalMatches(text,query)) {
    matchCount++;
    if (end <= covered) continue;
    covered=end+40;
    if (count++ < (offset ?? 0)) continue;
    if (positions.length < (offset === undefined ? 1 : 2)) positions.push({start,end});
    else last={start,end};
  }
  if (!positions.length) return;
  if (offset !== undefined && last) positions.push(last);
  let shown=0, previousEnd=0;
  const [excerpt,...additionalExcerpts]=positions.map(({start,end})=>{
    const left=Math.max(0,start-52), right=Math.min(text.length,end+90);
    shown+=right-Math.max(previousEnd,left);
    previousEnd=right;
    return (left ? "…" : "") + text.slice(left,right).replace(/\s+/gu," ") + (right<text.length ? "…" : "");
  });
  return {excerpt,matchCount,...(offset !== undefined && {omittedChars:text.length-shown}),...(additionalExcerpts.length && {additionalExcerpts}),
    ...(offset !== undefined && count>offset+3 && {nextPassage:offset+2})};
}
