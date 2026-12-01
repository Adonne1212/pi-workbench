// Pi's Strata extension reports its diagnostic before cancelling native compaction.
// Preserve that cause through the following aborted event without exposing provider output.
function cause(message) {
  if (/token cap|max.tokens|length limit|maximum.*tokens/i.test(message)) return "摘要触及模型的输出上限";
  if (/context.*(?:overflow|length|window)|too many tokens/i.test(message)) return "输入超出模型上下文";
  if (/connect|fetch failed|network|timed? ?out|ECONN/i.test(message)) return "模型连接失败或超时";
  if (/unauthori|authenticat|api key|forbidden/i.test(message)) return "模型访问验证失败";
  if (/too (?:short|small)|nothing to compact|already compacted/i.test(message)) return "当前会话没有足够的可整理内容";
  return "摘要生成失败";
}

export function compactionUpdate(previous, event) {
  if (event.type === "compaction_start") return { phase: "running", message: "正在整理对话上下文" };
  if (event.type === "extension_ui_request" && event.method === "notify" &&
      event.notifyType === "error" && /^Strata compaction failed:/i.test(event.message || "")) {
    return { phase: "failed", message: cause(event.message) };
  }
  if (event.type !== "compaction_end") return null;
  if (event.result) return { phase: "succeeded", message: event.willRetry ? "上下文已整理，Pi 将重试上一轮请求" : "对话上下文已整理" };
  if (previous?.phase === "failed") return previous;
  return { phase: event.aborted ? "cancelled" : "failed",
    message: event.aborted ? "本次上下文整理已取消" : cause(event.errorMessage || "") };
}
