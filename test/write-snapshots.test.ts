import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { createWriteFileTool } from '../src/basic-tools.js';
import { ToolGateway } from '../src/tool-gateway.js';
import { WriteSnapshotStore } from '../src/write-snapshots.js';

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'hiero-snap-'));
}

test('run snapshots cannot clear or roll back another runs writes', async () => {
  const root = await workspace();
  try {
    const store = new WriteSnapshotStore();
    const a = store.forRun('A');
    const b = store.forRun('B');
    const path = join(root, 'shared.txt');
    await writeFile(path, 'A');
    a.recordWrite(path, 'original', 'A');
    await writeFile(path, 'B');
    b.recordWrite(path, 'A', 'B');
    assert.equal(await a.revertFile(path), 'skipped');
    assert.equal(await readFile(path, 'utf8'), 'B');
    a.clear();
    assert.equal(b.list().length, 1);
    assert.equal(await b.revertFile(path), 'restored');
    assert.equal(await readFile(path, 'utf8'), 'A');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rollback restores overwritten files and removes newly created ones', async () => {
  const root = await workspace();
  try {
    const snapshots = new WriteSnapshotStore();
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, snapshots));
    await writeFile(join(root, 'a.txt'), 'original', 'utf8');
    await gateway.execute('write_file', { path: 'a.txt', content: 'changed' }, 'intent-1', 'auto');
    await gateway.execute('write_file', { path: 'new.txt', content: 'fresh' }, 'intent-1', 'auto');

    const result = await snapshots.rollback();

    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'original');
    await assert.rejects(stat(join(root, 'new.txt')));
    assert.equal(result.restored.length, 2);
    assert.deepEqual(result.skipped, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent writes to one file never interleave: the later one is refused cleanly, not half-applied', async () => {
  const root = await workspace();
  try {
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, new WriteSnapshotStore()));
    await writeFile(join(root, 'same.txt'), 'original', 'utf8');
    const [first, second] = await Promise.allSettled([
      gateway.execute('write_file', { path: 'same.txt', content: 'first' }, 'i-1', 'auto'),
      gateway.execute('write_file', { path: 'same.txt', content: 'second' }, 'i-2', 'auto'),
    ]);
    const outcomes = [first, second];
    const winners = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const losers = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    assert.equal(winners.length, 1, 'exactly one write applies');
    assert.equal(losers.length, 1);
    assert.match(String(losers[0]!.reason), /changed after review/);
    const winnerContent = first.status === 'fulfilled' ? 'first' : 'second';
    assert.equal(await readFile(join(root, 'same.txt'), 'utf8'), winnerContent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('revertFile restores one file and leaves the rest of the task untouched', async () => {
  const root = await workspace();
  try {
    const snapshots = new WriteSnapshotStore();
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, snapshots));
    await writeFile(join(root, 'a.txt'), 'original', 'utf8');
    await gateway.execute('write_file', { path: 'a.txt', content: 'changed' }, 'intent-1', 'auto');
    await gateway.execute('write_file', { path: 'b.txt', content: 'fresh' }, 'intent-1', 'auto');

    assert.equal(await snapshots.revertFile(join(root, 'a.txt')), 'restored');

    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'original');
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'fresh');
    assert.equal(await snapshots.revertFile(join(root, 'missing.txt')), 'unknown');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('revertFile keeps a file a human edited after the agent wrote it', async () => {
  const root = await workspace();
  try {
    const snapshots = new WriteSnapshotStore();
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, snapshots));
    await gateway.execute('write_file', { path: 'a.txt', content: 'agent' }, 'intent-1', 'auto');
    await writeFile(join(root, 'a.txt'), 'human', 'utf8');

    assert.equal(await snapshots.revertFile(join(root, 'a.txt')), 'skipped');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'human');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rollback skips files a human edited after the agent wrote them', async () => {
  const root = await workspace();
  try {
    const snapshots = new WriteSnapshotStore();
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, snapshots));
    await writeFile(join(root, 'a.txt'), 'original', 'utf8');
    await gateway.execute('write_file', { path: 'a.txt', content: 'agent' }, 'intent-1', 'auto');
    await writeFile(join(root, 'a.txt'), 'human edit', 'utf8');

    const result = await snapshots.rollback();

    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'human edit');
    assert.equal(result.skipped.length, 1);
    assert.equal(result.restored.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a file-backed store rolls back after a restart and still skips human edits', async () => {
  const root = await workspace();
  const storeFile = join(root, 'state', 'write-snapshots.json');
  try {
    const first = new WriteSnapshotStore(storeFile);
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root, first));
    await writeFile(join(root, 'a.txt'), 'original', 'utf8');
    await writeFile(join(root, 'b.txt'), 'original', 'utf8');
    await gateway.execute('write_file', { path: 'a.txt', content: 'agent a' }, 'intent-1', 'auto');
    await gateway.execute('write_file', { path: 'b.txt', content: 'agent b' }, 'intent-1', 'auto');
    await gateway.execute('write_file', { path: 'new.txt', content: 'fresh' }, 'intent-1', 'auto');
    await writeFile(join(root, 'b.txt'), 'human b', 'utf8');

    // A new instance simulates the process restarting before the rollback.
    const restarted = new WriteSnapshotStore(storeFile);
    const result = await restarted.rollback();

    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'original');
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'human b');
    await assert.rejects(stat(join(root, 'new.txt')));
    assert.deepEqual(result.skipped, [join(root, 'b.txt')]);
    assert.equal(result.restored.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('standard mode asks before workspace writes by default', async () => {
  const root = await workspace();
  try {
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root));
    let asked = false;
    gateway.setApprover(async () => { asked = true; return { approved: false }; });

    await assert.rejects(gateway.execute('write_file', { path: 'ok.txt', content: 'x' }, 'intent-1', 'standard'), /GOV-001/);

    assert.equal(asked, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('write_file creates missing parent directories inside the workspace', async () => {
  const root = await workspace();
  try {
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root));

    await gateway.execute('write_file', { path: 'deep/nested/x.txt', content: 'ok' }, 'intent-1', 'auto');

    assert.equal(await readFile(join(root, 'deep', 'nested', 'x.txt'), 'utf8'), 'ok');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the write category rule can allow standard-mode workspace writes without approval', async () => {
  const root = await workspace();
  try {
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root));
    gateway.setCategoryRules({ read: 'auto', write: 'auto', execute: 'ask', network: 'ask' });
    let asked = false;
    gateway.setApprover(async () => { asked = true; return { approved: false }; });

    await gateway.execute('write_file', { path: 'ok.txt', content: 'x' }, 'intent-1', 'standard');

    assert.equal(asked, false);
    assert.equal(await readFile(join(root, 'ok.txt'), 'utf8'), 'x');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('strict mode still requires approval for workspace writes', async () => {
  const root = await workspace();
  try {
    const gateway = new ToolGateway();
    gateway.register(createWriteFileTool(root));
    gateway.setApprover(async () => ({ approved: false }));

    await assert.rejects(gateway.execute('write_file', { path: 'no.txt', content: 'x' }, 'intent-1', 'strict'), /GOV-001/);
    await assert.rejects(stat(join(root, 'no.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('external-effect tools require approval even in standard mode', async () => {
  const gateway = new ToolGateway();
  gateway.register({
    name: 'delete_remote',
    inputSchema: z.unknown(),
    irreversible: true,
    effect: 'external',
    execute: () => 'deleted',
  });
  let asked = 0;
  gateway.setApprover(async () => { asked += 1; return { approved: true }; });

  await gateway.execute('delete_remote', {}, 'intent-1', 'standard');

  assert.equal(asked, 1);
});

test('network tools require approval unless the mode is auto', async () => {
  const gateway = new ToolGateway();
  gateway.register({
    name: 'fetch_url',
    inputSchema: z.unknown(),
    networkAccess: true,
    execute: () => 'ok',
  });
  let asked = 0;
  gateway.setApprover(async () => { asked += 1; return { approved: false }; });

  await assert.rejects(gateway.execute('fetch_url', {}, 'intent-1', 'standard'), /GOV-001/);
  await gateway.execute('fetch_url', {}, 'intent-1', 'auto');
  assert.equal(asked, 1);
});
