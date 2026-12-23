import { strict as assert } from 'node:assert';
import { on } from 'node:events';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { HieroRuntime } from '../src/hiero-runtime.js';
import { createListDirTool, createReadFileTool } from '../src/basic-tools.js';
import { addDeepMemory } from '../src/deep-memory.js';
import type { RuntimeWebSocketServer } from '../src/runtime-server.js';
import type { ModelRequest, ModelResponse } from '../src/model-gateway.js';

interface CapturedEvent {
  type: string;
  payload: Record<string, unknown>;
}

/** Chat events are buffered per run and only sent to attached clients, so tests read the buffer. */
function bufferedChatEvents(runtime: HieroRuntime, requestId: string): CapturedEvent[] {
  const run = (runtime as unknown as { chatRuns: Map<string, { events: string[] }> }).chatRuns.get(requestId);
  return (run?.events ?? []).map((message) => JSON.parse(message) as CapturedEvent);
}

test('chat can locate, read, edit and verify a file, without exposing process results to a later execution', async () => {
  const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> }> = [];
  let processId: string | undefined;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as (typeof requests)[number];
      requests.push(parsed);
      const results = parsed.messages.filter((message) => message.role === 'tool');
      const call = (name: string, args: object) => ({ role: 'assistant', tool_calls: [{ id: `call-${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      const reply = (content: string) => ({ role: 'assistant', content });
      let message;
      if (parsed.messages.some((item) => item.role === 'user' && item.content === 'check earlier process')) {
        message = results.length === 0 ? call('read_process', { id: processId }) : reply('scope checked');
      } else if (results.length === 0) {
        message = call('find_files', { name: 'note.txt' });
      } else if (results.length === 1 && results[0]?.content?.includes('nested/note.txt')) {
        message = call('read_file', { path: 'nested/note.txt', offset: 1, limit: 1 });
      } else if (results.length === 2 && results[1]?.content?.includes('hello from file')) {
        message = call('edit_file', { path: 'nested/note.txt', old_string: 'hello from file', new_string: 'verified edit' });
      } else if (results.length === 3 && results[2]?.content?.includes('"replacements":1')) {
        message = call('start_process', { command: "if ((Get-Content -Raw 'nested/note.txt') -eq 'verified edit') { Write-Output 'verified'; exit 0 } else { exit 7 }" });
      } else if (results.length === 4) {
        processId = JSON.parse(results[3]?.content ?? '{}').id;
        message = processId ? call('read_process', { id: processId }) : reply('not verified');
      } else {
        const result = JSON.parse(results.at(-1)?.content ?? '{}');
        message = result.status === 'running' && results.length < 7
          ? call('read_process', { id: processId })
          : reply(result.status === 'exited' && result.exitCode === 0 && result.lines.some((line: { text: string }) => line.text === 'verified') ? 'verified' : 'not verified');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-chat-'));
  await mkdir(join(workDir, 'nested'));
  await writeFile(join(workDir, 'nested', 'note.txt'), 'hello from file', 'utf8');
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);

  const runtime = new HieroRuntime(0, join(workDir, 'state.db'), join(workDir, 'schedules.json'), join(workDir, 'processes.json'));
  try {
    await runtime.handleChat({ type: 'CHAT', request_id: 'r1', permission: 'auto', messages: [{ role: 'user', content: 'edit and verify note.txt' }] } as never);
    assert.equal(await readFile(join(workDir, 'nested', 'note.txt'), 'utf8'), 'verified edit');
    await runtime.handleChat({ type: 'CHAT', request_id: 'r1-later', messages: [{ role: 'user', content: 'check earlier process' }] } as never);
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    if (previousEnv.endpoint === undefined) delete process.env.HIERO_LLM_ENDPOINT;
    else process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    if (previousEnv.tokens === undefined) delete process.env.HIERO_LLM_TOKENS;
    else process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(workDir, { recursive: true, force: true });
  }

  assert.ok(requests[0]?.tools?.some((tool) => tool.function.name === 'read_process'));
  const autoPrompt = requests[0]?.messages.find((message) => message.role === 'system')?.content ?? '';
  const standardPrompt = requests.at(-1)?.messages.find((message) => message.role === 'system')?.content ?? '';
  assert.match(autoPrompt, /Current chat permission: auto.*accept absolute paths outside the workspace/);
  assert.match(standardPrompt, /Current chat permission: standard.*limited to the workspace/);
  assert.doesNotMatch(standardPrompt, /accept absolute paths outside the workspace/);
  const denied = requests.at(-1)?.messages.find((message) => message.role === 'tool');
  assert.match(JSON.parse(denied?.content ?? '{}').error, /\[GOV-003\].*Process was not started by this execution\./);

  const events = bufferedChatEvents(runtime, 'r1');
  assert.deepEqual(events.filter((event) => event.type === 'CHAT_TOOL').slice(0, 5).map((event) => event.payload.name), ['find_files', 'read_file', 'edit_file', 'start_process', 'read_process']);

  const reply = events.find((event) => event.type === 'CHAT_REPLY');
  assert.ok(reply, 'CHAT_REPLY event should be sent');
  assert.equal(reply.payload.content, 'verified');
});

test('chat cancellation clears pending approval and discards late model output over WebSocket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-chat-cancel-'));
  const file = join(root, 'note.txt');
  await writeFile(file, 'original', 'utf8');
  const runtime = new HieroRuntime(0, join(root, 'state.db'), join(root, 'schedules.json'), join(root, 'processes.json'));
  const socket = new WebSocket(`ws://127.0.0.1:${await runtime.listeningPort()}`);
  const inbox = on(socket, 'message', { signal: AbortSignal.timeout(5000) });
  const send = (message: object) => socket.send(JSON.stringify(message));
  const next = async (type: string): Promise<CapturedEvent> => {
    for (;;) {
      const message = await inbox.next();
      assert.ok(!message.done, `Socket closed before ${type}`);
      const event = JSON.parse(String(message.value[0])) as CapturedEvent;
      if (event.type === type) return event;
    }
  };
  const model: ModelResponse = {
    model: 'mock', token_id: 'test', content: '',
    tool_calls: [{ id: 'edit', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'note.txt', old_string: 'original', new_string: 'changed' }) } }],
  };
  const fake = runtime as unknown as { gateway: { complete(task: unknown, request: ModelRequest): Promise<ModelResponse> } };
  let calls = 0;
  let lateDelta: ModelRequest['onDelta'];
  fake.gateway = { complete: async (_task, request) => {
    calls += 1;
    if (calls === 1) return model;
    const signal = request.signal;
    assert.ok(signal);
    lateDelta = request.onDelta;
    const cancelled = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    lateDelta?.('model waiting');
    await cancelled;
    lateDelta?.('late text');
    return model;
  } };
  const chat = (request_id: string) => send({ type: 'chat', request_id, permission: 'standard', workspace: root, messages: [{ role: 'user', content: 'edit the fixture' }] });
  try {
    await next('SNAPSHOT');
    chat('cancel-approval');
    const approval = await next('APPROVAL_REQUIRED');
    assert.equal(approval.payload.request_id, 'cancel-approval');
    assert.equal((await next('CHAT_RUN_STATUS')).payload.status, 'waiting_approval');
    send({ type: 'chat_cancel', request_id: 'cancel-approval' });
    assert.equal((await next('APPROVAL_SETTLED')).payload.approval_id, approval.payload.approval_id);
    assert.equal((await next('CHAT_CANCELLED')).payload.request_id, 'cancel-approval');
    send({ type: 'approval_response', payload: { approval_id: approval.payload.approval_id, approved: true } });
    send({ type: 'approval_pending' });
    assert.deepEqual((await next('APPROVAL_PENDING')).payload.requests, []);
    assert.equal(calls, 1);

    chat('cancel-model');
    assert.equal((await next('CHAT_DELTA')).payload.text, 'model waiting');
    send({ type: 'chat_cancel', request_id: 'cancel-model' });
    assert.equal((await next('CHAT_CANCELLED')).payload.request_id, 'cancel-model');
    lateDelta?.('text after terminal event');
    const events = bufferedChatEvents(runtime, 'cancel-model');
    assert.equal(events.at(-1)?.type, 'CHAT_CANCELLED');
    assert.deepEqual(events.filter((event) => event.type === 'CHAT_DELTA').map((event) => event.payload.text), ['model waiting']);
    assert.ok(!events.some((event) => ['CHAT_RESET', 'CHAT_TOOL', 'CHAT_REPLY'].includes(event.type)));
    assert.ok(!bufferedChatEvents(runtime, 'cancel-approval').some((event) => event.type === 'CHAT_REPLY'));
    assert.equal(await readFile(file, 'utf8'), 'original');
  } finally {
    socket.terminate();
    await inbox.return?.();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('scheduled runs offer write tools and report a failed check as failed, not completed', async () => {
  const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-scheduled-'));
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);

  const runtime = new HieroRuntime(0);
  try {
    const result = await runtime.handleMessage({
      goal: 'check',
      scheduled: true,
      task: { permission_mode: 'strict', acceptance_criteria: ['cmd: node -e "process.exit(1)"'] },
    });
    assert.equal(result?.status, 'failed');
    assert.match(result?.summary ?? '', /定时检查未通过/);
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const toolNames = new Set(requests.flatMap((request) => (request.tools ?? []).map((tool) => tool.function.name)));
  assert.ok(toolNames.has('edit_file'), 'scheduled runs offer edit_file, constrained by acceptance commands');
  assert.ok(toolNames.has('write_file'), 'scheduled runs offer write_file, constrained by acceptance commands');
});

test('delegated sub-agent recalls session-only memory of its own conversation', async () => {
  const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> };
      requests.push(parsed);
      const toolNames = (parsed.tools ?? []).map((tool) => tool.function.name);
      const isSubagent = toolNames.includes('memory_recall') && !toolNames.includes('delegate_read');
      const toolMessage = parsed.messages.find((message) => message.role === 'tool');
      let message: Record<string, unknown>;
      if (isSubagent && toolMessage) {
        message = { role: 'assistant', content: toolMessage.content ?? '' };
      } else if (isSubagent) {
        message = { role: 'assistant', content: '', tool_calls: [{ id: 'sub-1', type: 'function', function: { name: 'memory_recall', arguments: JSON.stringify({ query: 'pnpm install' }) } }] };
      } else if (toolMessage) {
        message = { role: 'assistant', content: 'done' };
      } else {
        message = { role: 'assistant', content: '', tool_calls: [{ id: 'delegate-1', type: 'function', function: { name: 'delegate_read', arguments: JSON.stringify({ task: 'recall pnpm' }) } }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-subagent-memory-'));
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);

  const runtime = new HieroRuntime(0);
  try {
    await addDeepMemory(workDir, 'project', 'Use pnpm for installing dependencies', { sessionId: 'conv-a' });
    await runtime.handleChat({ type: 'CHAT', request_id: 'r3', conversation_id: 'conv-a', messages: [{ role: 'user', content: 'recall pnpm' }] } as never);
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const subagentToolResult = requests
    .flatMap((request) => request.messages)
    .find((message) => message.role === 'tool' && message.content?.includes('summary'));
  assert.ok(subagentToolResult?.content?.includes('Use pnpm for installing dependencies'), 'sub-agent should see session-only memory of its own conversation');
});

for (const cap of [undefined, 2]) test(`chat drains seven background delegations with concurrency ${cap ?? 'unlimited'}`, async () => {
  const count = 7;
  const expectedPeak = cap ?? count;
  let peak = 0;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  const waiting: ServerResponse[] = [];
  const releaseChildren = () => {
    clearTimeout(releaseTimer);
    releaseTimer = undefined;
    for (const child of waiting.splice(0)) {
      child.writeHead(200, { 'content-type': 'application/json' });
      child.end(JSON.stringify({ model: 'mock', choices: [{ message: { role: 'assistant', content: 'Child report from fixture' } }] }));
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string }> };
      const parent = parsed.tools?.some((tool) => tool.function.name === 'task');
      if (!parent) {
        waiting.push(res);
        peak = Math.max(peak, waiting.length);
        if (waiting.length === expectedPeak) releaseChildren();
        else releaseTimer ??= setTimeout(releaseChildren, 300);
        return;
      }
      const message = parsed.messages.some((item) => item.role === 'tool')
        ? { role: 'assistant', content: 'Parent reply' }
        : { role: 'assistant', content: '', tool_calls: Array.from({ length: count }, (_, index) => ({ id: `start-child-${index}`, type: 'function', function: { name: 'task', arguments: JSON.stringify({ task: `Check fixture ${index}`, mode: 'read' }) } })) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const workDir = await mkdtemp(join(tmpdir(), 'hiero-chat-agent-report-'));
  const previousCwd = process.cwd();
  const { HIERO_LLM_ENDPOINT: endpoint, HIERO_LLM_TOKENS: tokens } = process.env;
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);

  const runtime = new HieroRuntime(0);
  try {
    const requestId = 'agent-report';
    await runtime.handleChat({ type: 'CHAT', request_id: requestId, conversation_id: 'collaboration', messages: [{ role: 'user', content: 'Delegate the check' }], ...(cap ? { subagent: { maxConcurrent: cap } } : {}) } as never);
    const events = bufferedChatEvents(runtime, requestId);
    assert.equal(peak, expectedPeak);
    const launches = events.filter((event) => event.type === 'CHAT_TOOL' && event.payload.name === 'task');
    const reports = events.filter((event) => event.type === 'CHAT_AGENT_RESULT');
    const finishedAt = events.findIndex((event) => event.type === 'CHAT_AGENT_RESULT');
    const replyAt = events.findIndex((event) => event.type === 'CHAT_REPLY');
    assert.equal(launches.length, count);
    if (cap) assert.ok(launches.some((event) => String(event.payload.result).includes('"queued"')));
    assert.equal(reports.length, count);
    const ids = new Set(launches.map((event) => {
      assert.ok(events.indexOf(event) < finishedAt);
      assert.equal(typeof event.payload.result, 'string');
      const launch = JSON.parse(String(event.payload.result));
      assert.ok(typeof launch.id === 'string' && launch.id.length > 0);
      return launch.id;
    }));
    assert.equal(ids.size, count);
    for (const report of reports) {
      assert.ok(events.indexOf(report) < replyAt);
      const { id, request_id, result } = report.payload;
      assert.ok(ids.delete(id));
      assert.equal(request_id, requestId);
      assert.partialDeepStrictEqual(result, { subtask_id: id, status: 'completed', summary: 'Child report from fixture' });
    }
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    if (endpoint === undefined) delete process.env.HIERO_LLM_ENDPOINT; else process.env.HIERO_LLM_ENDPOINT = endpoint;
    if (tokens === undefined) delete process.env.HIERO_LLM_TOKENS; else process.env.HIERO_LLM_TOKENS = tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('three child dialogs retain separate histories for 30 rounds and cannot cross requests', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hiero-chat-dialogs-'));
  const runtime = new HieroRuntime(0, join(workspace, 'state.db'), join(workspace, 'schedules.json'), join(workspace, 'processes.json'));
  t.after(async () => {
    await runtime.close();
    await rm(workspace, { recursive: true, force: true });
  });
  const ids: string[] = [];
  const turns = [0, 0, 0];
  let parentId: string | undefined;
  const reply = (content: string): ModelResponse => ({ model: 'mock', token_id: 'test', content });
  runtime['gateway'] = {
    complete: async (task, request) => {
      const messages = request.messages ?? [];
      if (!request.tools?.some(({ function: fn }) => fn.name === 'agent_dialog')) {
        assert.equal(task.permission_mode, 'strict');
        assert.ok(!request.tools?.length);
        const seat = ids.indexOf(task.task_id);
        assert.ok(seat >= 0);
        if (messages.at(-1)?.content === 'invalid') return reply('');
        const turn = ++turns[seat]!;
        assert.match(messages[0]?.content ?? '', new RegExp(`Seat ${seat}$`));
        assert.deepEqual(messages.slice(1).map(({ content }) => content), Array.from({ length: 2 * turn - 1 }, (_, i) => `${seat}:${Math.floor(i / 2) + 1}:${i % 2 ? 'reply' : 'message'}`));
        return reply(`${seat}:${turn}:reply`);
      }
      const previous = messages.filter((message) => message.role === 'tool' && message.name === 'agent_dialog');
      const tools = (args: object[]) => ({ ...reply(''), tool_calls: args.map((arg, index) => ({ id: `dialog-${previous.length}-${index}`, type: 'function' as const, function: { name: 'agent_dialog', arguments: JSON.stringify({ id: '', message: '', role: '', ...arg }) } })) });
      const send = (seat: number, message: string) => ({ action: 'send', id: ids[seat], message });
      parentId ??= task.task_id;
      if (task.task_id !== parentId) {
        if (!previous.length) return tools([send(1, 'outside request')]);
        assert.match(JSON.parse(previous[0]!.content).error, /Unknown or closed dialog/);
        return reply('isolated');
      }
      if (!previous.length) return tools([0, 1, 2].map((seat) => ({ action: 'open', role: `Seat ${seat}` })));
      if (!ids.length) ids.push(...previous.map(({ content }) => JSON.parse(content).id));
      if (previous.length === 3) return tools([send(0, 'invalid'), send(0, ' ')]);
      const round = (previous.length - 5) / 3;
      if (round === 0) {
        assert.match(JSON.parse(previous[3]!.content).error, /non-empty text reply/);
        assert.match(JSON.parse(previous[4]!.content).error, /non-empty message/);
      }
      if (round > 0 && round <= 30) assert.deepEqual(previous.slice(-3).map(({ content }) => JSON.parse(content)), ids.map((id, seat) => ({ id, status: 'replied', turn: round, reply: `${seat}:${round}:reply` })));
      if (round < 30) return tools(ids.map((_, seat) => send(seat, `${seat}:${round + 1}:message`)));
      if (round === 30) return tools([{ action: 'close', id: ids[0] }, send(0, 'after close')]);
      assert.deepEqual(JSON.parse(previous.at(-2)!.content), { id: ids[0], status: 'closed', turns: 30 });
      assert.match(JSON.parse(previous.at(-1)!.content).error, /Unknown or closed dialog/);
      return reply('90 decisions');
    },
  };
  const chat = async (id: string) => {
    await runtime.handleChat({ type: 'CHAT', request_id: id, workspace, messages: [{ role: 'user', content: 'Run three separate roles.' }] } as never);
    const events = bufferedChatEvents(runtime, id);
    assert.equal(events.find((event) => event.type === 'CHAT_ERROR'), undefined);
    return events.find((event) => event.type === 'CHAT_REPLY')?.payload.content;
  };
  assert.equal(await chat('dialogs'), '90 decisions');
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(turns, [30, 30, 30]);
  assert.equal(await chat('dialogs-other'), 'isolated');
});

test('dependencies wait without taking a slot, failed prerequisites block, and takeover preserves failure', async (t) => {
  let parentRound = 0;
  let finishedRoot = false;
  let startedDependent = false;
  let blockedRan = false;
  const dependencies: string[] = [];
  const tool = (name: string, args: object) => ({ id: `${name}-${parentRound}-${JSON.stringify(args)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string; name?: string }> };
      const reply = (message: object) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'mock', choices: [{ message: { role: 'assistant', content: '', ...message } }] })); };
      if (!parsed.tools?.some(({ function: fn }) => fn.name === 'task')) {
        const goal = parsed.messages.at(-1)?.content ?? '';
        if (goal.includes('root-fails')) reply({ tool_calls: [tool('missing_tool', {})] });
        else if (goal.includes('root-works')) setTimeout(() => { finishedRoot = true; reply({ content: 'Root completed' }); }, 150);
        else if (goal.includes('blocked-child')) { blockedRan = true; reply({ content: 'Should not run' }); }
        else { startedDependent = finishedRoot; reply({ content: 'Dependent completed' }); }
        return;
      }
      parentRound++;
      if (parentRound === 1) reply({ tool_calls: [tool('task', { task: 'root-works' }), tool('task', { task: 'root-fails' })] });
      else if (parentRound === 2) {
        dependencies.push(...parsed.messages.filter((m) => m.role === 'tool' && m.name === 'task').map((m) => JSON.parse(m.content).id));
        reply({ tool_calls: [tool('task', { task: 'ready-child', depends_on: [dependencies[0]] }), tool('task', { task: 'blocked-child', depends_on: [dependencies[1]] }), tool('read_agent', { id: dependencies[1], wait: true })] });
      } else if (parentRound === 3) reply({ tool_calls: [tool('take_over_agent', { id: dependencies[1], reason: 'Verify partial work before continuing' })] });
      else reply({ content: 'One prerequisite failed; blocked child was not run.' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const workDir = await mkdtemp(join(tmpdir(), 'hiero-chat-dependencies-'));
  const cwd = process.cwd();
  const { HIERO_LLM_ENDPOINT: endpoint, HIERO_LLM_TOKENS: tokens } = process.env;
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);
  const runtime = new HieroRuntime(0);
  t.after(async () => {
    await runtime.close();
    process.chdir(cwd);
    if (endpoint === undefined) delete process.env.HIERO_LLM_ENDPOINT; else process.env.HIERO_LLM_ENDPOINT = endpoint;
    if (tokens === undefined) delete process.env.HIERO_LLM_TOKENS; else process.env.HIERO_LLM_TOKENS = tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(workDir, { recursive: true, force: true });
  });
  await runtime.handleChat({ type: 'CHAT', request_id: 'dependencies', conversation_id: 'collaboration', messages: [{ role: 'user', content: 'Check dependencies' }], subagent: { maxConcurrent: 1, maxTurns: 1 } } as never);
  const events = bufferedChatEvents(runtime, 'dependencies');
  const byTool = (name: string) => events.filter((event) => event.type === 'CHAT_TOOL' && event.payload.name === name).map((event) => JSON.parse(String(event.payload.result)));
  assert.ok(startedDependent);
  assert.equal(blockedRan, false);
  assert.equal(byTool('task').filter((report) => report.status === 'waiting_dependencies').length, 2);
  assert.equal(byTool('read_agent')[0]?.result.status, 'turn_limit');
  assert.partialDeepStrictEqual(byTool('take_over_agent')[0], { id: dependencies[1], child_status: 'turn_limit', status: 'takeover_recorded' });
  assert.ok(events.some((event) => event.type === 'CHAT_AGENT_RESULT' && (event.payload.result as { status: string }).status === 'blocked'));
  const reply = events.find((event) => event.type === 'CHAT_REPLY');
  assert.ok(JSON.stringify(reply?.payload.status).includes('子任务未完成'));
});

test('list_dir returns workspace entries and read_file returns directory listings', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hiero-list-'));
  await mkdir(join(workDir, 'sub'));
  await writeFile(join(workDir, 'note.txt'), 'x', 'utf8');
  const listTool = createListDirTool(workDir);
  const listed = await listTool.execute(listTool.inputSchema.parse({ path: '.' }));
  assert.deepEqual(listed.entries, [
    { name: 'sub', type: 'directory' },
    { name: 'note.txt', type: 'file' },
  ]);
  const readTool = createReadFileTool(workDir);
  const read = await readTool.execute({ path: '.' });
  assert.deepEqual(JSON.parse(read.content), [
    { name: 'sub', type: 'directory' },
    { name: 'note.txt', type: 'file' },
  ]);
  await assert.rejects(async () => listTool.execute({ path: '..' }), /outside|escape|workspace/i);
});

test('read_file continues through long escaped UTF-8 lines without losing text or exceeding the model cap', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hiero-page-'));
  const source = `${'x'.repeat(65_535)}\r\n${'中😀"\\\t'.repeat(3000)}\r\n\nlast\r`;
  try {
    await writeFile(join(workDir, 'big.txt'), source, 'utf8');
    const readTool = createReadFileTool(workDir);
    const seen: string[] = [];
    let offset: number | undefined = 1;
    let column = 1;
    let resumedInsideLine = false;
    for (let guard = 0; guard < 20 && offset !== undefined; guard++) {
      const page = await readTool.execute({ path: 'big.txt', offset, column, limit: 1 });
      assert.ok(JSON.stringify(page).length < 16_000);
      assert.ok(page.content.length > 0);
      seen.push(page.content);
      offset = page.nextOffset;
      column = page.nextColumn ?? 1;
      resumedInsideLine ||= column > 1;
    }
    assert.equal(offset, undefined);
    assert.ok(resumedInsideLine);
    assert.equal(seen.join(''), source);
    const tail = await readTool.execute({ path: 'big.txt', offset: 2, column: 3, limit: 1 });
    assert.ok(tail.content.startsWith('"\\\t'));
    await assert.rejects(async () => readTool.execute({ path: 'big.txt', offset: 4, column: 7 }), /past the end/);

    const short = 'a\n'.repeat(501);
    await writeFile(join(workDir, 'short.txt'), short, 'utf8');
    assert.deepEqual(await readTool.execute({ path: 'short.txt' }), { path: join(workDir, 'short.txt'), content: short });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('read_file tool rejects paths outside the workspace', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
      const toolMessage = parsed.messages.find((message) => message.role === 'tool');
      const message = toolMessage
        ? { role: 'assistant', content: toolMessage.content ?? '' }
        : { role: 'assistant', content: '', tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '..\\..\\secret.txt' }) } }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const workDir = await mkdtemp(join(tmpdir(), 'hiero-chat-'));
  const previousCwd = process.cwd();
  const previousEnv = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS };
  process.env.HIERO_LLM_ENDPOINT = `http://127.0.0.1:${address.port}/v1`;
  process.env.HIERO_LLM_TOKENS = 'test-token';
  process.chdir(workDir);

  const runtime = new HieroRuntime(0);
  let events: CapturedEvent[] = [];

  try {
    await runtime.handleChat({ type: 'CHAT', request_id: 'r2', messages: [{ role: 'user', content: 'read secret' }] } as never);
    events = bufferedChatEvents(runtime, 'r2');
  } finally {
    await runtime.close();
    process.chdir(previousCwd);
    process.env.HIERO_LLM_ENDPOINT = previousEnv.endpoint;
    process.env.HIERO_LLM_TOKENS = previousEnv.tokens;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const toolEvent = events.find((event) => event.type === 'CHAT_TOOL');
  assert.ok(toolEvent, 'CHAT_TOOL event should be sent');
  assert.match(String(toolEvent.payload.result), /error/);
  assert.ok(events.some((event) => event.type === 'CHAT_REPLY'));
});
