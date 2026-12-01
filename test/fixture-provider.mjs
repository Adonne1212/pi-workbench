import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

let call = 0;
export const codeCheck = "node -e \"if(require('node:fs').readFileSync('evidence.md','utf8')!=='SampleCode fixture optimized')process.exit(1);console.log('SampleCode check passed')\"";

function tool(name, args) {
  return { tool_calls: [{ index: 0, id: "workbench_call_" + ++call, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] };
}

function report(outcome, summary, next = "", extra = {}) {
  return { content: JSON.stringify({ outcome, summary, next, artifacts: [], ...extra }) };
}

function content(message) {
  return typeof message?.content === "string" ? message.content :
    (message?.content ?? []).map(item => item.text ?? "").join("\n");
}

export async function fixtureResponse(payload, config) {
  const names = (payload.tools ?? []).map(item => item.function.name);
  const last = payload.messages.at(-1);
  const user = content(payload.messages.findLast(item => item.role === "user"));
  let delta;
  if (names.includes("workbench_create")) {
    if (last.role === "tool") {
      delta = { content: "任务已登记。" };
    } else {
      const code = user.includes("SampleCode");
      // The saved draft must already be publishable: objective, acceptance, steps and
      // deliverables present with no unresolved question left. Only a writable task may
      // carry verification commands.
      delta = tool("workbench_create", {
        title: code ? "SampleCode source optimization" : "SamplePaper paper evidence",
        directory: code ? config.code : config.paper,
        objective: code ? "Validate the saved SampleCode checkout." : "Read the SamplePaper evidence and identify the author decision.",
        access: code ? "write" : "read",
        acceptance: code ? ["Run the agreed command in the project checkout."] : ["Read the project evidence and name the required judgment."],
        steps: code ? ["Update the fixture evidence file.", "Run the agreed verification command in the checkout."]
          : ["Read evidence.md in the paper project.", "Name the author decision the evidence supports."],
        constraints: code ? ["Edit only evidence.md in the checkout."] : ["Do not change any file in the paper project."],
        deliverables: code ? ["Updated evidence.md and the verification output."] : ["The author decision that the evidence supports."],
        checks: code ? [codeCheck] : [],
        unresolved: [],
      });
    }
  } else if (names.includes("bash")) {
    if (last.role === "tool") {
      const previousCall = payload.messages.findLast(item => item.role === "assistant" && item.tool_calls);
      if (previousCall.tool_calls[0].function.name === "edit") {
        delta = tool("bash", { command: codeCheck });
      } else {
        assert.match(content(last), /SampleCode check passed/);
        delta = report("complete", "Verified in the SampleCode fixture.", "", {
        checks: [{ id: "AC-01", status: "PASS", evidence: "SampleCode check passed" }], limitations: [],
      });
      }
    } else {
      const deadline = Date.now() + 70_000;
      while (!existsSync(config.release)) {
        assert.ok(Date.now() < deadline, "Fixture timed out while waiting to resume.");
        await setTimeout(100);
      }
      delta = tool("edit", { path: "evidence.md", edits: [{ oldText: "fixture evidence", newText: "SampleCode fixture optimized" }] });
    }
  } else {
    assert.ok(names.includes("read") && !names.includes("write") && !names.includes("bash"));
    if (last.role === "tool") {
      assert.match(content(last), /SamplePaper fixture evidence/);
      delta = report("decision", "Retrieved SamplePaper evidence from the paper project.", "Choose which paper claim the evidence supports.");
    } else {
      delta = tool("read", { path: "evidence.md" });
    }
  }

  const event = {
    id: "fixture", object: "chat.completion.chunk", created: 1, model: payload.model,
    choices: [{ index: 0, delta, finish_reason: null }],
  };
  const finish = {
    ...event, choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
  };
  return [JSON.stringify(event), JSON.stringify(finish), "[DONE]"].map(item => "data: " + item + "\n\n").join("");
}
