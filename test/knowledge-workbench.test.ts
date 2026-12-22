import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { KnowledgeAction, KnowledgeResult } from '../src/knowledge-protocol.js';
import { RuntimeWebSocketServer } from '../src/runtime-server.js';
import { AgentStateMachine } from '../src/state-machine.js';

test('knowledge WebSocket returns private replies and rejects stale writes and citations', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-knowledge-wire-'));
  const cwd = process.cwd();
  const envName = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const home = process.env[envName];
  process.env[envName] = root;
  process.chdir(root);
  const server = new RuntimeWebSocketServer(new AgentStateMachine(), 0);
  const forwarded: unknown[] = [];
  server.onMessage((message) => { forwarded.push(message); });
  const clients: WebSocket[] = [];
  try {
    const url = `ws://127.0.0.1:${await server.listeningPort()}`;
    const observer = new WebSocket(url);
    clients.push(observer);
    await once(observer, 'open');
    const socket = new WebSocket(url);
    clients.push(socket);
    const received = on(socket, 'message', { signal: AbortSignal.timeout(8000) });
    const leaked: unknown[] = [];
    observer.on('message', (raw) => {
      const event = JSON.parse(String(raw));
      if (event.type === 'KNOWLEDGE_RESULT') leaked.push(event);
    });
    await once(socket, 'open');
    let serial = 0;
    const send = async (action: KnowledgeAction): Promise<KnowledgeResult> => {
      const request_id = String(++serial);
      socket.send(JSON.stringify({ type: 'knowledge', request_id, ...action }));
      for (;;) {
        const { done, value } = await received.next();
        if (done) throw new Error('Missing knowledge reply');
        const event = JSON.parse(String(value[0]));
        if (event.type !== 'KNOWLEDGE_RESULT') continue;
        assert.equal(event.payload.request_id, request_id);
        return event.payload;
      }
    };
    const name = 'manual.md';
    const encode = (value: string) => Buffer.from(value).toString('base64');
    assert.ok('error' in await send({ action: 'import', name, base64: 'invalid!base64' }));
    const imported = await send({ action: 'import', name, base64: encode('# Manual\r\n存档迁移\r\n') });
    assert.ok('documents' in imported && imported.documents[0]);
    const { id, version } = imported.documents[0];
    const found = await send({ action: 'search', query: '存档迁移' });
    assert.ok('hits' in found && found.hits[0]?.start_line === 2);
    const citation = { action: 'read' as const, id, version, start_line: 2, end_line: 2 };
    const read = await send(citation);
    assert.ok('text' in read && read.text === '存档迁移\r\n');
    const replace = { action: 'replace' as const, id, version, name, base64: encode('Backup now') };
    const replaced = await send(replace);
    assert.ok('documents' in replaced && replaced.documents[0]?.version === version + 1);
    assert.ok('error' in await send(replace));
    assert.ok('error' in await send(citation));
    assert.ok('error' in await send({ action: 'remove', id, version }));
    const removed = await send({ action: 'remove', id, version: version + 1 });
    assert.ok('documents' in removed);
    assert.deepEqual(removed.documents, []);
    assert.deepEqual(leaked, []);
    assert.deepEqual(forwarded, []);
    await received.return?.();
  } finally {
    for (const client of clients) client.terminate();
    await server.close();
    process.chdir(cwd);
    if (home === undefined) delete process.env[envName];
    else process.env[envName] = home;
    await rm(root, { recursive: true, force: true });
  }
});
