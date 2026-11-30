import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitChange {
  path: string;
  /** Two-letter porcelain status, e.g. " M", "??", "A ". */
  status: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string | undefined;
  upstream?: string | undefined;
  ahead: number;
  behind: number;
  changes: GitChange[];
}

export interface GitPushResult {
  ok: boolean;
  message: string;
}

const MAX_BUFFER = 10 * 1024 * 1024;

/** Runs git with an argument array (never a shell string), so paths and messages are passed verbatim. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, windowsHide: true, maxBuffer: MAX_BUFFER });
  return stdout.trim();
}

/** Returns the repository status used by the source-control panel. Non-repos report `isRepo: false`. */
export async function getGitStatus(cwd: string): Promise<GitStatus> {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree']).then((out) => out === 'true', () => false);
  if (!inside) return { isRepo: false, ahead: 0, behind: 0, changes: [] };
  const raw = await git(cwd, ['status', '--porcelain=v1', '--branch', '-z']).catch(() => '');
  const entries = raw.split('\0').filter(Boolean);
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const changes: GitChange[] = [];
  for (const entry of entries) {
    if (entry.startsWith('## ')) {
      const header = entry.slice(3);
      const match = /^(.+?)(?:\.\.\.(\S+))?(?: \[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\])?$/.exec(header);
      branch = match?.[1]?.replace(/^No commits yet on /, '');
      upstream = match?.[2];
      ahead = Number(match?.[3] ?? 0);
      behind = Number(match?.[4] ?? 0);
      continue;
    }
    changes.push({ status: entry.slice(0, 2), path: entry.slice(3) });
  }
  return { isRepo: true, branch, upstream, ahead, behind, changes };
}

/** Returns the unified diff of the working tree (or of one file). Untracked files are shown as additions. */
export async function getGitDiff(cwd: string, path?: string): Promise<string> {
  if (path && await isUntracked(cwd, path)) return diffAgainstNothing(cwd, path);
  const args = ['diff', '--no-color', 'HEAD'];
  if (path) args.push('--', path);
  return git(cwd, args).catch(() => '');
}

async function isUntracked(cwd: string, path: string): Promise<boolean> {
  const tracked = await git(cwd, ['ls-files', '--', path]).catch(() => '');
  return tracked === '';
}

/** `git diff --no-index` exits 1 when files differ, so its stdout is read from the error instead. */
async function diffAgainstNothing(cwd: string, path: string): Promise<string> {
  try {
    const { stdout } = await run('git', ['diff', '--no-color', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', path], { cwd, windowsHide: true, maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    return typeof stdout === 'string' ? stdout : '';
  }
}

/** Upper bound on diff text sent to the model, so a large change cannot blow the budget. */
export const COMMIT_DIFF_LIMIT = 12_000;

export const COMMIT_MESSAGE_INSTRUCTION = [
  '根据下面的 git diff，写一条简洁的提交说明。',
  '要求：第一行不超过 72 个字符，概括改动目的；使用与代码注释或已有文档相同的语言（中文为主则用中文）；',
  '不要引号、Markdown 或代码块；只输出提交说明本身，不要解释。',
].join('');

/** Keeps the first non-empty line, drops reasoning blocks and code fences, and caps the length. Returns '' if nothing is left. */
export function normalizeCommitMessage(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const firstLine = withoutThink.split(/\r?\n/).map((line) => line.replace(/^`+|`+$/g, '').trim()).find((line) => line.length > 0) ?? '';
  return Array.from(firstLine).slice(0, 72).join('').trim();
}

/** Full working-tree diff for drafting a commit message: tracked changes plus untracked file contents. */
export async function getFullDiff(cwd: string, maxChars: number): Promise<string> {
  const status = await getGitStatus(cwd);
  const parts: string[] = [];
  let size = 0;
  for (const change of status.changes) {
    const chunk = await getGitDiff(cwd, change.path);
    if (!chunk) continue;
    parts.push(chunk);
    size += chunk.length;
    if (size >= maxChars) break;
  }
  return parts.join('\n').slice(0, maxChars);
}

/** Stages all changes and commits them. Refuses an empty message so a commit always has a description. */
export async function commitAll(cwd: string, message: string): Promise<string> {
  const trimmed = message.trim();
  if (!trimmed) throw new Error('提交说明不能为空。');
  await git(cwd, ['add', '-A']);
  await git(cwd, ['commit', '-m', trimmed]);
  return git(cwd, ['rev-parse', '--short', 'HEAD']);
}

/**
 * Pushes the current branch. Uses `-u` when there is no upstream yet. Authentication is delegated to the
 * system credential helper (Git Credential Manager here); no token is read or stored by Hiero.
 */
export async function pushCurrentBranch(cwd: string): Promise<GitPushResult> {
  const branch = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const hasUpstream = await git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).then(() => true, () => false);
  const args = hasUpstream ? ['push'] : ['push', '-u', 'origin', branch];
  try {
    const output = await git(cwd, args);
    return { ok: true, message: output || '推送完成。' };
  } catch (cause) {
    const detail = cause instanceof Error ? (cause as { stderr?: string }).stderr || cause.message : String(cause);
    return { ok: false, message: detail.trim() };
  }
}
