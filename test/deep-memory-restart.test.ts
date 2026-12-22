import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import type { RuntimeEvent, RuntimeSnapshotEvent } from '../src/runtime-server.js';

test('an approved model memory survives a backend restart and reaches a new chat', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-memory-restart-'));
  const workspace = join(root, 'workspace');
  const profile = join(root, 'profile');
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([mkdir(workspace), mkdir(profile)]);

  const fact = 'The lantern project uses the violet compass.';
  const rememberPrompt = `Remember this project fact: ${fact}`;
  const recallPrompt = 'Which compass does the lantern project use?';
  const remembered = 'Project fact saved.';
  let savedId: string | undefined;
  let fixtureError: unknown;
  let calls = 0;
  const model = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: string; tool_call_id?: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      assert.equal(request.url, '/v1/chat/completions');
      const turn = calls++;
      assert.ok(turn < 4, 'Unexpected model request');
      assert.deepEqual(messages.filter(({ role }) => role === 'user').map(({ content }) => content), [turn < 2 ? rememberPrompt : recallPrompt]);
      const write = turn < 2;
      const name = write ? 'memory_remember' : 'memory_recall';
      if (!write) {
        assert.ok(messages.some(({ role, content }) => role === 'system' && content.includes(`Relevant long-term memory:\n- [项目] ${fact}`)));
      }
      let message;
      if (turn % 2 === 0) {
        assert.ok(tools?.some((tool) => tool.function.name === name), `${name} was not offered`);
        const args = write ? { scope: 'project', content: fact } : { query: 'lantern project compass' };
        message = { role: 'assistant', content: '', tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
      } else {
        const result = messages.find(({ role, tool_call_id }) => role === 'tool' && tool_call_id === name);
        assert.ok(result, `Model did not receive the ${name} result`);
        const data = JSON.parse(result.content);
        if (write) {
          assert.equal(data.ok, true);
          assert.equal(data.source, 'user');
          assert.ok(typeof data.id === 'string' && data.id);
          savedId = data.id;
          message = { role: 'assistant', content: remembered };
        } else {
          assert.equal(data.hits.length, 1);
          const [hit] = data.hits;
          assert.ok(savedId);
          assert.deepEqual([hit.id, hit.scope, hit.source, hit.content], [savedId, 'project', 'user', fact]);
          message = { role: 'assistant', content: hit.content };
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'fixture', choices: [{ message }] }));
    } catch (cause) {
      fixtureError = cause;
      response.writeHead(500).end('Fixture request failed');
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(async () => {
    const closed = once(model, 'close');
    model.close();
    model.closeAllConnections();
    await closed;
  });
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIERO_'))),
    HOME: profile, USERPROFILE: profile, HIERO_WS_PORT: '0', HIERO_UI_PORT: '0',
    HIERO_LLM_ENDPOINT: `http://127.0.0.1:${address.port}/v1`, HIERO_LLM_MODEL: 'fixture', HIERO_LLM_TOKENS: '',
  };

  async function chat(requestId: string, prompt: string, expectedReply: string, approveWrite = false) {
    const child = spawn(process.execPath, [entry, '--no-open'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let output = '';
    let errors = '';
    let socket: WebSocket | undefined;
    child.stderr.on('data', (chunk: Buffer) => { errors += chunk; });
    try {
      let port: string | undefined;
      for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(5000) })) {
        output += String(chunk);
        port = /Hiero runtime listening on ws:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(output)?.[1];
        if (port) break;
      }
      assert.ok(port, 'Runtime exited before advertising its port');
      socket = new WebSocket(`ws://127.0.0.1:${port}`, { handshakeTimeout: 5000 });
      let approved = false;
      for await (const [raw] of on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(8000) })) {
        const event = JSON.parse(String(raw)) as RuntimeEvent | RuntimeSnapshotEvent;
        if (event.type === 'SNAPSHOT') {
          socket.send(JSON.stringify({ type: 'chat', request_id: requestId, conversation_id: requestId, messages: [{ role: 'user', content: prompt }], permission: 'standard' }));
        } else if (event.type === 'APPROVAL_REQUIRED') {
          assert.ok(approveWrite && !approved, 'Unexpected approval request');
          assert.equal(event.payload.request_id, requestId);
          assert.equal(event.payload.tool_name, 'memory_remember');
          assert.equal(calls, 1, 'Write result reached the model before approval');
          socket.send(JSON.stringify({ type: 'approval_response', payload: { approval_id: event.payload.approval_id, approved: true } }));
          approved = true;
        } else if (event.type === 'CHAT_ERROR') {
          assert.fail(`${event.payload.code}: ${event.payload.message}`);
        } else if (event.type === 'CHAT_REPLY') {
          assert.equal(event.payload.request_id, requestId);
          assert.equal(event.payload.content, expectedReply);
          assert.equal(approved, approveWrite);
          return;
        }
      }
      assert.fail('Socket closed before the final reply');
    } catch (cause) {
      throw fixtureError ?? new Error(`Chat ${requestId} failed:\n${output}\n${errors}`, { cause });
    } finally {
      socket?.terminate();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }

  await chat('remember', rememberPrompt, remembered, true);
  await chat('recall', recallPrompt, fact);
  assert.equal(calls, 4);
});
