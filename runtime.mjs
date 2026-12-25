import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { selectedSession } from "./chat-versions.mjs";

export function workbenchRuntime() {
  const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
  const home = resolve(process.env.PI_WORKBENCH_HOME || join(agentDir, "workbench"));
  const prefixes = [process.env.npm_config_prefix, process.platform === "win32"
    ? process.env.APPDATA && join(process.env.APPDATA, "npm")
    : dirname(dirname(process.execPath)), join(homedir(), ".npm-global")].filter(Boolean);
  const cli = process.env.PI_WORKBENCH_PI_CLI || prefixes.map(prefix => join(prefix,
    process.platform === "win32" ? "node_modules" : "lib/node_modules",
    "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")).find(existsSync);
  if (!cli || !existsSync(cli)) throw new Error("请安装 Pi CLI，或将 PI_WORKBENCH_PI_CLI 指向其 cli.js。");
  const pin = join(home, "model.txt");
  const model = process.env.PI_WORKBENCH_MODEL || (existsSync(pin) ? readFileSync(pin, "utf8").trim() : "");
  return { agentDir, home, cli, model, modelLocked: Boolean(process.env.PI_WORKBENCH_MODEL) };
}

export function startWorkbench(runtime, { rpc = false, web = false, stdio = "inherit" } = {}) {
  const { agentDir, home, cli, model } = runtime;
  if (existsSync(join(home, "updates", "PI-WB-002", "install.lock"))) throw new Error("正在更新工作台，完成后再启动。");
  const sessions = join(home, "main-session");
  mkdirSync(sessions, { recursive: true });
  // Pi's --continue filters by launch directory. An unambiguous workbench session can be reopened by path.
  const saved = readdirSync(sessions, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
  const current = selectedSession(home) || (saved.length === 1 ? join(sessions, saved[0].name) : null);
  const resume = current ? ["--session", current] : ["--continue"];
  const args = [
    cli, "--offline", "--no-approve", "--no-extensions", "--no-mcp", "--no-builtin-tools",
    "--no-context-files", "--no-skills", "--no-prompt-templates", "--session-dir", sessions,
    // The web frontend resolves the exact model by RPC, including stale pins.
    ...resume, ...(model && !web ? ["--model", model] : []), "--extension", fileURLToPath(new URL("./extension.ts", import.meta.url)),
  ];
  const compaction = join(agentDir, "extensions", "strata-compaction.ts");
  if (existsSync(compaction)) args.push("--extension", compaction);
  if (rpc) args.push("--mode", "rpc");
  return spawn(process.execPath, args, {
    cwd: process.cwd(), stdio, windowsHide: true,
    env: {
      ...process.env, PI_WORKBENCH_HOME: home, PI_WORKBENCH_MODEL: model, PI_WORKBENCH_WEB: web ? "1" : "",
      PI_CODING_AGENT_DIR: agentDir,
      PI_WORKBENCH_PI_CLI: cli, PI_WORKBENCH_AGENT_DIR: agentDir,
    },
  });
}
