import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Hash of the file bytes, or undefined when the file does not exist. */
export async function hashFileContent(path: string): Promise<string | undefined> {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex');
  } catch {
    return undefined;
  }
}

export interface RecoveryDecision {
  /** Files whose current content matches the hash recorded when the write succeeded. The write has landed. */
  landed: string[];
  /** Files whose content differs from the record, or that no longer exist. The parent must redo them. */
  mismatched: string[];
}

/**
 * Compares the recorded hashes of an interrupted sub-task with the files on disk.
 * It never replays a write: it only reports what already landed and what must be regenerated.
 */
export async function decideRecovery(workspacePath: string, recorded: Record<string, string>): Promise<RecoveryDecision> {
  const landed: string[] = [];
  const mismatched: string[] = [];
  for (const [file, expected] of Object.entries(recorded)) {
    const current = await hashFileContent(resolve(workspacePath, file));
    if (current !== undefined && current === expected) landed.push(file);
    else mismatched.push(file);
  }
  return { landed, mismatched };
}
