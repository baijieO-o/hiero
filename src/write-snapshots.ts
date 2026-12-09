import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { error, type HieroError } from './contracts.js';
import { serializeFileWrite } from './basic-tools.js';

export interface WriteSnapshot {
  path: string;
  /** Null when the file did not exist before the write. */
  previous: string | null;
  /** Hash of the content the agent wrote, used to detect later human edits. */
  writtenHash: string;
  requestId?: string;
}

export interface RollbackResult {
  restored: string[];
  skipped: string[];
}

export function hashContent(content: string | null): string {
  return createHash('sha256').update(content ?? '').digest('hex');
}

async function readOrNull(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null);
}

/**
 * Records file state before each agent write so a node can be rewound.
 * A file the human edited after the agent wrote it is left alone and reported as RBK-006.
 */
export class WriteSnapshotStore {
  private snapshots: WriteSnapshot[] = [];

  /** When `file` is set, snapshots survive restarts so a rollback can still run after the process exits. */
  public constructor(private readonly file?: string, private readonly requestId?: string, private readonly parent?: WriteSnapshotStore) {
    if (file && existsSync(file)) {
      this.snapshots = JSON.parse(readFileSync(file, 'utf8')) as WriteSnapshot[];
    }
  }

  public forRun(requestId: string): WriteSnapshotStore {
    return new WriteSnapshotStore(undefined, requestId, this);
  }

  private root(): WriteSnapshotStore { return this.parent ?? this; }

  public async captureBeforeWrite(path: string): Promise<{ previous: string | null }> {
    return { previous: await readOrNull(path) };
  }

  public recordWrite(path: string, previous: string | null, written: string): void {
    const root = this.root();
    root.snapshots.push({ path, previous, writtenHash: hashContent(written), ...(this.requestId ? { requestId: this.requestId } : {}) });
    root.persist();
  }

  public clear(): void {
    const root = this.root();
    root.snapshots = root.snapshots.filter((snapshot) => snapshot.requestId !== this.requestId);
    root.persist();
  }

  public list(): WriteSnapshot[] {
    return this.root().snapshots.filter((snapshot) => snapshot.requestId === this.requestId);
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.snapshots), 'utf8');
  }

  /** Reverts one file to its state before the agent's first write in this task. Returns false when a human edited it since. */
  public async revertFile(path: string): Promise<'restored' | 'skipped' | 'unknown'> {
    return serializeFileWrite(path, async () => {
      const root = this.root();
      const matching = this.list().filter((snapshot) => snapshot.path === path);
      const first = matching[0];
      const last = matching.at(-1);
      if (!first || !last) return 'unknown';
      const firstIndex = root.snapshots.indexOf(first);
      if (root.snapshots.slice(firstIndex).some((snapshot) => snapshot.path === path && snapshot.requestId !== this.requestId)) return 'skipped';
      const current = await readOrNull(path);
      if (hashContent(current) !== last.writtenHash) return 'skipped';
      if (first.previous === null) await rm(path, { force: true });
      else await writeFile(path, first.previous, 'utf8');
      root.snapshots = root.snapshots.filter((snapshot) => !matching.includes(snapshot));
      root.persist();
      return 'restored';
    });
  }

  /** Restores files in reverse write order. Files changed by a human since the agent wrote them are skipped. */
  public async rollback(): Promise<RollbackResult> {
    const result: RollbackResult = { restored: [], skipped: [] };
    for (const path of [...new Set(this.list().map((snapshot) => snapshot.path))].reverse()) {
      const outcome = await this.revertFile(path);
      if (outcome === 'restored') result.restored.push(path);
      else if (outcome === 'skipped') result.skipped.push(path);
    }
    return result;
  }
}

export function humanModifiedWarning(skipped: string[]): HieroError {
  return error('RBK-006', 'warning', `Files changed by a human after the agent wrote them were not rolled back: ${skipped.join(', ')}`, 'Review the listed files manually.');
}
