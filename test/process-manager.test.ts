import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProcessManager } from '../src/process-manager.js';

function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for process'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test('ProcessManager records output, flags error lines, and marks a finished process as exited', async () => {
  const manager = new ProcessManager();
  const info = manager.start('Write-Output "server ready"; Write-Error "boom failed"', process.cwd(), 'agent');
  await waitFor(() => manager.list().find((p) => p.id === info.id)?.status === 'exited');

  const output = manager.output(info.id);
  assert.ok(output.some((line) => line.text.includes('server ready') && !line.error));
  assert.ok(output.some((line) => line.text.includes('boom') && line.error));
  const finished = manager.list().find((p) => p.id === info.id);
  assert.equal(finished?.origin, 'agent');
  assert.ok((finished?.errorLines ?? 0) >= 1);
});

test('ProcessManager keeps only the newest lines within its buffer limit', async () => {
  const manager = new ProcessManager(5);
  const info = manager.start('1..20 | ForEach-Object { Write-Output "line $_" }', process.cwd(), 'manual');
  await waitFor(() => manager.list().find((p) => p.id === info.id)?.status === 'exited');

  const output = manager.output(info.id);
  assert.equal(output.length, 5);
  assert.ok(output.at(-1)?.text.includes('line 20'));
});

test('ProcessManager exposes the nonzero exit code and bounded final output', async () => {
  const manager = new ProcessManager();
  const info = manager.start('1..20 | ForEach-Object { Write-Output (([string][char]92 * 1200) + " line $_") }; [Console]::Error.Write("tail"); exit 7', process.cwd(), 'agent');
  await waitFor(() => info.status === 'exited');
  const result = await manager.result(info.id);
  assert.equal(result.status, 'exited');
  assert.equal(result.exitCode, 7);
  assert.equal(result.spawnFailed, false);
  assert.equal(result.truncated, true);
  assert.ok(JSON.stringify(result).length <= 16_000);
  assert.ok(result.lines.some(({ stream, text }) => stream === 'stdout' && text.endsWith('line 20')));
  assert.ok(result.lines.some(({ stream, text }) => stream === 'stderr' && text === 'tail'));
});

test('ProcessManager distinguishes a shell launch failure from a command exit', async () => {
  const manager = new ProcessManager();
  const info = manager.start('Write-Output unreachable', join(tmpdir(), `hiero-missing-${randomUUID()}`), 'agent');
  const result = await manager.result(info.id);
  assert.equal(result.status, 'exited');
  assert.equal(result.exitCode, null);
  assert.equal(result.spawnFailed, true);
  assert.ok(result.lines.some(({ stream }) => stream === 'stderr'));
});

test('ProcessManager restores earlier running processes as detached and cannot stop them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-proc-'));
  try {
    const storePath = join(dir, 'processes.json');
    const record = { id: 'old-1', command: 'npm run dev', cwd: dir, origin: 'agent', status: 'running', exitCode: null, startedAt: new Date().toISOString(), errorLines: 0 };
    writeFileSync(storePath, JSON.stringify([record]), 'utf8');

    const manager = new ProcessManager(100, undefined, storePath);
    const restored = manager.list().find((p) => p.id === 'old-1');
    assert.equal(restored?.status, 'detached');
    assert.equal(manager.stop('old-1'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProcessManager writes process metadata to its store as processes change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-proc-'));
  try {
    const storePath = join(dir, 'processes.json');
    const manager = new ProcessManager(100, undefined, storePath);
    const info = manager.start('Write-Output saved', dir, 'manual');
    await waitFor(() => manager.list().find((p) => p.id === info.id)?.status === 'exited');

    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { id: string; status: string }[];
    assert.equal(stored.find((p) => p.id === info.id)?.status, 'exited');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProcessManager stop returns false for unknown or already-finished processes', async () => {
  const manager = new ProcessManager();
  assert.equal(manager.stop('missing'), false);
  const info = manager.start('Write-Output done', process.cwd(), 'manual');
  await waitFor(() => manager.list().find((p) => p.id === info.id)?.status === 'exited');
  assert.equal(manager.stop(info.id), false);
});

test('PowerShell retains state across inputs and reports its exit', async () => {
  const manager = new ProcessManager();
  const shell = manager.openShell('powershell', process.cwd());
  try {
    await manager.write(shell.id, '$hieroValue = 13\n');
    await manager.write(shell.id, 'Write-Output ("hiero=" + $hieroValue)\n');
    await waitFor(() => manager.output(shell.id).some(({ text }) => text.includes('hiero=13')));
    await manager.write(shell.id, 'exit 7\n');
    await waitFor(() => shell.status === 'exited');
    assert.equal((await manager.result(shell.id)).exitCode, 7);
    await assert.rejects(manager.write(shell.id, 'not sent\n'), /not running/);
  } finally {
    manager.stopInteractive([shell.id]);
  }
});
