import assert from "node:assert/strict";
import { test } from "node:test";
import { selectConversation } from "./conversation-context.mjs";

test("conversation keeps whole turns and excludes unowned summaries and orphaned results", () => {
  const user = timestamp => ({role:"user", timestamp, content:[{type:"text", text:"重复"}]});
  const toolTurn = [{role:"assistant", content:[{type:"toolCall",id:"x"}]},
    {role:"toolResult",toolCallId:"x"}, {role:"assistant", content:"完成"}];
  const messages = [{role:"compactionSummary"}, ...toolTurn, user(1), ...toolTurn,
    user(2), {role:"assistant"}, {role:"branchSummary"}, user(3), ...toolTurn];
  function lookup({id,text}) {
    assert.equal(text,"重复");
    assert.notEqual(id,"user:3");
    return id === "user:1" ? "A" : null;
  }
  assert.deepEqual(selectConversation(messages,"A",lookup), [user(1), ...toolTurn, user(3), ...toolTurn]);
  assert.deepEqual(selectConversation(messages,null,lookup), [user(2), {role:"assistant"}, user(3), ...toolTurn]);
  assert.deepEqual(selectConversation(messages,"B",lookup), [user(3), ...toolTurn]);
  assert.deepEqual(selectConversation(toolTurn,"B",lookup), []);
});
