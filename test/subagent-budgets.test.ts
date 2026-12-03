import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskContract } from '../src/contracts.js';
import type { ModelGateway, ModelResponse, ModelToolDefinition } from '../src/model-gateway.js';
import { z } from 'zod';
import { ToolGateway } from '../src/tool-gateway.js';
import { runReadOnlySubagentDetailed, SUBAGENT_TOOL_RESULT_LIMIT, type SubagentCheckpoint } from '../src/read-only-subagent.js';

const task: TaskContract = {
  task_id: 't',
  workspace_path: '.',
  model_config: { preferred_model: 'm', fallback_chain: [] },
  permission_mode: 'auto',
  context_mode: 'ephemeral',
  acceptance_criteria: [],
  budget_envelope: { max_tokens: 4000, max_time_ms: 120_000 },
};

const readTool: ModelToolDefinition = { type: 'function', function: { name: 'read_file', parameters: {} } };

function scriptedModel(responses: ModelResponse[]): ModelGateway {
  let index = 0;
  return { complete: async () => responses[Math.min(index++, responses.length - 1)] } as unknown as ModelGateway;
}

function reply(content: string, usage?: { input_tokens: number; output_tokens: number }, toolCalls?: { id: string; name: string; arguments: string }[]): ModelResponse {
  const tool_calls = toolCalls?.map((call) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: call.arguments } }));
  return { content, model: 'm', token_id: 't', tool_calls, usage } as unknown as ModelResponse;
}

function gatewayReturning(result: unknown, onExecute?: () => void): ToolGateway {
  const gateway = new ToolGateway();
  gateway.register({ name: 'read_file', inputSchema: z.unknown(), execute: () => { onExecute?.(); return result; } });
  return gateway;
}

test('sub-agent stops with budget_exceeded once cumulative tokens reach the token budget', async () => {
  const looping = reply('', { input_tokens: 60, output_tokens: 40 }, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]);
  const report = await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([looping]), toolGateway: gatewayReturning({ ok: true }), allowedTools: [readTool],
    task, goal: 'g', maxTurns: 10, tokenBudget: 100,
  });
  assert.equal(report.status, 'budget_exceeded');
  assert.equal(report.tokensUsed, 100);
  assert.match(report.summary, /token 预算/);
});

test('sub-agent without a token budget is not limited by tokens', async () => {
  const heavy = reply('done', { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  const report = await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([heavy]), toolGateway: new ToolGateway(), allowedTools: [readTool], task, goal: 'g',
  });
  assert.equal(report.status, 'completed');
});

test('sub-agent stops with budget_exceeded once the time budget is spent between turns', async () => {
  const slowTool = reply('', undefined, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]);
  const model = { complete: async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return slowTool; } } as unknown as ModelGateway;
  const report = await runReadOnlySubagentDetailed({
    modelGateway: model, toolGateway: gatewayReturning({ ok: true }), allowedTools: [readTool], task, goal: 'g',
    maxTurns: 10, timeBudgetMs: 20,
  });
  assert.equal(report.status, 'budget_exceeded');
  assert.match(report.summary, /时间预算/);
});

test('checkpoint is reported on every turn and at the final exit', async () => {
  const seen: SubagentCheckpoint[] = [];
  const first = reply('', undefined, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]);
  const report = await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([first, reply('final')]), toolGateway: gatewayReturning({ ok: true }), allowedTools: [readTool],
    task, goal: 'g', onCheckpoint: (state) => seen.push(state),
  });
  assert.equal(report.status, 'completed');
  assert.deepEqual(seen.map((state) => state.status), ['running', 'completed']);
  assert.equal(seen[0]?.calls.length, 1);
});

test('checkpoint messages are a copy, so later loop changes do not alter a stored snapshot', async () => {
  const seen: SubagentCheckpoint[] = [];
  const first = reply('', undefined, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]);
  await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([first, reply('final')]), toolGateway: gatewayReturning({ ok: true }), allowedTools: [readTool],
    task, goal: 'g', onCheckpoint: (state) => seen.push(state),
  });
  const runningSnapshot = seen[0];
  assert.ok(runningSnapshot);
  // system + user + assistant(tool_calls) + tool = 4 messages at the first checkpoint.
  assert.equal(runningSnapshot.messages.length, 4);
  // The final reply is not appended to history, so the completed checkpoint has the same length.
  assert.equal(seen[1]?.messages.length, 4);
  // The earlier snapshot must not be mutated when the loop keeps appending to its own history.
  assert.equal(runningSnapshot.messages[0]?.role, 'system');
  assert.equal(runningSnapshot.messages[3]?.role, 'tool');
});

test('oversized tool results are capped in the sub-agent history', async () => {
  const seen: SubagentCheckpoint[] = [];
  const first = reply('', undefined, [{ id: 'c1', name: 'read_file', arguments: '{"path":"big"}' }]);
  await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([first, reply('final')]), toolGateway: gatewayReturning({ text: 'x'.repeat(SUBAGENT_TOOL_RESULT_LIMIT * 2) }), allowedTools: [readTool],
    task, goal: 'g', onCheckpoint: (state) => seen.push(state),
  });
  const toolMessage = seen[1]?.messages.find((message) => message.role === 'tool');
  assert.ok(toolMessage);
  assert.ok(toolMessage.content.length < SUBAGENT_TOOL_RESULT_LIMIT + 200);
  assert.match(toolMessage.content, /结果已截断/);
});

test('cancel during approval stops the write tool from running even after approval', async () => {
  const controller = new AbortController();
  let executed = 0;
  const gateway = new ToolGateway();
  gateway.register({ name: 'write_file', inputSchema: z.unknown(), irreversible: true, effect: 'workspace', execute: () => { executed += 1; return 'written'; } });
  gateway.setApprover(async () => { controller.abort(); return { approved: true }; });
  const first = reply('', undefined, [{ id: 'c1', name: 'write_file', arguments: '{"path":"a"}' }]);
  const report = await runReadOnlySubagentDetailed({
    modelGateway: scriptedModel([first]), toolGateway: gateway, allowedTools: [{ type: 'function', function: { name: 'write_file', parameters: {} } }],
    task: { ...task, permission_mode: 'strict' }, goal: 'g', signal: controller.signal,
  });
  assert.equal(executed, 0);
  assert.equal(report.status, 'cancelled');
});

test('cancel signal aborted before a tool runs yields cancelled and no tool execution', async () => {
  const controller = new AbortController();
  let executed = 0;
  const gateway = gatewayReturning({}, () => { executed += 1; });
  const first = reply('', undefined, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]);
  const model = { complete: async () => { controller.abort(); return first; } } as unknown as ModelGateway;
  const report = await runReadOnlySubagentDetailed({ modelGateway: model, toolGateway: gateway, allowedTools: [readTool], task, goal: 'g', signal: controller.signal });
  assert.equal(report.status, 'cancelled');
  assert.equal(executed, 0);
});
