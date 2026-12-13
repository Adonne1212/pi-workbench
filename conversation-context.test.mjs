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
    return id === "user:1" ? {kind:"task",taskId:"A"} : {kind:"global"};
  }
  const tasks = {A:{workspace:{project:"root"}},B:{workspace:{project:"root"}}};
  const select = id => selectConversation(messages,"task",{id,project:"root"},tasks,lookup);
  assert.deepEqual(select("A"), [user(1), ...toolTurn, user(3), ...toolTurn]);
  assert.deepEqual(selectConversation(messages,"global",null,tasks,lookup), [user(2), {role:"assistant"}, user(3), ...toolTurn]);
  assert.deepEqual(select("B"), [user(3), ...toolTurn]);
  assert.deepEqual(selectConversation(toolTurn,"task",null,tasks,lookup), []);
  assert.deepEqual(selectConversation(messages,"terminal"),messages);
  for (const scope of ["lookup","global","task"])
    assert.deepEqual(selectConversation(messages,scope,null,tasks,()=>({kind:"changed"})),[user(3),...toolTurn]);
  tasks.A.workspace.project="moved";
  assert.deepEqual(select("A"),[user(3),...toolTurn]);
});
