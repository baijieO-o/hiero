import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** `detached`: recorded by an earlier Hiero run; Hiero no longer owns the process, so it cannot stop it. */
export type ProcessStatus = 'running' | 'exited' | 'stopped' | 'detached';
export type ProcessOrigin = 'agent' | 'manual';
export type InteractiveShell = 'powershell' | 'bash';

export interface ManagedProcessInfo {
  id: string;
  command: string;
  cwd: string;
  origin: ProcessOrigin;
  requestId?: string;
  conversationId?: string;
  shell?: InteractiveShell;
  status: ProcessStatus;
  exitCode: number | null;
  startedAt: string;
  /** Total error-looking lines since start, including lines already dropped from the buffer. */
  errorLines: number;
}

export interface ManagedProcessLine {
  stream: 'stdout' | 'stderr';
  text: string;
  error: boolean;
}

interface Entry {
  info: ManagedProcessInfo;
  /** Undefined for entries restored from disk: they were started by an earlier run. */
  child: ChildProcess | undefined;
  lines: ManagedProcessLine[];
  droppedLines: number;
  partial: Record<'stdout' | 'stderr', string>;
}

function loadStored(storePath: string | undefined): ManagedProcessInfo[] {
  if (!storePath) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(storePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as ManagedProcessInfo[]) : [];
  } catch {
    return [];
  }
}

/** Lines matching this are flagged as errors in the panel. Heuristic, not a parser. */
const ERROR_PATTERN = /\b(error|err!|exception|traceback|fatal|failed|failure)\b|\berror TS\d+/i;

/**
 * Tracks long-running processes started by the agent or by the user. Output is kept in a
 * bounded buffer so a chatty dev server cannot grow memory without limit.
 */
export class ProcessManager {
  private readonly entries = new Map<string, Entry>();

  /**
   * `storePath` persists process metadata (not output). Entries left over from a previous run
   * are loaded as `detached`, because this run cannot stop or observe them.
   */
  constructor(private readonly maxLines = 4000, private readonly onChange: () => void = () => undefined, private readonly storePath?: string) {
    for (const info of loadStored(storePath)) {
      const status: ProcessStatus = info.status === 'running' ? 'detached' : info.status;
      this.entries.set(info.id, { info: { ...info, status }, child: undefined, lines: [], droppedLines: 0, partial: { stdout: '', stderr: '' } });
    }
    if (this.entries.size > 0) this.persist();
  }

  start(command: string, cwd: string, origin: ProcessOrigin, owner?: { requestId: string; conversationId?: string | undefined }): ManagedProcessInfo {
    const shell = process.platform === 'win32' ? { file: 'powershell.exe', args: ['-NoProfile', '-Command', command] } : { file: '/bin/sh', args: ['-c', command] };
    return this.launch(shell, command, cwd, origin, owner);
  }

  openShell(shell: InteractiveShell, cwd: string, owner?: { requestId: string; conversationId?: string | undefined }): ManagedProcessInfo {
    const gitBash = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
    const executable = shell === 'powershell'
      ? { file: process.platform === 'win32' ? 'powershell.exe' : 'pwsh', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'] }
      : { file: process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash', args: ['--noprofile', '--norc', '-s'] };
    return this.launch(executable, shell, cwd, 'agent', owner, shell);
  }

  async write(id: string, input: string): Promise<void> {
    const entry = this.entries.get(id);
    const stdin = entry?.child?.stdin;
    if (entry?.info.status !== 'running' || !entry.info.shell || !stdin?.writable) throw new Error('The interactive shell is not running or its input is closed.');
    await new Promise<void>((resolve, reject) => {
      stdin.write(input, 'utf8', (cause) => cause ? reject(cause) : resolve());
    });
  }

  private launch(executable: { file: string; args: string[] }, command: string, cwd: string, origin: ProcessOrigin, owner?: { requestId: string; conversationId?: string | undefined }, shell?: InteractiveShell): ManagedProcessInfo {
    const child = spawn(executable.file, executable.args, { cwd, stdio: [shell ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    const id = randomUUID();
    const info: ManagedProcessInfo = { id, command, cwd, origin, status: 'running', exitCode: null, startedAt: new Date().toISOString(), errorLines: 0, ...(shell ? { shell } : {}), ...(owner ? { requestId: owner.requestId, ...(owner.conversationId ? { conversationId: owner.conversationId } : {}) } : {}) };
    const entry: Entry = { info, child, lines: [], droppedLines: 0, partial: { stdout: '', stderr: '' } };
    this.entries.set(id, entry);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => this.consume(entry, 'stdout', chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => this.consume(entry, 'stderr', chunk));
    child.stdin?.on('error', (error) => this.push(entry, 'stderr', error.message));
    child.on('error', (error) => this.push(entry, 'stderr', error.message));
    child.on('close', (code) => {
      this.flushPartial(entry);
      if (entry.info.status === 'running') entry.info.status = 'exited';
      entry.info.exitCode = child.pid === undefined ? null : code;
      this.persist();
      this.onChange();
    });
    this.persist();
    this.onChange();
    return info;
  }

  stopInteractive(ids: Iterable<string>): void {
    for (const id of ids) if (this.entries.get(id)?.info.shell) this.stop(id);
  }

  /** Stops a process. Returns false when the id is unknown or the process already ended. */
  stop(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.info.status !== 'running' || !entry.child) return false;
    entry.info.status = 'stopped';
    if (entry.child.pid !== undefined) {
      // Kill the whole tree on Windows, where the shell spawns the real server as a child.
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(entry.child.pid), '/T', '/F'], { windowsHide: true });
      else entry.child.kill('SIGTERM');
    }
    this.persist();
    this.onChange();
    return true;
  }

  private persist(): void {
    if (!this.storePath) return;
    try {
      mkdirSync(dirname(this.storePath), { recursive: true });
      const tmp = `${this.storePath}.tmp`;
      const records = [...this.entries.values()].map((entry) => entry.info);
      writeFileSync(tmp, JSON.stringify(records, null, 2), 'utf8');
      renameSync(tmp, this.storePath);
    } catch {
      // Persistence is best-effort; a failed write must not break process control.
    }
  }

  list(): ManagedProcessInfo[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.info }));
  }

  output(id: string, tail = 200): ManagedProcessLine[] {
    const entry = this.entries.get(id);
    return entry ? entry.lines.slice(-tail) : [];
  }

  async result(id: string): Promise<{ status: ProcessStatus; exitCode: number | null; spawnFailed: boolean; lines: ManagedProcessLine[]; truncated: boolean }> {
    const entry = this.entries.get(id);
    if (!entry?.child) throw new Error('Process is not available in this runtime.');
    if (entry.info.status === 'running') {
      const child = entry.child;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          child.removeListener('close', done);
          resolve();
        };
        const timer = setTimeout(done, 2_000);
        child.once('close', done);
      });
    }
    const lines: ManagedProcessLine[] = [];
    let remaining = 10_000;
    let truncated = entry.droppedLines > 0;
    for (let index = entry.lines.length - 1; index >= 0; index--) {
      const line = entry.lines[index]!;
      const text = line.text.length > 1_000 ? line.text.slice(-1_000).replace(/^[\uDC00-\uDFFF]/, '') : line.text;
      const preview = { ...line, text };
      const cost = JSON.stringify(preview).length + 1;
      if (cost > remaining) {
        truncated = true;
        break;
      }
      lines.push(preview);
      if (text !== line.text) truncated = true;
      remaining -= cost;
    }
    return { status: entry.info.status, exitCode: entry.info.exitCode, spawnFailed: entry.child.pid === undefined, lines: lines.reverse(), truncated };
  }

  /** Stops every running process. Called on runtime shutdown so no server outlives Hiero. */
  stopAll(): void {
    for (const entry of this.entries.values()) this.stop(entry.info.id);
  }

  private consume(entry: Entry, stream: 'stdout' | 'stderr', chunk: string): void {
    const text = entry.partial[stream] + chunk;
    const parts = text.split(/\r?\n/);
    entry.partial[stream] = parts.pop() ?? '';
    for (const line of parts) this.push(entry, stream, line);
  }

  private flushPartial(entry: Entry): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (entry.partial[stream]) this.push(entry, stream, entry.partial[stream]);
      entry.partial[stream] = '';
    }
  }

  private push(entry: Entry, stream: 'stdout' | 'stderr', text: string): void {
    const error = ERROR_PATTERN.test(text);
    if (error) entry.info.errorLines += 1;
    entry.lines.push({ stream, text, error });
    if (entry.lines.length > this.maxLines) {
      entry.droppedLines += entry.lines.length - this.maxLines;
      entry.lines.splice(0, entry.lines.length - this.maxLines);
    }
  }
}
