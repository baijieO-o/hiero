import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HieroRuntime } from '../src/hiero-runtime.js';
import type { WebSocket } from 'ws';
import { ToolGateway } from '../src/tool-gateway.js';
import { z } from 'zod';
import type { HieroConfig } from '../src/config.js';

interface CapturedEvent {
  type: string;
  payload: Record<string, unknown>;
}

function bufferedChatEvents(runtime: HieroRuntime, requestId: string): CapturedEvent[] {
  const run = (runtime as unknown as { chatRuns: Map<string, { events: string[] }> }).chatRuns.get(requestId);
  return (run?.events ?? []).map((message) => JSON.parse(message) as CapturedEvent);
}

test('chat runs isolate conversations, reject same-conversation overlap, and replay cancellation', async () => {
  const runtime = new HieroRuntime(0);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const internal = runtime as unknown as {
    runChat: () => Promise<void>;
    cancelChat: (id: string) => boolean;
    attachChat: (id: string, client: WebSocket, seq?: number) => void;
    chatRuns: Map<string, { events: string[] }>;
    sendChat: (id: string, run: { events: string[] }, event: CapturedEvent) => void;
  };
  internal.runChat = () => waiting;
  const received: CapturedEvent[] = [];
  const client = { readyState: 1, send: (message: string) => received.push(JSON.parse(message) as CapturedEvent) } as unknown as WebSocket;
  try {
    const running = runtime.handleChat({ type: 'chat', request_id: 'isolated-A', conversation_id: 'A', messages: [] });
    assert.throws(() => runtime.saveModelSettings({ endpoint: 'http://127.0.0.1:1', model: 'other', tokens: '' }), /运行期间不能更改模型配置/);
    const run = internal.chatRuns.get('isolated-A');
    assert.ok(run);
    internal.sendChat('isolated-A', run, { type: 'CHAT_DELTA', payload: { request_id: 'isolated-A', text: 'first' } });
    internal.sendChat('isolated-A', run, { type: 'CHAT_DELTA', payload: { request_id: 'isolated-A', text: 'second' } });
    await runtime.handleChat({ type: 'chat', request_id: 'isolated-A', conversation_id: 'A', messages: [] }, client);
    await runtime.handleChat({ type: 'chat', request_id: 'duplicate-conversation', conversation_id: 'A', messages: [] }, client);
    const runningB = runtime.handleChat({ type: 'chat', request_id: 'isolated-B', conversation_id: 'B', messages: [] });
    assert.deepEqual(received.map((event) => event.payload.code), ['CHAT_DUPLICATE', 'CHAT_BUSY']);
    assert.equal(internal.chatRuns.get('isolated-A'), run, 'duplicate must not overwrite the original controller/buffer');
    assert.equal(internal.chatRuns.has('isolated-B'), true);
    received.length = 0;
    internal.attachChat('isolated-A', client, 1);
    assert.deepEqual(received.map((event) => [event.payload.conversation_id, event.payload.seq, event.payload.text]), [['A', 2, 'second']]);
    assert.equal(internal.cancelChat('isolated-A'), true);
    assert.equal(bufferedChatEvents(runtime, 'isolated-A').some((event) => event.type === 'CHAT_CANCELLED'), false, 'cancel must wait for execution cleanup');
    release();
    await running;
    await runningB;
    assert.equal(bufferedChatEvents(runtime, 'isolated-B').some((event) => event.type === 'CHAT_CANCELLED'), false);
    const events = bufferedChatEvents(runtime, 'isolated-A');
    assert.equal(events.at(-1)?.type, 'CHAT_CANCELLED');
    assert.deepEqual(events.map((event) => event.payload.seq), [1, 2, 3]);
    received.length = 0;
    internal.attachChat('isolated-A', client, 3);
    assert.equal(received.length, 0, 'fully consumed replay must be empty');
  } finally {
    release();
    await runtime.close();
  }
});

test('a late approval cannot execute a cancelled chat tool', async () => {
  const runtime = new HieroRuntime(0);
  const gateway = new ToolGateway();
  let executed = false;
  let approve!: (decision: { approved: boolean }) => void;
  let reachedApproval!: () => void;
  const reached = new Promise<void>((resolve) => { reachedApproval = resolve; });
  gateway.register({
    name: 'late_write', irreversible: true, effect: 'external', inputSchema: z.object({}),
    execute: async () => { executed = true; return 'written'; },
  });
  gateway.setApprover(() => { reachedApproval(); return new Promise((resolve) => { approve = resolve; }); });
  const controller = new AbortController();
  const internal = runtime as unknown as { runChatTool: (gateway: ToolGateway, name: string, args: string, mode: 'strict', signal: AbortSignal) => Promise<string> };
  try {
    const pending = internal.runChatTool(gateway, 'late_write', '{}', 'strict', controller.signal);
    await reached;
    controller.abort();
    approve({ approved: true });
    assert.match(await pending, /cancelled before it started/);
    assert.equal(executed, false);
  } finally {
    await runtime.close();
  }
});

test('a steer queued during a model call is sent to the model on the next call', async () => {
  const steerText = 'please use TypeScript';
  const config: HieroConfig = { models: { defaults: { temperature: 0.2 }, overrides: {} }, logging: {} };
  const requests: Array<{ messages: Array<{ role: string; content?: string }>; temperature?: number }> = [];
  const fakeClient = { send: () => undefined, readyState: 1 };

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as typeof requests[number];
      requests.push(parsed);
      const first = requests.length === 1;
      if (first) config.models.defaults.temperature = 0.9;
      // Queue the supplement while the first model call is still in flight, so it must be applied before the second call.
      if (first) steerInternal({ type: 'chat_steer', request_id: 'steer-loop', steer_id: 's1', text: steerText }, fakeClient);
      const message = first
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ steps: [{ title: 'step one', status: 'done' }] }) } }] }
        : { role: 'assistant', content: 'done' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-steer-loop-'));
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);
  const runtime = new HieroRuntime(0);
  (runtime as unknown as { configWatcher: { current: () => HieroConfig } }).configWatcher.current = () => config;
  const steerInternal = (runtime as unknown as { steerChat: (request: unknown, client: unknown) => void }).steerChat.bind(runtime);
  try {
    await runtime.handleChat({ type: 'CHAT', request_id: 'steer-loop', messages: [{ role: 'user', content: 'start' }] } as never);
    assert.equal(requests.length, 2, 'the loop should make a second model call after the tool round');
    await runtime.handleChat({ type: 'chat', request_id: 'new-config', messages: [{ role: 'user', content: 'start again' }] });
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.deepEqual(requests.map((request) => request.temperature), [0.2, 0.2, 0.9], 'config changes apply only to a new run');
  assert.ok(!requests[0]?.messages.some((message) => message.content?.includes(steerText)), 'the first call predates the steer');
  assert.ok(requests[1]?.messages.some((message) => message.role === 'user' && message.content?.includes(steerText)), 'the second call should include the steer');

  const types = bufferedChatEvents(runtime, 'steer-loop').map((event) => event.type);
  assert.ok(types.includes('CHAT_STEER_APPLIED'), 'a steer applied event should be emitted');
});


test('a user plan edit replaces the plan, keeps step ids, and reaches the next model call', async () => {
  const requests: Array<{ messages: Array<{ role: string; content?: string }> }> = [];
  const fakeClient = { send: () => undefined, readyState: 1 };
  const editedPlan = [{ title: 'step one', status: 'done' as const }, { title: 'user added step', status: 'pending' as const }];

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
      requests.push(parsed);
      const callNumber = requests.length;
      // Edit the plan while the first call is in flight; it must be applied before the second call.
      if (callNumber === 1) steerInternal({ type: 'chat_steer', request_id: 'plan-edit', steer_id: 'e1', text: '用户改了计划', plan: editedPlan }, fakeClient);
      const message = callNumber === 1
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ steps: [{ title: 'step one', status: 'in_progress' }] }) } }] }
        : callNumber === 2
          ? { role: 'assistant', content: '', tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ steps: [{ title: 'step one', status: 'done' }, { title: 'user added step', status: 'done' }] }) } }] }
          : { role: 'assistant', content: 'done' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-plan-edit-'));
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);
  const runtime = new HieroRuntime(0);
  const steerInternal = (runtime as unknown as { steerChat: (request: unknown, client: unknown) => void }).steerChat.bind(runtime);
  try {
    await runtime.handleChat({ type: 'CHAT', request_id: 'plan-edit', messages: [{ role: 'user', content: 'start' }] } as never);
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(requests.length, 3, 'the run should make three model calls');
  assert.ok(requests[1]?.messages.some((message) => message.content?.includes('user added step')), 'the edited plan should reach the second call');

  const plans = bufferedChatEvents(runtime, 'plan-edit').filter((event) => event.type === 'CHAT_PLAN');
  const lastSteps = (plans.at(-1)?.payload.steps ?? []) as Array<{ id: string; title: string }>;
  // The model's re-published plan keeps the id of the user's step, and the edited step keeps its id.
  assert.deepEqual(lastSteps.map((step) => step.title), ['step one', 'user added step']);
  assert.deepEqual(lastSteps.map((step) => step.id), ['s1', 's2']);
});
