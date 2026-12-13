import { randomUUID } from "node:crypto";
import { inspectWorkspace } from "./workspace.mjs";

// User-defined collections group workspaces. They never grant a worker access to another directory.
export class Projects {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, goal TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_roots (
        identity TEXT PRIMARY KEY, directory TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id));
      CREATE INDEX IF NOT EXISTS project_members ON project_roots(project_id)`);
  }

  list() {
    const projects = new Map();
    for (const row of this.db.prepare(`SELECT p.*, r.directory, r.identity,
      (SELECT max(sequence) FROM project_decisions WHERE project=p.id) AS decisionVersion FROM projects p
      LEFT JOIN project_roots r ON r.project_id=p.id ORDER BY p.name,r.directory`).all()) {
      if (!projects.has(row.id)) projects.set(row.id, {
        id: row.id, name: row.name, goal: row.goal, revision: row.revision, decisionVersion: row.decisionVersion ?? 0, roots: [],
      });
      if (row.identity) projects.get(row.id).roots.push({ directory: row.directory, identity: row.identity });
    }
    return [...projects.values()];
  }

  forWorkspace(identity) {
    return this.db.prepare(`SELECT p.id,p.name,p.goal FROM projects p JOIN project_roots r
      ON p.id=r.project_id WHERE r.identity=?`).get(identity);
  }

  save(input) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    if (!name || name.length > 80 || goal.length > 2000) throw Error("请填写项目名称，名称最多 80 字，目标最多 2000 字。");
    if (!Array.isArray(input.directories) || !input.directories.length || input.directories.length > 32)
      throw Error("请提供 1 至 32 个工作目录。");
    const roots = input.directories.map(directory => inspectWorkspace(directory, "read"));
    if (new Set(roots.map(root => root.project)).size !== roots.length)
      throw Error("同一 Git 仓库或目录只需关联一次。");
    const id = input.id ?? randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT id FROM projects WHERE name=? AND id<>?").get(name,id))
        throw Error("已有同名项目，请使用不同的名称。");
      if (input.id != null) {
        const changed = this.db.prepare("UPDATE projects SET name=?,goal=?,revision=revision+1 WHERE id=? AND revision=?")
          .run(name,goal,id,input.revision ?? null);
        if (!changed.changes) throw Error("项目已更新，请重新打开后核对。");
        this.db.prepare("DELETE FROM project_roots WHERE project_id=?").run(id);
      } else {
        this.db.prepare("INSERT INTO projects VALUES (?,?,?,1)").run(id,name,goal);
      }
      const add = this.db.prepare("INSERT INTO project_roots VALUES (?,?,?)");
      for (const root of roots) {
        const owner = this.forWorkspace(root.project);
        if (owner) throw Error("该工作区已关联至「" + owner.name + "」：" + root.root);
        add.run(root.project,root.root,id);
      }
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
