import { readFileSync } from "node:fs";
import { join } from "node:path";

// Only the local Strata bridge has a known unauthenticated health contract.
// Never follow redirects, forward provider credentials, or send workbench data.
export function modelHealth({agentDir, model}, request = fetch, now = Date.now) {
  if (!model?.startsWith("strata-local/")) return null;
  let url;
  try {
    const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
    url = new URL(config.providers["strata-local"].baseUrl);
  } catch { return null; }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      !/^\/v1\/?$/.test(url.pathname) || url.search || url.hash) return null;

  let status = "checking", checked, pending;
  async function probe() {
    try {
      const response = await request(url.origin + "/health", {
        redirect: "error", signal: AbortSignal.timeout(2000),
      });
      const body = await response.json();
      return response.ok && body?.status === "ok";
    } catch { return false; }
  }
  function refresh() {
    return pending ??= probe().then(ok => {
      status = ok ? "reachable" : "unavailable";
      checked = now();
      pending = undefined;
      return ok;
    });
  }
  function snapshot() {
    if (checked === undefined || now() - checked >= 10000) void refresh();
    return status;
  }
  // Called synchronously only when a worker could actually claim queued work.
  function canDispatch() {
    if (checked === undefined || now() - checked >= (status === "reachable" ? 3000 : 10000)) {
      void refresh();
      return false;
    }
    return status === "reachable";
  }
  return { refresh, snapshot, canDispatch };
}
