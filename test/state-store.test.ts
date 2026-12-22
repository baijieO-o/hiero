import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskContract } from '../src/contracts.js';
import { StateStore } from '../src/state-store.js';

function taskContract(task_id: string): TaskContract {
  return { task_id, workspace_path: 'D:/ws', model_config: { preferred_model: 'mock', fallback_chain: ['backup'] }, permission_mode: 'strict', context_mode: 'ephemeral', acceptance_criteria: ['cmd: test'], budget_envelope: { max_tokens: 4000, max_time_ms: 120_000 } };
}

function withFileStore(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-state-'));
  try {
    run(join(dir, 'hiero.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('task transitions are recorded and finished tasks keep their status', () => {
  withFileStore((path) => {
    const store = new StateStore(path);
    store.startTask(taskContract('t1'), 'build a thing');
    store.recordTransition('t1', 'Plan', 'Exec');
    store.recordTransition('t1', 'Exec', 'Verify');
    store.finishTask('t1', 'completed');

    const [task] = store.listTasks();
    assert.equal(task?.status, 'completed');
    assert.equal(task?.last_state, 'Verify');
    assert.deepEqual(store.listTransitions('t1').map((row) => row.to_state), ['Exec', 'Verify']);
    store.close();
  });
});

test('tasks still running after a restart are marked interrupted', () => {
  withFileStore((path) => {
    const first = new StateStore(path);
    first.startTask(taskContract('t-crash'), 'long job');
    first.recordTransition('t-crash', 'Plan', 'Exec');
    first.close();

    const restarted = new StateStore(path);
    assert.deepEqual(restarted.markRunningAsInterrupted(), ['t-crash']);
    const [task] = restarted.listTasks();
    assert.equal(task?.status, 'interrupted');
    assert.equal(task?.last_state, 'Exec');
    assert.deepEqual(restarted.markRunningAsInterrupted(), []);
    restarted.close();
  });
});

test('checkpoints store the latest message history per task', () => {
  withFileStore((path) => {
    const store = new StateStore(path);
    store.startTask(taskContract('t-cp'), 'resume me');
    assert.equal(store.latestCheckpoint('t-cp'), undefined);
    store.saveCheckpoint('t-cp', [{ role: 'user', content: 'first' }], []);
    store.saveCheckpoint('t-cp', [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }], [{ kind: 'x' }]);
    const latest = store.latestCheckpoint('t-cp');
    assert.deepEqual(latest?.messages, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }]);
    assert.deepEqual(latest?.evidence, [{ kind: 'x' }]);
    store.close();
  });
});

test('sub-task progress survives a restart and is marked interrupted', () => {
  withFileStore((path) => {
    const first = new StateStore(path);
    first.createSubtask({ subtaskId: 's-1', parentTaskId: 't-parent', workspacePath: 'D:/ws', mode: 'write', goal: 'edit a.ts' });
    first.saveSubtaskState('s-1', {
      status: 'running',
      messages: [{ role: 'user', content: 'edit a.ts' }],
      calls: [{ tool: 'write_file', ok: true, detail: 'a.ts' }],
      modifiedFiles: ['a.ts'],
    });
    first.createSubtask({ subtaskId: 's-2', parentTaskId: 'other', workspacePath: 'D:/ws', mode: 'read', goal: 'look' });
    first.close();

    const restarted = new StateStore(path);
    assert.deepEqual(restarted.markRunningSubtasksInterrupted(), ['s-1', 's-2']);
    const record = restarted.getSubtask('s-1');
    assert.equal(record?.status, 'interrupted');
    assert.equal(record?.goal, 'edit a.ts');
    assert.deepEqual(record?.modified_files, ['a.ts']);
    assert.deepEqual(record?.calls, [{ tool: 'write_file', ok: true, detail: 'a.ts' }]);
    assert.deepEqual(restarted.listSubtasks('t-parent').map((row) => row.subtask_id), ['s-1']);
    assert.equal(restarted.getSubtask('missing'), undefined);
    restarted.close();
  });
});

test('a task keeps its original contract and checkpoint when reopened and rejects a new run with the same ID', () => {
  withFileStore((path) => {
    const first = new StateStore(path);
    const original = taskContract('t-resume');
    first.startTask(original, 'original goal');
    first.saveCheckpoint('t-resume', [{ role: 'user', content: 'original goal' }], []);
    first.close();

    const restarted = new StateStore(path);
    restarted.markRunningAsInterrupted();
    assert.equal(restarted.getTask('t-resume')?.status, 'interrupted');
    assert.equal(restarted.getTask('t-resume')?.goal, 'original goal');
    assert.throws(() => restarted.startTask({ ...original, permission_mode: 'auto', acceptance_criteria: [] }, 'replacement'), /UNIQUE constraint failed/);
    assert.equal(restarted.getTask('t-resume')?.status, 'interrupted');
    assert.deepEqual(restarted.getTaskContract('t-resume'), original);
    assert.deepEqual(restarted.latestCheckpoint('t-resume')?.messages, [{ role: 'user', content: 'original goal' }]);
    restarted.resumeTask('t-resume');
    assert.equal(restarted.getTask('t-resume')?.status, 'running');
    assert.equal(restarted.getTask('t-resume')?.goal, 'original goal');
    restarted.close();
  });
});
