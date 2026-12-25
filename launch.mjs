#!/usr/bin/env node
import { startWorkbench, workbenchRuntime } from "./runtime.mjs";
import { TaskStore } from "./store.mjs";

if (process.argv.length > 2 && process.argv[2] !== "--rpc") {
  console.error("Usage: node launch.mjs [--rpc]");
  process.exit(2);
}

let store;
try {
  const runtime = workbenchRuntime();
  store = new TaskStore(runtime.home);
  store.claimFrontend(process.pid, "terminal");
  store.update(state => { delete state.webModel; });
  const pi = startWorkbench(runtime, { rpc: process.argv[2] === "--rpc" });
  pi.on("error", error => { console.error(error.message); process.exitCode = 1; });
  pi.on("close", code => {
    store.releaseFrontend(process.pid);
    store.close();
    process.exitCode = code ?? 1;
  });
} catch (error) {
  store?.close();
  console.error(error.message);
  process.exitCode = 1;
}
