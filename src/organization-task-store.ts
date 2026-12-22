import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { instanceDataDir } from './instance-data.js';

type TaskIdentity = Readonly<{ id: string; runId: string; parentId: string | null; seat: string; role: string }>;
type TerminalStatus = 'completed' | 'failed' | 'cancelled';
type TaskRecord = TaskIdentity & Readonly<{
  status: 'running' | TerminalStatus | 'interrupted'; createdAt: string; endedAt: string | null;
}>;

export class OrganizationTaskStore {
  private readonly db: DatabaseSync;

  // The host opens this once at startup, after the previous owner has stopped.
  public constructor(path = join(instanceDataDir(), 'organization-tasks.db')) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS organization_tasks (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT REFERENCES organization_tasks(id),
        seat TEXT NOT NULL, role TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
        created_at TEXT NOT NULL, ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS organization_tasks_run ON organization_tasks(run_id);`);
      this.db.prepare("UPDATE organization_tasks SET status = 'interrupted', ended_at = ? WHERE status = 'running'")
        .run(new Date().toISOString());
    } catch (cause) {
      this.db.close();
      throw cause;
    }
  }

  public close(): void { this.db.close(); }

  public start({ id, runId, parentId, seat, role }: TaskIdentity): void {
    const { changes } = this.db.prepare(`INSERT INTO organization_tasks
      (id, run_id, parent_id, seat, role, status, created_at)
      SELECT ?, ?, ?, ?, ?, 'running', ? WHERE (? IS NULL AND ? = ?) OR EXISTS (
        SELECT 1 FROM organization_tasks WHERE id = ? AND run_id = ? AND status = 'running'
      )`).run(id, runId, parentId, seat, role, new Date().toISOString(), parentId, id, runId, parentId, runId);
    if (!changes) throw new Error(`Cannot start organization task ${id}: invalid root or parent no longer running.`);
  }

  public finish(updates: readonly Readonly<{ id: string; status: TerminalStatus }>[]): void {
    if (!updates.length) return;
    const update = this.db.prepare("UPDATE organization_tasks SET status = ?, ended_at = ? WHERE id = ? AND status = 'running'");
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      for (const { id, status } of updates) {
        if (!update.run(status, now, id).changes) throw new Error(`Organization task ${id} is no longer running in storage.`);
      }
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  public list(runId: string): TaskRecord[] {
    return this.db.prepare(`SELECT id, run_id AS runId, parent_id AS parentId, seat, role, status,
      created_at AS createdAt, ended_at AS endedAt FROM organization_tasks WHERE run_id = ? ORDER BY rowid`)
      .all(runId) as TaskRecord[];
  }
}
