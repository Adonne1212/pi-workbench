import { randomUUID } from "node:crypto";

function required(value, limit, name) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit)
    throw Error("请填写" + name + "，最多 " + limit + " 字。");
  return value.trim();
}

export class Decisions {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_decisions (
      sequence INTEGER PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      id TEXT NOT NULL, revision INTEGER NOT NULL, request TEXT NOT NULL UNIQUE,
      statement TEXT NOT NULL, reason TEXT NOT NULL, source TEXT, retired INTEGER NOT NULL,
      recorded INTEGER NOT NULL, UNIQUE(project,id,revision));
      CREATE INDEX IF NOT EXISTS decision_feed ON project_decisions(project, sequence)`);
  }

  history(project) {
    return this.db.prepare(`SELECT id,revision,statement,reason,source,retired,recorded
      FROM project_decisions WHERE project=? ORDER BY sequence DESC`).all(project)
      .map(row => ({...row, source: JSON.parse(row.source), retired: Boolean(row.retired)}));
  }

  context(project) {
    // A retired latest version must suppress every earlier version, even beyond the prompt budget.
    return this.db.prepare(`SELECT id,revision,statement,recorded FROM project_decisions AS d
      WHERE project=? AND retired=0 AND NOT EXISTS (
        SELECT 1 FROM project_decisions AS newer WHERE newer.project=d.project
        AND newer.id=d.id AND newer.revision>d.revision)
      ORDER BY sequence DESC LIMIT 6`).all(project);
  }

  save(input) {
    const project = required(input.project, 80, "项目编号");
    const request = required(input.request, 100, "操作编号");
    const reason = required(input.reason, 1200, "决定依据");
    const retired = input.retired === true;
    const statement = required(input.statement, 400, "决定");
    const id = input.id ?? randomUUID();
    const revision = input.revision ?? 0;
    if (!Number.isSafeInteger(revision) || revision < 0 || Boolean(revision) !== (input.id != null) || (!revision && retired))
      throw Error("决定版本无效。");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const replay = this.db.prepare("SELECT * FROM project_decisions WHERE request=?").get(request);
      if (replay) {
        if (replay.project !== project || (revision && replay.id !== id) || replay.revision !== revision + 1 ||
            replay.statement !== statement || replay.reason !== reason || Boolean(replay.retired) !== retired ||
            (JSON.parse(replay.source)?.id ?? null) !== (input.taskId ?? null))
          throw Error("操作编号已用于其他决定。");
        this.db.exec("COMMIT");
        return {id:replay.id, revision:replay.revision};
      }
      const current = this.db.prepare("SELECT revision FROM projects WHERE id=?").get(project);
      if (current?.revision !== input.projectRevision || !current) throw Error("项目已变化，请重新核对关联目录。");
      const prior = this.db.prepare("SELECT * FROM project_decisions WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1").get(project,id);
      if ((prior?.revision ?? 0) !== revision || prior?.retired || (retired && statement !== prior.statement))
        throw Error("决定已更正或失效，请查看最新记录。");
      let source = null;
      if (input.taskId != null) {
        const task = this.store.read().tasks[input.taskId];
        if (!task?.workspace || this.store.projects.forWorkspace(task.workspace.project)?.id !== project)
          throw Error("依据任务已不属于此项目。");
        source = { id:task.id, title:task.title, revision:task.revision ?? 1, run:task.run?.id ?? null,
          status:task.status, summary:(task.report?.summary || task.objective || "").slice(0,1000) };
      }
      this.db.prepare(`INSERT INTO project_decisions(project,id,revision,request,statement,reason,source,retired,recorded)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(project,id,revision+1,request,statement,reason,source && JSON.stringify(source),Number(retired),Date.now());
      this.db.exec("COMMIT");
      return {id,revision:revision+1};
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
}
