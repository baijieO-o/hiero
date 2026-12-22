import { strict as assert } from 'node:assert';
import { on } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { EvidenceRecord, TaskContract } from '../src/contracts.js';
import { HieroRuntime } from '../src/hiero-runtime.js';
import type { CompletionGateway, ModelMessage, ModelResponse } from '../src/model-gateway.js';
import type { RuntimeEvent } from '../src/runtime-server.js';
import { StateStore } from '../src/state-store.js';

test('restart exposes interruption and explicit resume stays in the original workspace without replaying uncertain writes', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-runtime-resume-'));
  const workspace = join(root, 'original');
  const other = join(root, 'other');
  const database = join(root, 'state.db');
  const cwd = process.cwd();
  const runId = 'interrupted-run';
  const goal = 'original task goal';
  const original: TaskContract = {
    task_id: runId, workspace_path: workspace,
    model_config: { preferred_model: 'original-model', fallback_chain: ['backup'] },
    permission_mode: 'strict', context_mode: 'persistent_md', acceptance_criteria: ['Keep the original note unchanged.'],
    budget_envelope: { max_tokens: 16_000, max_time_ms: 30_000 },
  };
  const call = (id: string, args: object) => ({ id, type: 'function' as const, function: { name: 'edit_file', arguments: JSON.stringify(args) } });
  const first = call('completed', { path: 'note.txt', old_string: 'before', new_string: 'checkpointed' });
  const second = call('uncertain', { path: 'note.txt', old_string: 'x', new_string: 'xx' });
  const evidence: EvidenceRecord = { evidence_id: 'evidence', intent_id: first.id, tool_name: 'edit_file', result: { replacements: 1 }, success: true, created_at: new Date().toISOString() };
  const history: ModelMessage[] = [
    { role: 'user', content: goal },
    { role: 'assistant', content: '', tool_calls: [first, second] },
    { role: 'tool', tool_call_id: first.id, name: 'edit_file', content: JSON.stringify(evidence) },
  ];
  let runtime: HieroRuntime | undefined;
  let client: WebSocket | undefined;
  try {
    await mkdir(workspace);
    await mkdir(other);
    await writeFile(join(workspace, 'note.txt'), 'checkpointed xx');
    await writeFile(join(other, 'note.txt'), 'other x');
    const legacy = new DatabaseSync(database);
    try {
      legacy.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL, goal TEXT NOT NULL,
        status TEXT NOT NULL, last_state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`);
      legacy.prepare("INSERT INTO tasks VALUES ('legacy', ?, 'old goal', 'running', 'Exec', 'old', 'old')").run(workspace);
    } finally { legacy.close(); }
    const previous = new StateStore(database);
    try {
      previous.saveCheckpoint('legacy', history, [evidence]);
      previous.startTask(original, goal);
      previous.recordTransition(runId, 'Plan', 'Exec');
      previous.saveCheckpoint(runId, history, [evidence]);
      previous.startTask({ ...original, task_id: 'no-checkpoint' }, 'interrupted before first checkpoint');
      previous.startTask({ ...original, task_id: 'missing-workspace', workspace_path: join(root, 'missing') }, 'missing work folder');
      previous.saveCheckpoint('missing-workspace', history, [evidence]);
    } finally { previous.close(); }

    process.chdir(root);
    runtime = new HieroRuntime(0, database, join(root, 'schedules.json'), join(root, 'processes.json'));
    const requests: ModelMessage[][] = [];
    const response: ModelResponse = { model: 'mock', token_id: 'test', content: '' };
    const gateway: CompletionGateway = { complete: async (task, request) => {
      assert.deepEqual(task, original);
      assert.equal(request.prompt, goal);
      assert.ok(request.messages);
      requests.push([...request.messages]);
      return requests.length === 1 ? { ...response, tool_calls: [first, call('new-id', { new_string: 'xx', old_string: 'x', path: 'note.txt' })] } : { ...response, content: 'done' };
    } };
    (runtime as unknown as { gateway: CompletionGateway }).gateway = gateway;

    const socket = client = new WebSocket(`ws://127.0.0.1:${await runtime.listeningPort()}`);
    const events = on(socket, 'message', { signal: AbortSignal.timeout(8_000) });
    const next = async <T extends RuntimeEvent['type'] | 'SNAPSHOT'>(type: T): Promise<Extract<RuntimeEvent | { type: 'SNAPSHOT' }, { type: T }>> => {
      try {
        for (;;) {
          const { done, value } = await events.next();
          if (done) break;
          const event = JSON.parse(String(value[0])) as Extract<RuntimeEvent | { type: 'SNAPSHOT' }, { type: T }>;
          if (event.type === type) return event;
        }
      } catch (cause) {
        throw new Error(`Missing ${type}`, { cause });
      }
      throw new Error(`Missing ${type}`);
    };
    await next('SNAPSHOT');
    socket.send(JSON.stringify({ type: 'task_history' }));
    const restarted = await next('TASK_HISTORY');
    assert.ok('tasks' in restarted.payload);
    assert.equal(restarted.payload.tasks.find((row) => row.task_id === runId)?.status, 'interrupted');
    assert.equal(restarted.payload.tasks.find((row) => row.task_id === 'legacy')?.status, 'interrupted');
    assert.ok(restarted.payload.tasks.every((row) => !('contract_json' in row)));
    const { tasks } = restarted.payload;
    const eligibility = (id: string) => tasks.find((row) => row.task_id === id)?.resume;
    assert.deepEqual(eligibility(runId), { allowed: true });
    for (const [id, expected] of [['legacy', /旧任务未保存原始契约/], ['no-checkpoint', /没有可恢复的工具检查点/], ['missing-workspace', /工作区不存在/]] as const) {
      const resume = eligibility(id);
      assert.ok(resume && !resume.allowed);
      assert.match(resume.reason, expected);
    }
    assert.equal(requests.length, 0);
    assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), 'checkpointed xx');

    socket.send(JSON.stringify({ resume_task_id: runId, task: { workspace_path: other } }));
    const wrongWorkspace = await next('ERROR');
    assert.equal(wrongWorkspace.type, 'ERROR');
    assert.match(wrongWorkspace.payload.message, /不能在其他工作区恢复任务/);
    socket.send(JSON.stringify({ resume_task_id: 'no-checkpoint' }));
    const noCheckpoint = await next('ERROR');
    assert.equal(noCheckpoint.type, 'ERROR');
    assert.match(noCheckpoint.payload.message, /没有可恢复的工具检查点/);
    socket.send(JSON.stringify({ type: 'task_resume', task_id: 'legacy' }));
    const legacyError = (await next('TASK_RESUME_RESULT')).payload;
    assert.equal(legacyError.task_id, 'legacy');
    assert.equal(legacyError.status, 'failed');
    assert.match(legacyError.summary, /旧任务未保存原始契约/);
    assert.equal(requests.length, 0);

    socket.send(JSON.stringify({ type: 'task_resume', task_id: runId, goal: 'replacement goal', task: { permission_mode: 'auto', acceptance_criteria: [], model_config: { preferred_model: 'replacement', fallback_chain: [] } } }));
    const result = (await next('TASK_RESUME_RESULT')).payload;
    assert.equal(result?.task_id, runId);
    assert.equal(result?.status, 'completed');
    assert.match(result.summary, /未验收.*\s+done/);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]?.slice(0, 3), history);
    assert.equal(requests[0]?.at(-1)?.tool_call_id, 'uncertain');
    assert.match(requests[0]?.at(-1)?.content ?? '', /interrupted before it returned and was not re-run/);
    assert.equal(requests[1]?.at(-2)?.content, JSON.stringify(evidence));
    assert.equal(requests[1]?.at(-1)?.tool_call_id, 'new-id');
    assert.match(requests[1]?.at(-1)?.content ?? '', /interrupted before it returned and was not re-run/);
    assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), 'checkpointed xx');
    assert.equal(await readFile(join(other, 'note.txt'), 'utf8'), 'other x');
    socket.send(JSON.stringify({ type: 'task_history' }));
    const completed = await next('TASK_HISTORY');
    assert.ok('tasks' in completed.payload);
    assert.equal(completed.payload.tasks.find((row) => row.task_id === runId)?.status, 'completed');
    assert.equal(completed.payload.tasks.find((row) => row.task_id === runId)?.resume.allowed, false);
    assert.equal(completed.payload.tasks.find((row) => row.task_id === 'legacy')?.status, 'interrupted');
    // The recovered write evidence can trigger a separate skill promotion that holds the workflow lease.
    socket.send(JSON.stringify({ type: 'approval_pending' }));
    const approvals = await next('APPROVAL_PENDING');
    for (const approval of approvals.payload.requests) {
      socket.send(JSON.stringify({ type: 'approval_response', payload: { approval_id: approval.approval_id, approved: false } }));
    }
    socket.send(JSON.stringify({ type: 'task_resume', task_id: runId }));
    const stale = (await next('TASK_RESUME_RESULT')).payload;
    assert.equal(stale.task_id, runId);
    assert.equal(stale.status, 'failed');
    assert.match(stale.summary, /只有已中断的任务可以恢复/);
    assert.equal(requests.length, 2);
  } finally {
    client?.terminate();
    await runtime?.close();
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});
