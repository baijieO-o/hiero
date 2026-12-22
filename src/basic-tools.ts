import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { z } from 'zod';
import { applyHunks, computeHunks, type Hunk } from './hunk-diff.js';
import type { RegisteredTool, ReviewPlan } from './tool-gateway.js';
import type { PermissionMode } from './contracts.js';
import type { WriteSnapshotStore } from './write-snapshots.js';

export const writeFileInput = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const readFileInput = z.object({
  path: z.string().min(1),
  /** 1-based first line to return. Use with limit to page through large files. */
  offset: z.number().int().min(1).optional(),
  /** 1-based Unicode code point within the starting line. */
  column: z.number().int().min(1).optional(),
  /** Maximum number of lines to return. */
  limit: z.number().int().min(1).max(2_000).optional(),
});
export const listDirInput = z.object({
  path: z.string().default('.'),
  offset: z.number().int().min(1).optional(),
});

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

function resolveFileToolPath(workspacePath: string, path: string, mode?: PermissionMode): string {
  return mode === 'auto' ? resolve(workspacePath, path) : resolveWorkspacePath(workspacePath, path);
}

function resultPath(workspacePath: string, target: string): string {
  return isInside(resolve(workspacePath), target) ? relative(workspacePath, target).split('\\').join('/') : target;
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

/** Content budget below the executor's tool-result cap. */
const PAGE_CHARS = 12_000;

export function createReadFileTool(workspacePath: string): RegisteredTool<z.infer<typeof readFileInput>, { path: string; content: string; nextOffset?: number; nextColumn?: number }> {
  const listDirTool = createListDirTool(workspacePath);
  return {
    name: 'read_file',
    inputSchema: readFileInput,
    effect: 'read',
    execute: async ({ path, offset, column, limit }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      const info = await stat(target);
      if (info.isDirectory()) {
        const listing = await listDirTool.execute({ path }, mode);
        return { path: target, content: JSON.stringify(listing.entries), ...(listing.nextOffset === undefined ? {} : { nextOffset: listing.nextOffset }) };
      }
      if (!info.isFile()) throw new Error('read_file requires a regular file or directory.');

      const firstLine = offset ?? 1;
      const firstColumn = column ?? 1;
      const lineLimit = limit ?? (offset === undefined && column === undefined ? Infinity : 500);
      let line = 1;
      let position = 1;
      let content = '';
      let remaining = Math.min(PAGE_CHARS, 14_000 - JSON.stringify(target).length);
      if (remaining < 12) throw new Error('File path exceeds the read_file output budget.');
      let pendingCR = false;
      const stream = createReadStream(target, { encoding: 'utf8' });
      // UTF-8 decoding is handled by the stream; hold a trailing CR to keep CRLF atomic.
      for await (const chunk of stream) {
        let text: string = pendingCR ? `\r${chunk}` : String(chunk);
        pendingCR = text.endsWith('\r');
        if (pendingCR) text = text.slice(0, -1);
        for (let index = 0; index < text.length;) {
          const code = text.codePointAt(index)!;
          const size = code > 0xffff || (code === 13 && text.charCodeAt(index + 1) === 10) ? 2 : 1;
          const unit = text.slice(index, index + size);
          index += size;
          const newline = unit.endsWith('\n');
          if (line >= firstLine) {
            if (line === firstLine && newline && position < firstColumn) throw new Error('The starting column is past the end of the line.');
            if (line > firstLine || position >= firstColumn) {
              const cost = JSON.stringify(unit).length - 2;
              if (line - firstLine >= lineLimit || cost > remaining) {
                return { path: target, content, nextOffset: line, ...(position > 1 ? { nextColumn: position } : {}) };
              }
              content += unit;
              remaining -= cost;
            }
          }
          if (newline) {
            line++;
            position = 1;
          } else position++;
        }
      }
      if (line === firstLine && firstColumn > position + Number(pendingCR)) throw new Error('The starting column is past the end of the line.');
      if (pendingCR && (line > firstLine || (line === firstLine && position >= firstColumn))) {
        if (line - firstLine >= lineLimit || remaining < 2) {
          return { path: target, content, nextOffset: line, ...(position > 1 ? { nextColumn: position } : {}) };
        }
        content += '\r';
      }
      return { path: target, content };
    },
  };
}

export function createListDirTool(workspacePath: string): RegisteredTool<z.infer<typeof listDirInput>, { path: string; entries: { name: string; type: 'file' | 'directory' }[]; totalEntries: number; nextOffset?: number }> {
  return {
    name: 'list_dir',
    inputSchema: listDirInput,
    effect: 'read',
    execute: async ({ path, offset = 1 }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      const dirents = await readdir(target, { withFileTypes: true });
      dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
        || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const entries: { name: string; type: 'file' | 'directory' }[] = [];
      let remaining = PAGE_CHARS;
      for (let index = offset - 1; index < dirents.length && entries.length < 500; index++) {
        const dirent = dirents[index]!;
        const entry = { name: dirent.name, type: dirent.isDirectory() ? 'directory' as const : 'file' as const };
        // Budget for the directory fallback in read_file, which returns the listing as escaped JSON text.
        const cost = JSON.stringify(JSON.stringify(entry)).length - 1;
        if (entries.length > 0 && cost > remaining) break;
        entries.push(entry);
        remaining -= cost;
      }
      const nextOffset = offset + entries.length;
      return { path: target, entries, totalEntries: dirents.length, ...(nextOffset <= dirents.length ? { nextOffset } : {}) };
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

export const findFilesInput = z.object({
  name: z.string().min(1).max(255).refine((name) => !/[\\/:*?"<>|\u0000]/.test(name) && name !== '.' && name !== '..', {
    message: 'Use an exact file name, not a path or glob pattern.',
  }),
  path: z.string().default('.'),
  limit: z.number().int().min(1).max(200).default(50),
});

export const globInput = findFilesInput.omit({ name: true }).extend({
  pattern: z.string().min(1).max(255).refine((pattern) => !/[:\\\u0000]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(pattern)),
});

type FileMatches = { files: string[]; truncated: boolean };

async function findMatchingFiles(workspacePath: string, root: string, limit: number, match: (name: string, path: string) => boolean): Promise<FileMatches> {
  const files: string[] = [];
  let remaining = PAGE_CHARS;
  const walk = async (dir: string): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !SEARCH_SKIP_DIRS.has(entry.name)) {
        if (await walk(full)) return true;
      } else if (entry.isFile() && match(entry.name, relative(root, full).replaceAll('\\', '/'))) {
        const file = resultPath(workspacePath, full);
        const cost = JSON.stringify(file).length + 1;
        if (files.length >= limit || cost > remaining) return true;
        files.push(file);
        remaining -= cost;
      }
    }
    return false;
  };
  const truncated = await walk(root);
  return { files, truncated };
}

export function createFindFilesTool(workspacePath: string): RegisteredTool<z.infer<typeof findFilesInput>, FileMatches> {
  return {
    name: 'find_files',
    inputSchema: findFilesInput,
    effect: 'read',
    execute: ({ name, path, limit }, mode) => findMatchingFiles(workspacePath, resolveFileToolPath(workspacePath, path, mode), limit, (filename) => filename === name),
  };
}

export function createGlobTool(workspacePath: string): RegisteredTool<z.infer<typeof globInput>, FileMatches> {
  return {
    name: 'glob', inputSchema: globInput, effect: 'read',
    execute: ({ pattern, path, limit }, mode) => findMatchingFiles(workspacePath, resolveFileToolPath(workspacePath, path, mode), limit, (_name, file) => matchesGlob(file, pattern)),
  };
}

export const grepInput = searchFilesInput.extend({ case_sensitive: z.boolean().default(true) });
const rgMatch = z.object({ type: z.literal('match'), data: z.object({ path: z.object({ text: z.string() }), line_number: z.number(), lines: z.object({ text: z.string() }) }) });

export function createGrepTool(workspacePath: string): RegisteredTool<z.infer<typeof grepInput>, { matches: SearchFilesResult['matches']; truncated: boolean }> {
  return {
    name: 'grep', inputSchema: grepInput, effect: 'read',
    execute: async ({ query, path, limit, case_sensitive }, mode) => {
      const cwd = resolveFileToolPath(workspacePath, path, mode);
      const directory = await stat(cwd, { throwIfNoEntry: false });
      if (!directory?.isDirectory()) throw new Error('grep path must be an existing directory. Use list_dir to find it or read_file for a single file.');
      let stdout: string;
      try {
        ({ stdout } = await promisify(execFile)('rg', ['--no-config', '--json', '--crlf', '--max-filesize', '1000000', '--max-count', String(limit + 1),
          ...(case_sensitive ? ['--case-sensitive'] : ['--ignore-case']), ...[...SEARCH_SKIP_DIRS].flatMap((dir) => ['-g', `!${dir}/`]), '--', query, '.'],
        { cwd, timeout: 10_000, maxBuffer: 4_000_000, windowsHide: true }));
      } catch (cause) {
        if (cause instanceof Error && 'code' in cause) {
          if (cause.code === 1) return { matches: [], truncated: false };
          if (cause.code === 'ENOENT') throw new Error('Cannot start ripgrep (rg). Install it on PATH for regex search or use search_files for a literal query. Do not retry the same grep call.', { cause });
          if (cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || ('killed' in cause && cause.killed)) throw new Error('grep exceeded its output or time budget. Narrow the directory or pattern.', { cause });
        }
        throw cause;
      }
      const matches: SearchFilesResult['matches'] = [];
      let remaining = PAGE_CHARS;
      for (const line of stdout.trimEnd().split('\n')) {
        const event = JSON.parse(line) as { type?: string };
        if (event.type !== 'match') continue;
        const { data } = rgMatch.parse(event);
        const match = { file: resultPath(workspacePath, resolve(cwd, data.path.text)), line: data.line_number, text: data.lines.text.trim().slice(0, 300) };
        remaining -= JSON.stringify(match).length + 1;
        if (matches.length >= limit || remaining < 0) return { matches, truncated: true };
        matches.push(match);
      }
      return { matches, truncated: false };
    },
  };
}

interface SearchFilesResult {
  query: string;
  matches: { file: string; line: number; text: string }[];
  truncated: boolean;
  skipped: { excludedDirectories: number; largeFiles: number; binaryFiles: number; nonRegularEntries: number };
  failures: { count: number; first?: { path: string; code: string } };
}

export function createSearchFilesTool(workspacePath: string): RegisteredTool<z.infer<typeof searchFilesInput>, SearchFilesResult> {
  return {
    name: 'search_files',
    inputSchema: searchFilesInput,
    effect: 'read',
    execute: async ({ query, path, limit }, mode) => {
      const root = resolveFileToolPath(workspacePath, path, mode);
      const needle = query.toLowerCase();
      const result: SearchFilesResult = {
        query, matches: [], truncated: false,
        skipped: { excludedDirectories: 0, largeFiles: 0, binaryFiles: 0, nonRegularEntries: 0 },
        failures: { count: 0 },
      };
      let remaining = PAGE_CHARS;
      const recordFailure = (path: string, error: unknown): void => {
        if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
        result.failures.count++;
        if (!result.failures.first) {
          const file = resultPath(workspacePath, path);
          result.failures.first = { path: file.length > 250 ? `${file.slice(0, 250)}...` : file, code: error.code };
        }
      };
      const walk = async (dir: string): Promise<void> => {
        const dirents = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
          if (dir === root) throw error;
          recordFailure(dir, error);
          return null;
        });
        if (!dirents) return;
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirents) {
          if (result.truncated) return;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (SEARCH_SKIP_DIRS.has(entry.name)) result.skipped.excludedDirectories++;
            else await walk(full);
            continue;
          }
          if (!entry.isFile()) {
            result.skipped.nonRegularEntries++;
            continue;
          }
          let text: string;
          try {
            const info = await stat(full);
            if (info.size > SEARCH_MAX_FILE_BYTES) {
              result.skipped.largeFiles++;
              continue;
            }
            text = await readFile(full, 'utf8');
          } catch (error) {
            recordFailure(full, error);
            continue;
          }
          if (text.includes('\u0000')) {
            result.skipped.binaryFiles++;
            continue;
          }
          const lines = text.split('\n');
          const file = resultPath(workspacePath, full);
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index] ?? '';
            if (!line.toLowerCase().includes(needle)) continue;
            const match = { file, line: index + 1, text: line.trim().slice(0, 300) };
            const cost = JSON.stringify(match).length + 1;
            if (result.matches.length >= limit || cost > remaining) {
              result.truncated = true;
              return;
            }
            result.matches.push(match);
            remaining -= cost;
          }
        }
      };
      await walk(root);
      return result;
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

async function readForWrite(target: string): Promise<string | null> {
  try {
    if (!(await stat(target)).isFile()) throw new Error('File edits require a regular file.');
    return await readFile(target, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return null;
    throw cause;
  }
}

/**
 * Writes only if the file still matches the reviewed text. Snapshots the previous content first so it can be reverted.
 * The check and the write run under a per-file queue, so a second write to the same file waits for the first.
 */
async function executeFileWrite(write: ReviewedFileWrite, snapshots?: WriteSnapshotStore): Promise<void> {
  return serializeFileWrite(write.target, async () => {
    const current = await readForWrite(write.target);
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
    review: async ({ path, old_string, new_string }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      const current = await readForWrite(target);
      if (current === null) throw new Error(`File not found: ${path}`);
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
    review: async ({ path, content }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      const current = await readForWrite(target);
      return reviewFileWrite(target, current, content, path);
    },
    execute: async (write) => {
      await executeFileWrite(write, snapshots);
      return { path: write.target, bytes: Buffer.byteLength(write.content, 'utf8') };
    },
  };
}

export function createNewFileTool(workspacePath: string, snapshots?: WriteSnapshotStore): RegisteredTool<z.infer<typeof writeFileInput>, { path: string; bytes: number }> {
  return {
    name: 'create_file', inputSchema: writeFileInput, irreversible: true, effect: 'workspace',
    execute: async ({ path, content }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      return serializeFileWrite(target, async () => {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
        snapshots?.recordWrite(target, null, content);
        return { path: target, bytes: Buffer.byteLength(content, 'utf8') };
      });
    },
  };
}

export const patchFileInput = z.object({ path: z.string().min(1), patch: z.string().min(1).max(100_000) });

function applyUnifiedHunks(current: string, patch: string): string {
  const original = current.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lines = patch.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const newline = current.includes('\r\n') && !current.replaceAll('\r\n', '').includes('\n') ? '\r\n' : '\n';
  const output: string[] = [];
  let cursor = 0;
  let index = 0;
  while (index < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*|)$/.exec(lines[index++]!);
    if (!header) throw new Error('Expected a numbered unified-diff hunk header such as @@ -3,2 +3,3 @@ (without file headers).');
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - Number(oldCount > 0);
    const newStart = Number(header[3]) - Number(newCount > 0);
    if (start < cursor || start > original.length || newStart !== output.length + start - cursor) throw new Error('Invalid or out-of-order patch line numbers.');
    while (cursor < start) output.push(original[cursor++]!);
    let consumed = 0;
    let added = 0;
    while (index < lines.length && !lines[index]!.startsWith('@@')) {
      const line = lines[index++]!;
      const marker = line[0];
      if (marker !== ' ' && marker !== '-' && marker !== '+') throw new Error('Invalid unified-diff line.');
      const noNewline = lines[index] === '\\ No newline at end of file';
      if (noNewline) index++;
      const text = line.slice(1);
      if (marker !== '+') {
        const existing = original[cursor++];
        if (existing === undefined || existing.replace(/\r?\n$/, '') !== text || existing.endsWith('\n') === noNewline) {
          throw new Error(`Patch context does not match at line ${cursor}. Re-read the file and regenerate the patch.`);
        }
        consumed++;
        if (marker === ' ') output.push(existing);
      } else output.push(text + (noNewline ? '' : newline));
      if (marker !== '-') added++;
    }
    if (consumed !== oldCount || added !== newCount) throw new Error('Patch line counts do not match its hunk header.');
  }
  while (cursor < original.length) output.push(original[cursor++]!);
  if (output.some((line, index) => index < output.length - 1 && !line.endsWith('\n'))) throw new Error('A no-newline marker is only valid at the end of the file.');
  return output.join('');
}

export function createPatchFileTool(workspacePath: string, snapshots?: WriteSnapshotStore): RegisteredTool<z.infer<typeof patchFileInput>, { path: string }, ReviewedFileWrite> {
  return {
    name: 'apply_patch', inputSchema: patchFileInput, irreversible: true, effect: 'workspace',
    review: async ({ path, patch }, mode) => {
      const target = resolveFileToolPath(workspacePath, path, mode);
      const current = await readForWrite(target);
      if (current === null) throw new Error(`File not found: ${path}`);
      return reviewFileWrite(target, current, applyUnifiedHunks(current, patch), path);
    },
    execute: async (write) => {
      await executeFileWrite(write, snapshots);
      return { path: write.target };
    },
  };
}
