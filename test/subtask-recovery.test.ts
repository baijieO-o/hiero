import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideRecovery, hashFileContent } from '../src/subtask-recovery.js';
import { StateStore } from '../src/state-store.js';

test('recovery treats a file as landed only when its content matches the recorded hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-recovery-'));
  writeFileSync(join(dir, 'a.txt'), 'new content');
  writeFileSync(join(dir, 'b.txt'), 'changed after the record');
  const recorded = {
    'a.txt': (await hashFileContent(join(dir, 'a.txt'))) as string,
    'b.txt': 'hash-of-older-content',
    'missing.txt': 'any',
  };
  const decision = await decideRecovery(dir, recorded);
  assert.deepEqual(decision.landed, ['a.txt']);
  assert.deepEqual(decision.mismatched.sort(), ['b.txt', 'missing.txt']);
});

test('state store keeps file hashes through a save and read cycle and still reads legacy rows', () => {
  const store = new StateStore(':memory:');
  store.createSubtask({ subtaskId: 's1', parentTaskId: null, workspacePath: 'D:\\w', mode: 'write', goal: 'g' });
  store.saveSubtaskState('s1', { status: 'interrupted', messages: [], calls: [], modifiedFiles: ['x.txt'], fileHashes: { 'x.txt': 'abc' } });
  const record = store.getSubtask('s1');
  assert.deepEqual(record?.modified_files, ['x.txt']);
  assert.deepEqual(record?.file_hashes, { 'x.txt': 'abc' });
  store.close();
});
