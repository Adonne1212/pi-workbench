// The desk and the scheduler use the same order, including ties within a millisecond.
export function compareExecutionOrder(a, b) {
  const running = Number(b.status === "running") - Number(a.status === "running");
  return running || (b.priority ?? 0) - (a.priority ?? 0)
    || (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id);
}

// A file can be declared as a path alone or explicitly as “文件：relative/path”.
export function missingDeliverableFiles(task) {
  const normalize = path => path.replaceAll("\\", "/").replace(/^\.\//, "");
  const cwd = normalize(task.workspace?.cwd || "").replace(/\/$/, "");
  const names = new Set();
  for (const line of task.deliverables || []) {
    const explicit = /^文件\s*[:：]\s*(.+)$/u.exec(line.trim());
    const path = explicit?.[1] ?? line.trim();
    if (explicit || /^(?:[^\s<>:"|?*]+[\\/])*[^\s<>:"|?*\\/]+\.[\p{L}\d]{1,12}$/u.test(path))
      names.add(normalize(path));
  }
  const absolute = path => /^(?:\/|[A-Za-z]:\/)/.test(path) ? path : cwd + "/" + path;
  const saved = new Set((task.report?.artifacts || []).flatMap((path, i) =>
    task.report.artifactStates?.[i] === "saved" ? [absolute(normalize(path))] : []));
  return [...names].filter(name => !saved.has(absolute(name)));
}

export function needsReviewReason(task) {
  const report = task.report;
  if (!report) return false;
  return missingDeliverableFiles(task).length > 0 || reviewRows(task.acceptance || [], report.reportedChecks || []).some(row => row.status !== "PASS")
    || (report.artifacts || []).some((_, index) => !["saved", "directory", "external"].includes(report.artifactStates?.[index]))
    || (task.checks || []).some(command => !(task.evidence || []).some(item =>
      !item.superseded && item.runId === task.run?.id && item.command === command && item.passed !== false))
    || Boolean(report.limitations?.length);
}

export function criterionId(index) { return "AC-" + String(index + 1).padStart(2, "0"); }

export function reviewRows(criteria, claims) {
  const grouped = new Map();
  for (const claim of claims) {
    if (!grouped.has(claim.id)) grouped.set(claim.id, []);
    grouped.get(claim.id).push(claim);
  }
  const rows = criteria.map((criterion, index) => {
    const id = criterionId(index), matches = grouped.get(id) || [];
    grouped.delete(id);
    return { id, criterion, status: !matches.length ? "missing" : matches.length > 1 ? "duplicate" : matches[0].status, matches };
  });
  for (const [id, matches] of grouped) rows.push({ id, status: "unknown", matches });
  return rows;
}
