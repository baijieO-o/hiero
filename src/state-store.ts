import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { TaskContract } from './contracts.js';
import { instanceDataDir } from './instance-data.js';

export type TaskStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export interface TaskRecord {
  task_id: string;
  workspace_path: string;
  goal: string;
  status: TaskStatus;
  last_state: string;
  created_at: string;
  updated_at: string;
}

const taskSettingsSchema = z.object({
  model_config: z.object({ preferred_model: z.string(), fallback_chain: z.array(z.string()) }),
  permission_mode: z.enum(['strict', 'standard', 'auto']),
  context_mode: z.enum(['ephemeral', 'persistent_md']),
  acceptance_criteria: z.array(z.string()),
  budget_envelope: z.object({ max_tokens: z.number(), max_time_ms: z.number() }),
});

export interface TaskTransitionRecord {
  task_id: string;
  from_state: string | null;
  to_state: string;
  at: string;
}

export type SubtaskStatus = 'running' | 'completed' | 'turn_limit' | 'budget_exceeded' | 'cancelled' | 'failed' | 'interrupted';

export interface SubtaskRecord {
  subtask_id: string;
  parent_task_id: string | null;
  workspace_path: string;
  mode: string;
  goal: string;
  status: SubtaskStatus;
  messages: unknown[];
  calls: unknown[];
  modified_files: string[];
  /** Content hash of each modified file when its write succeeded. Used to verify an interrupted write. */
  file_hashes: Record<string, string>;
  created_at: string;
  updated_at: string;
}

/** Mutable part of a sub-task. Written after every model turn so an interrupted sub-task keeps its progress. */
export interface SubtaskState {
  status: SubtaskStatus;
  messages: readonly unknown[];
  calls: readonly unknown[];
  modifiedFiles: readonly string[];
  fileHashes?: Readonly<Record<string, string>>;
}

/** Stored in `modified_files_json`. Older rows hold a bare array of paths and are still read. */
interface StoredModifiedFiles {
  files: string[];
  hashes: Record<string, string>;
}

function parseModifiedFiles(json: string): StoredModifiedFiles {
  const parsed = JSON.parse(json) as unknown;
  if (Array.isArray(parsed)) return { files: parsed as string[], hashes: {} };
  return parsed as StoredModifiedFiles;
}

interface SubtaskRow {
  subtask_id: string;
  parent_task_id: string | null;
  workspace_path: string;
  mode: string;
  goal: string;
  status: SubtaskStatus;
  messages_json: string;
  calls_json: string;
  modified_files_json: string;
  created_at: string;
  updated_at: string;
}

function toSubtaskRecord(row: SubtaskRow): SubtaskRecord {
  return {
    subtask_id: row.subtask_id,
    parent_task_id: row.parent_task_id,
    workspace_path: row.workspace_path,
    mode: row.mode,
    goal: row.goal,
    status: row.status,
    messages: JSON.parse(row.messages_json) as unknown[],
    calls: JSON.parse(row.calls_json) as unknown[],
    ...(({ files, hashes }) => ({ modified_files: files, file_hashes: hashes }))(parseModifiedFiles(row.modified_files_json)),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function defaultStorePath(): string {
  return join(instanceDataDir(), 'hiero.db');
}

/** Persists agent task state and transitions to a local SQLite file so they survive restarts. */
export class StateStore {
  private readonly db: DatabaseSync;

  public constructor(path = defaultStorePath()) {
    if (path !== ':memory:') mkdirSync(join(path, '..'), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        workspace_path TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        last_state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        contract_json TEXT
      );
      CREATE TABLE IF NOT EXISTS task_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        from_state TEXT,
        to_state TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        seq INTEGER NOT NULL,
        messages_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, seq)
      );
      CREATE TABLE IF NOT EXISTS subtasks (
        subtask_id TEXT PRIMARY KEY,
        parent_task_id TEXT,
        workspace_path TEXT NOT NULL,
        mode TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        calls_json TEXT NOT NULL,
        modified_files_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'contract_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN contract_json TEXT');
    }
  }

  public startTask(task: TaskContract, goal: string): void {
    const { task_id, workspace_path, ...settings } = task;
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO tasks (task_id, workspace_path, goal, status, last_state, created_at, updated_at, contract_json)
      VALUES (?, ?, ?, 'running', 'Plan', ?, ?, ?)`)
      .run(task_id, workspace_path, goal, now, now, JSON.stringify(taskSettingsSchema.parse(settings)));
  }

  public getTaskContract(taskId: string): TaskContract | undefined {
    const row = this.db.prepare('SELECT task_id, workspace_path, contract_json FROM tasks WHERE task_id = ?').get(taskId) as { task_id: string; workspace_path: string; contract_json: string | null } | undefined;
    if (!row || row.contract_json === null) return undefined;
    return { task_id: row.task_id, workspace_path: row.workspace_path, ...taskSettingsSchema.parse(JSON.parse(row.contract_json)) };
  }

  /** Marks an interrupted task as running again, keeping its original goal and workspace. */
  public resumeTask(taskId: string): void {
    this.db.prepare(`UPDATE tasks SET status = 'running', updated_at = ? WHERE task_id = ?`).run(new Date().toISOString(), taskId);
  }

  public recordTransition(taskId: string, fromState: string | null, toState: string): void {
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO task_transitions (task_id, from_state, to_state, at) VALUES (?, ?, ?, ?)').run(taskId, fromState, toState, now);
    this.db.prepare('UPDATE tasks SET last_state = ?, updated_at = ? WHERE task_id = ?').run(toState, now, taskId);
  }

  public finishTask(taskId: string, status: Exclude<TaskStatus, 'running' | 'interrupted'>): void {
    this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?').run(status, new Date().toISOString(), taskId);
  }

  /** Marks tasks left in `running` by a previous process as interrupted. Returns the affected task IDs. */
  public markRunningAsInterrupted(): string[] {
    const rows = this.db.prepare(`SELECT task_id FROM tasks WHERE status = 'running'`).all() as { task_id: string }[];
    this.db.prepare(`UPDATE tasks SET status = 'interrupted', updated_at = ? WHERE status = 'running'`).run(new Date().toISOString());
    return rows.map((row) => row.task_id);
  }

  /** Saves the message history after one completed tool-call batch so an interrupted task can resume from it. */
  public saveCheckpoint(taskId: string, messages: readonly unknown[], evidence: readonly unknown[]): void {
    const { seq } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM checkpoints WHERE task_id = ?').get(taskId) as unknown as { seq: number };
    this.db.prepare('INSERT INTO checkpoints (task_id, seq, messages_json, evidence_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(taskId, seq + 1, JSON.stringify(messages), JSON.stringify(evidence), new Date().toISOString());
  }

  public latestCheckpoint(taskId: string): { messages: unknown[]; evidence: unknown[] } | undefined {
    const row = this.db.prepare('SELECT messages_json, evidence_json FROM checkpoints WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(taskId) as { messages_json: string; evidence_json: string } | undefined;
    return row ? { messages: JSON.parse(row.messages_json) as unknown[], evidence: JSON.parse(row.evidence_json) as unknown[] } : undefined;
  }

  public getTask(taskId: string): TaskRecord | undefined {
    return this.db.prepare('SELECT task_id, workspace_path, goal, status, last_state, created_at, updated_at FROM tasks WHERE task_id = ?').get(taskId) as unknown as TaskRecord | undefined;
  }

  public listTasks(limit = 50): TaskRecord[] {
    return this.db.prepare('SELECT task_id, workspace_path, goal, status, last_state, created_at, updated_at FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as unknown as TaskRecord[];
  }

  public listTransitions(taskId: string): TaskTransitionRecord[] {
    return this.db.prepare('SELECT task_id, from_state, to_state, at FROM task_transitions WHERE task_id = ? ORDER BY id').all(taskId) as unknown as TaskTransitionRecord[];
  }

  public createSubtask(input: { subtaskId: string; parentTaskId: string | null; workspacePath: string; mode: string; goal: string }): void {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO subtasks (subtask_id, parent_task_id, workspace_path, mode, goal, status, messages_json, calls_json, modified_files_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', '[]', '[]', '[]', ?, ?)`)
      .run(input.subtaskId, input.parentTaskId, input.workspacePath, input.mode, input.goal, now, now);
  }

  /** Replaces the mutable state of a sub-task. Called after each model turn and at every exit. */
  public saveSubtaskState(subtaskId: string, state: SubtaskState): void {
    this.db.prepare(`UPDATE subtasks SET status = ?, messages_json = ?, calls_json = ?, modified_files_json = ?, updated_at = ? WHERE subtask_id = ?`)
      .run(state.status, JSON.stringify(state.messages), JSON.stringify(state.calls), JSON.stringify({ files: [...state.modifiedFiles], hashes: state.fileHashes ?? {} } satisfies StoredModifiedFiles), new Date().toISOString(), subtaskId);
  }

  public getSubtask(subtaskId: string): SubtaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM subtasks WHERE subtask_id = ?').get(subtaskId) as unknown as SubtaskRow | undefined;
    return row ? toSubtaskRecord(row) : undefined;
  }

  public listSubtasks(parentTaskId?: string, limit = 50): SubtaskRecord[] {
    const rows = parentTaskId === undefined
      ? this.db.prepare('SELECT * FROM subtasks ORDER BY updated_at DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM subtasks WHERE parent_task_id = ? ORDER BY updated_at DESC LIMIT ?').all(parentTaskId, limit);
    return (rows as unknown as SubtaskRow[]).map(toSubtaskRecord);
  }

  /** Marks sub-tasks left `running` by a previous process as interrupted. Their progress is kept for inspection or resume. */
  public markRunningSubtasksInterrupted(): string[] {
    const rows = this.db.prepare(`SELECT subtask_id FROM subtasks WHERE status = 'running'`).all() as { subtask_id: string }[];
    this.db.prepare(`UPDATE subtasks SET status = 'interrupted', updated_at = ? WHERE status = 'running'`).run(new Date().toISOString());
    return rows.map((row) => row.subtask_id);
  }

  public close(): void {
    this.db.close();
  }
}
