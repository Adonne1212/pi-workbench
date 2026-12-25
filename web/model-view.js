export function createModelView({ byId, el, fetch, post, refresh, getState, showNotice }) {
  const dialog = byId("model-dialog"), trigger = byId("model-open"), status = byId("model-status");
  const provider = byId("model-provider"), model = byId("model-id"), filter = byId("model-filter");
  const save = byId("model-save"), test = byId("model-test");
  let catalog, loading = false, generation = 0;
  const selected = () => model.value ? provider.value + "/" + model.value : null;
  const options = (node, items, preferred) => {
    node.replaceChildren(...items.map(value => {
      const option = el("option", "", value);
      option.value = value;
      return option;
    }));
    node.value = items.includes(preferred) ? preferred : items[0] ?? "";
  };
  function report(message = "", error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
  }
  function controls() {
    const state = getState(), key = selected();
    const locked = catalog?.locked, simulated = catalog?.preview;
    const stale = catalog?.current !== state.modelKey;
    const queued = state.tasks.some(t => t.status === "queued" && t.queuedModel !== key);
    const busy = state.connection !== "online" || state.busy || state.modelChanging;
    save.disabled = !key || loading || locked || stale || busy || queued || key === catalog?.current && catalog?.pinned;
    test.disabled = loading || !key || simulated || state.connection !== "online" || locked && key !== catalog.current;
    provider.disabled = model.disabled = filter.disabled = loading || locked;
    byId("model-test-hint").hidden = simulated;
    save.textContent = key && key === catalog?.current && !catalog.pinned ? "固定当前模型" : "应用模型";
    byId("model-scope").textContent = stale ? "模型已变化，请关闭后重新打开。" :
      locked ? "启动环境已通过 PI_WORKBENCH_MODEL 固定模型。" :
      queued ? "仍有排队任务。请等它们开始执行，或逐项暂停后再切换。" :
      busy ? "请等当前对话结束、Pi 就绪后再切换。" :
      simulated ? "预览仅演示模型选择，不会调用真实服务。" :
      "后续对话和新启动或续做的任务将把相关历史和材料发送给所选服务。正在执行的任务保持原模型。选择会保存在本机。";
  }
  function list(preferred) {
    const prefix = provider.value + "/";
    const ids = catalog.keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    filter.hidden = ids.length < 9;
    const matches = ids.filter(id => id.toLowerCase().includes(filter.value.trim().toLowerCase()));
    options(model, matches, preferred);
    report(matches.length || !ids.length ? "" : "没有匹配的模型。");
    controls();
  }
  async function open() {
    const attempt = ++generation;
    catalog = null;
    byId("model-choices").hidden = true;
    byId("model-guide").open = false;
    filter.value = "";
    report("正在读取本机 Pi 的模型…");
    render(getState());
    dialog.showModal();
    try {
      const res = await fetch("/api/models");
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (attempt !== generation || !dialog.open) return;
      catalog = data;
      const key = data.current || "";
      options(provider, [...new Set(data.keys.map(item => item.split("/")[0]))], key.split("/")[0]);
      list(key.slice(key.indexOf("/") + 1));
      byId("model-choices").hidden = !data.keys.length;
      byId("model-guide").open = !data.keys.length;
      if (!data.keys.length) report("尚未发现可用的模型，请先在 Pi 中配置授权。");
      else if (!key) report(data.locked ? "启动时指定的模型不可用，请核对 PI_WORKBENCH_MODEL 和授权。" : "请确认模型后再发送。");
    } catch {
      if (attempt !== generation) return;
      report("无法读取模型目录，请检查 Pi 是否已连接。", true);
      byId("model-guide").open = true;
    }
  }
  provider.onchange = () => { filter.value = ""; list(); };
  model.onchange = () => { report(); controls(); };
  filter.oninput = () => list(model.value);
  async function apply(check) {
    if (loading || !catalog || (check ? test : save).disabled) return;
    const key = selected(), attempt = generation;
    loading = true;
    report(check ? "正在独立测试连接…" : "正在切换模型…");
    controls();
    try {
      const result = await post(check ? "/api/models/test" : "/api/models/select", { key, expectedModel: catalog.current });
      if (!check) {
        await refresh();
        if (attempt === generation) dialog.close();
        showNotice("已选择 " + key + "。" + (getState().tasks.some(t => t.status === "running") ? "正在执行的任务保持原模型。" : ""));
      } else if (attempt === generation) report(key + " · " + result.message, !result.ok);
    } catch (error) {
      if (attempt === generation) report(error.message, true);
      if (!check) await refresh();
    } finally { loading = false; if (catalog) controls(); }
  }
  test.onclick = () => apply(true);
  save.onclick = () => apply(false);
  trigger.onclick = byId("connection").onclick = open;
  byId("model-close").onclick = () => dialog.close();
  function render(state) {
    const name = state.modelKey || (state.connection === "online" ? "选择模型" : "模型");
    if (trigger.textContent !== name) trigger.textContent = name;
    trigger.title = "模型与连接 · " + name;
    byId("model-current").textContent = "当前使用 · " + (state.modelKey || "未确认");
    if (dialog.open && catalog) controls();
  }
  return { render };
}
