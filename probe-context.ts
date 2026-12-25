import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Even with --no-context-files Pi normally appends the working directory.
// Override the final prompt, not its prefix, in the isolated probe process.
export default function probeContext(pi: ExtensionAPI) {
  pi.on("before_agent_start", () => ({
    systemPrompt: "You are checking connectivity. Answer with only PI_OK.",
  }));
  pi.registerCommand("workbench-probe-context", {
    description: "Identify the isolated connection check",
    handler: async () => {},
  });
}
