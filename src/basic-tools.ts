import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { applyHunks, computeHunks, type Hunk } from './hunk-diff.js';
import type { RegisteredTool, ReviewPlan } from './tool-gateway.js';
import type { WriteSnapshotStore } from './write-snapshots.js';

export const writeFileInput = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const readFileInput = z.object({
  path: z.string().min(1),
  /** 1-based first line to return. Use with limit to page through large files. */
  offset: z.number().int().min(1).optional(),
  /** Maximum number of lines to return. */
  limit: z.number().int().min(1).max(2_000).optional(),
});
export const listDirInput = z.object({ path: z.string().default('.') });

export function resolveWorkspacePath(workspacePath: string, path: string): string {
  const target = resolve(workspacePath, path);
  const workspace = resolve(workspacePath);
  if (!isInside(workspace, target)) {
    throw new Error('Path must stay inside the configured workspace.');
  }
  const realWorkspace = realpathSync(workspace);
  const realTarget = realpathOfExisting(target);
  if (!isInside(realWorkspace, realTarget)) {
    throw new Error('Path must stay inside the configured workspace.');
  }
  return target;
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`) || candidate.startsWith(`${root}\\`);
}

/** Resolves symlinks for the longest existing prefix of a path, so links cannot escape the workspace. */
function realpathOfExisting(target: string): string {
  let current = target;
  const missing: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...missing);
}

/** Page size for read_file. Kept below the executor's tool-result cap so the continuation hint at the end is never clipped. */
const PAGE_CHARS = 12_000;

export function createReadFileTool(workspacePath: string): RegisteredTool<z.infer<typeof readFileInput>, { path: string; content: string }> {
  const listDirTool = createListDirTool(workspacePath);
  return {
    name: 'read_file',
    inputSchema: readFileInput,
    effect: 'read',
    execute: async ({ path, offset, limit }) => {
      const target = resolveWorkspacePath(workspacePath, path);
      const info = await stat(target);
      if (info.isDirectory()) {
        const listing = await listDirTool.execute({ path });
        return { path: target, content: JSON.stringify(listing.entries) };
      }
      const text = await readFile(target, 'utf8');
      if (offset === undefined && limit === undefined) {
        if (text.length <= PAGE_CHARS) return { path: target, content: text };
        const totalLines = text.split('\n').length;
        const page = text.slice(0, PAGE_CHARS);
        const shownLines = page.split('\n').length - 1;
        return {
          path: target,
          content: `${page}\n[truncated: showing about the first ${shownLines} of ${totalLines} lines; call read_file again with offset=${shownLines + 1} and limit to read the rest]`,
        };
      }
      const lines = text.split('\n');
      const start = (offset ?? 1) - 1;
      const count = limit ?? 500;
      // Take whole lines only, so the continuation offset always points at the first unread line.
      let end = start;
      let chars = 0;
      while (end < Math.min(start + count, lines.length)) {
        const added = (lines[end] ?? '').length + (end > start ? 1 : 0);
        if (end > start && chars + added > PAGE_CHARS) break;
        chars += added;
        end++;
      }
      const slice = lines.slice(start, end).join('\n');
      const hint = end < lines.length
        ? `\n[lines ${start + 1}-${end} of ${lines.length}; continue with offset=${end + 1}]`
        : `\n[end of file, ${lines.length} lines]`;
      return { path: target, content: slice + hint };
    },
  };
}

export function createListDirTool(workspacePath: string): RegisteredTool<z.infer<typeof listDirInput>, { path: string; entries: { name: string; type: 'file' | 'directory' }[] }> {
  return {
    name: 'list_dir',
    inputSchema: listDirInput,
    effect: 'read',
    execute: async ({ path }) => {
      const target = resolveWorkspacePath(workspacePath, path);
      const dirents = await readdir(target, { withFileTypes: true });
      const entries = dirents
        .slice(0, 500)
        .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' as const : 'file' as const }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
      return { path: target, entries };
    },
  };
}

export const searchFilesInput = z.object({
  /** Literal text to find (case-insensitive). */
  query: z.string().min(1).max(200),
  /** Directory, relative to the workspace, to search under. */
  path: z.string().default('.'),
  /** Maximum matches returned. */
  limit: z.number().int().min(1).max(200).default(50),
});

const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);
const SEARCH_MAX_FILE_BYTES = 1_000_000;

/**
 * Finds literal text across workspace files. Returns file, line number, and the matching line, capped by `limit`.
 * Read-only; skips dependency and build folders and very large files.
 */
export function createSearchFilesTool(workspacePath: string): RegisteredTool<z.infer<typeof searchFilesInput>, { query: string; matches: { file: string; line: number; text: string }[]; truncated: boolean }> {
  return {
    name: 'search_files',
    inputSchema: searchFilesInput,
    effect: 'read',
    execute: async ({ query, path, limit }) => {
      const root = resolveWorkspacePath(workspacePath, path);
      const needle = query.toLowerCase();
      const matches: { file: string; line: number; text: string }[] = [];
      let truncated = false;
      const walk = async (dir: string): Promise<void> => {
        if (truncated) return;
        const dirents = await readdir(dir, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirents) {
          if (truncated) return;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!SEARCH_SKIP_DIRS.has(entry.name)) await walk(full);
            continue;
          }
          if (!entry.isFile()) continue;
          const info = await stat(full);
          if (info.size > SEARCH_MAX_FILE_BYTES) continue;
          const text = await readFile(full, 'utf8').catch(() => undefined);
          if (text === undefined || text.includes('\u0000')) continue;
          const lines = text.split('\n');
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index] ?? '';
            if (!line.toLowerCase().includes(needle)) continue;
            if (matches.length >= limit) {
              truncated = true;
              return;
            }
            matches.push({ file: relative(workspacePath, full).split('\\').join('/'), line: index + 1, text: line.trim().slice(0, 300) });
          }
        }
      };
      await walk(root);
      return { query, matches, truncated };
    },
  };
}

export const editFileInput = z.object({
  path: z.string().min(1),
  /** Exact text to replace. Must occur exactly once in the file, so the edit is unambiguous. */
  old_string: z.string().min(1),
  new_string: z.string(),
});

/**
 * A file write ready to execute. `content` is the full final file text. `reviewedHash` is the hash of the text the
 * operator reviewed, so a write is refused if a human changed the file while approval was pending.
 */
export interface ReviewedFileWrite {
  target: string;
  content: string;
  reviewedHash: string;
}

function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Builds the preview for a whole-file change. `apply` keeps only the accepted hunks, so a rejected hunk is never written. */
function reviewFileWrite(target: string, current: string | null, proposed: string, displayPath: string): ReviewPlan<ReviewedFileWrite> {
  const original = current ?? '';
  const hunks: Hunk[] = computeHunks(original, proposed);
  const reviewedHash = contentHash(original);
  return {
    preview: { path: displayPath, created: current === null, hunks: hunks.map(({ id, removed, added }) => ({ id, removed, added })) },
    hunkIds: hunks.map((hunk) => hunk.id),
    apply: (accepted) => {
      const content = applyHunks(original, hunks, accepted);
      return content === original ? null : { target, content, reviewedHash };
    },
  };
}

/** Last queued write per file. Writes to the same file run one at a time; different files stay independent. */
const fileWriteQueues = new Map<string, Promise<unknown>>();

export function serializeFileWrite<T>(target: string, task: () => Promise<T>): Promise<T> {
  const previous = fileWriteQueues.get(target) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  fileWriteQueues.set(target, run);
  void run.finally(() => {
    if (fileWriteQueues.get(target) === run) fileWriteQueues.delete(target);
  }).catch(() => undefined);
  return run;
}

/**
 * Writes only if the file still matches the reviewed text. Snapshots the previous content first so it can be reverted.
 * The check and the write run under a per-file queue, so a second write to the same file waits for the first.
 */
async function executeFileWrite(write: ReviewedFileWrite, snapshots?: WriteSnapshotStore): Promise<void> {
  return serializeFileWrite(write.target, async () => {
    const current = await readFile(write.target, 'utf8').catch(() => null);
    if (contentHash(current ?? '') !== write.reviewedHash) {
      throw new Error('The file changed after review. Re-read it and propose the change again.');
    }
    const { previous } = snapshots ? await snapshots.captureBeforeWrite(write.target) : { previous: current };
    await mkdir(dirname(write.target), { recursive: true });
    await writeFile(write.target, write.content, 'utf8');
    snapshots?.recordWrite(write.target, previous, write.content);
  });
}

/** Applies one exact, unique string replacement. Unlike write_file, it never rewrites unrelated content. */
export function createEditFileTool(workspacePath: string, snapshots?: WriteSnapshotStore): RegisteredTool<z.infer<typeof editFileInput>, { path: string; replacements: number }, ReviewedFileWrite> {
  return {
    name: 'edit_file',
    inputSchema: editFileInput,
    irreversible: true,
    effect: 'workspace',
    review: async ({ path, old_string, new_string }) => {
      const target = resolveWorkspacePath(workspacePath, path);
      const current = await readFile(target, 'utf8');
      const occurrences = current.split(old_string).length - 1;
      if (occurrences === 0) throw new Error(`old_string was not found in "${path}". Read the file and copy the exact text.`);
      if (occurrences > 1) throw new Error(`old_string matches ${occurrences} places in "${path}". Include more surrounding context so it is unique.`);
      return reviewFileWrite(target, current, current.replace(old_string, () => new_string), path);
    },
    execute: async (write) => {
      await executeFileWrite(write, snapshots);
      return { path: write.target, replacements: 1 };
    },
  };
}

export function createWriteFileTool(workspacePath: string, snapshots?: WriteSnapshotStore): RegisteredTool<z.infer<typeof writeFileInput>, { path: string; bytes: number }, ReviewedFileWrite> {
  return {
    name: 'write_file',
    inputSchema: writeFileInput,
    irreversible: true,
    effect: 'workspace',
    review: async ({ path, content }) => {
      const target = resolveWorkspacePath(workspacePath, path);
      const current = await readFile(target, 'utf8').catch(() => null);
      return reviewFileWrite(target, current, content, path);
    },
    execute: async (write) => {
      await executeFileWrite(write, snapshots);
      return { path: write.target, bytes: Buffer.byteLength(write.content, 'utf8') };
    },
  };
}
