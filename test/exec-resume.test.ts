import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AgentExecutor } from '../src/agent-executor.js';
import type { ModelGateway, ModelMessage, ModelResponse } from '../src/model-gateway.js';
import { ToolGateway } from '../src/tool-gateway.js';
import { z } from 'zod';
import type { TaskContract } from '../src/contracts.js';

const task: TaskContract = { task_id: 'exec-resume', workspace_path: '.', model_config: { preferred_model: 'mock', fallback_chain: [] }, permission_mode: 'auto', context_mode: 'ephemeral', acceptance_criteria: [], budget_envelope: { max_tokens: 100_000, max_time_ms: 60_000 } };

function scripted(responses: ModelResponse[]): ModelGateway {
  let index = 0;
  return { complete: async () => responses[Math.min(index++, responses.length - 1)] } as unknown as ModelGateway;
}

function callsResponse(ids: string[]): ModelResponse {
  return { model: 'mock', token_id: 't', content: '', tool_calls: ids.map((id) => ({ id, type: 'function', function: { name: 'count', arguments: `{"value":"${id}"}` } })) } as unknown as ModelResponse;
}

function countingTools(counter: { runs: number }): ToolGateway {
  const tools = new ToolGateway();
  tools.register({ name: 'count', inputSchema: z.object({ value: z.string() }), execute: ({ value }) => { counter.runs += 1; return value; } });
  return tools;
}

test('a checkpoint is saved after every tool call, not only after the batch', async () => {
  const counter = { runs: 0 };
  const snapshots: number[] = [];
  const gateway = scripted([callsResponse(['a', 'b']), { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse]);
  await new AgentExecutor(gateway, countingTools(counter), 5).exec(task, 'goal', [], {
    onCheckpoint: (messages) => { snapshots.push(messages.length); },
  });
  assert.equal(counter.runs, 2);
  // Messages after the assistant turn plus each completed tool result: [user, assistant, tool a] then [.., tool b].
  assert.deepEqual(snapshots, [3, 4]);
});

test('resuming an interrupted tool-call batch gives the model a complete history', async () => {
  const checkpoints: { messages: unknown[]; evidence: unknown[] }[] = [];
  const crashingTools = new ToolGateway();
  crashingTools.register({
    name: 'count',
    inputSchema: z.object({ value: z.string() }),
    execute: ({ value }) => { if (value === 'b') throw new Error('simulated crash'); return value; },
  });
  await assert.rejects(new AgentExecutor(scripted([callsResponse(['a', 'b'])]), crashingTools, 5).exec(task, 'goal', [], {
    onCheckpoint: (messages, evidence) => { checkpoints.push({ messages: [...messages], evidence: [...evidence] }); },
  }), /simulated crash/);
  const latest = checkpoints.at(-1);
  assert.ok(latest);

  const sent: ModelMessage[][] = [];
  const resumedGateway = { complete: async (_task: unknown, request: { messages: ModelMessage[] }) => { sent.push([...request.messages]); return { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse; } } as unknown as ModelGateway;
  await new AgentExecutor(resumedGateway, countingTools({ runs: 0 }), 5).exec(task, 'goal', [], { resume: latest });
  const first = sent[0] ?? [];
  const calledIds = first.flatMap((message) => message.role === 'assistant' ? (message.tool_calls ?? []).map((call) => call.id) : []);
  const answeredIds = new Set(first.flatMap((message) => message.role === 'tool' && message.tool_call_id ? [message.tool_call_id] : []));
  assert.ok(calledIds.length > 0);
  for (const id of calledIds) assert.ok(answeredIds.has(id), `tool call ${id} has no tool result in the history sent to the model`);
});

test('resuming replays completed tool calls from evidence instead of running them again', async () => {
  const first = { runs: 0 };
  const checkpoints: { messages: unknown[]; evidence: unknown[] }[] = [];
  const crashingGateway = scripted([callsResponse(['a', 'b']), { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse]);
  const crashingTools = new ToolGateway();
  crashingTools.register({
    name: 'count',
    inputSchema: z.object({ value: z.string() }),
    execute: ({ value }) => {
      if (value === 'b') throw new Error('simulated crash');
      first.runs += 1;
      return value;
    },
  });
  await assert.rejects(new AgentExecutor(crashingGateway, crashingTools, 5).exec(task, 'goal', [], {
    onCheckpoint: (messages, evidence) => { checkpoints.push({ messages: [...messages], evidence: [...evidence] }); },
  }), /simulated crash/);
  const latest = checkpoints.at(-1);
  assert.ok(latest);
  assert.equal(first.runs, 1);

  const second = { runs: 0 };
  const resumedGateway = scripted([callsResponse(['a', 'b']), { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse]);
  const result = await new AgentExecutor(resumedGateway, countingTools(second), 5).exec(task, 'goal', [], { resume: latest });
  assert.equal(second.runs, 0, 'neither the completed call nor the interrupted call should run');
  assert.equal(result.evidence.length, 1);
  assert.match(result.messages.at(-1)?.content ?? '', /interrupted before it returned and was not re-run/);
  assert.equal(result.response.content, 'done');
});

test('a resumed call that reuses a completed id with different arguments runs again', async () => {
  const checkpoints: { messages: unknown[]; evidence: unknown[] }[] = [];
  const first = { runs: 0 };
  const firstGateway = scripted([callsResponse(['a']), { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse]);
  await new AgentExecutor(firstGateway, countingTools(first), 5).exec(task, 'goal', [], {
    onCheckpoint: (messages, evidence) => { checkpoints.push({ messages: [...messages], evidence: [...evidence] }); },
  });
  const latest = checkpoints.at(-1);
  assert.ok(latest);

  // Same id 'a' but a different argument value, as a provider may reuse ids across turns.
  const reused: ModelResponse = { model: 'mock', token_id: 't', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'count', arguments: '{"value":"changed"}' } }] } as unknown as ModelResponse;
  const second = { runs: 0 };
  const resumedGateway = scripted([reused, { model: 'mock', token_id: 't', content: 'done' } as unknown as ModelResponse]);
  const result = await new AgentExecutor(resumedGateway, countingTools(second), 5).exec(task, 'goal', [], { resume: latest });
  assert.equal(second.runs, 1, 'a call with changed arguments must not be replayed from evidence');
  assert.equal((result.evidence.at(-1) as { result?: unknown } | undefined)?.result, 'changed');
});
