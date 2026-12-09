import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HieroRuntime } from '../src/hiero-runtime.js';

test('subtask tool lists, reads, and cancels stale records without a live controller', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hiero-subtask-tool-'));
  const previousCwd = process.cwd();
  process.chdir(workDir);
  const runtime = new HieroRuntime(0, join(workDir, 'state.db'), join(workDir, 'schedules.json'), join(workDir, 'processes.json'));
  try {
    const store = (runtime as unknown as { stateStore: { createSubtask: (input: unknown) => void } }).stateStore;
    store.createSubtask({ subtaskId: 'stale-1', parentTaskId: null, workspacePath: workDir, mode: 'write', goal: 'g' });

    const listed = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'list' }))) as { subtasks: Array<{ subtask_id: string }> };
    assert.deepEqual(listed.subtasks.map((item) => item.subtask_id), ['stale-1']);

    store.createSubtask({ subtaskId: 'other-run', parentTaskId: 'parent-b', workspacePath: workDir, mode: 'write', goal: 'other' });
    const isolated = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'list' }), 'parent-b')) as { subtasks: Array<{ subtask_id: string }> };
    assert.deepEqual(isolated.subtasks.map((item) => item.subtask_id), ['other-run']);
    const refused = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'cancel', subtask_id: 'other-run' }), 'parent-a')) as { error: string };
    assert.match(refused.error, /another run/);

    const missing = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'get', subtask_id: 'nope' }))) as { error?: string };
    assert.match(missing.error ?? '', /Unknown subtask/);

    const cancelled = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'cancel', subtask_id: 'stale-1' }))) as { status: string };
    assert.equal(cancelled.status, 'cancelled');
    const after = JSON.parse(await runtime.runSubtaskTool(JSON.stringify({ action: 'get', subtask_id: 'stale-1' }))) as { subtask: { status: string } };
    assert.equal(after.subtask.status, 'cancelled');
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
  }
});
