import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { checkOrganization } from '../src/organization-check.js';
import { MAX_ORGANIZATION_JSON_BYTES, type OrganizationCheckAction, type OrganizationCheckReply } from '../src/organization-check-protocol.js';
import { RuntimeWebSocketServer } from '../src/runtime-server.js';
import { AgentStateMachine } from '../src/state-machine.js';

test('organization workbench validates without running and returns private offline evidence', { timeout: 10_000 }, async () => {
  const server = new RuntimeWebSocketServer(new AgentStateMachine(), 0);
  const forwarded: unknown[] = [];
  server.onMessage((message) => { forwarded.push(message); });
  const clients: WebSocket[] = [];
  const socketUrl = `ws://127.0.0.1:${await server.listeningPort()}`;
  try {
    const observer = new WebSocket(socketUrl);
    clients.push(observer);
    const observed = on(observer, 'message', { signal: AbortSignal.timeout(8000) });
    await once(observer, 'open');
    const socket = new WebSocket(socketUrl);
    clients.push(socket);
    const received = on(socket, 'message', { signal: AbortSignal.timeout(8000) });
    await once(socket, 'open');
    let serial = 0;
    const send = async (action: OrganizationCheckAction, json: string): Promise<OrganizationCheckReply> => {
      const request_id = String(++serial);
      socket.send(JSON.stringify({ type: 'organization_check', request_id, action, json }));
      for (;;) {
        const { done, value } = await received.next();
        if (done) throw new Error('Missing organization reply');
        const message = JSON.parse(String(value[0]));
        if (message.type !== 'ORGANIZATION_CHECK_RESULT') continue;
        assert.equal(message.payload.request_id, request_id);
        return message.payload;
      }
    };
    const seats = [
      { id: 'desk', job: 'coordinate' },
      { id: 'writer', job: 'author', parent: 'desk', dynamic: true },
      { id: 'counter', job: 'extract', parent: 'writer' },
      { id: 'quality', job: 'coordinate', parent: 'desk' },
      { id: 'checker', job: 'review', parent: 'quality' },
    ];
    const input = JSON.stringify({ seats });
    assert.deepEqual(await send('validate', input), { request_id: '1', action: 'validate', seat_count: 5 });
    const malformed = await send('validate', '{');
    assert.ok('error' in malformed);
    const oversized = await send('validate', '界'.repeat(Math.floor(MAX_ORGANIZATION_JSON_BYTES / 3) + 1));
    assert.ok('error' in oversized && oversized.error.includes('16 KiB'));
    const changed = JSON.stringify({ seats: seats.map((seat) => seat.id === 'checker' ? { ...seat, parent: 'missing' } : seat) });
    for (const action of ['validate', 'run'] as const) {
      const rejected = await send(action, changed);
      assert.ok('error' in rejected && rejected.error.includes('Invalid parent for seat: checker'));
    }
    const reply = await send('run', input);
    assert.ok('action' in reply && reply.action === 'run');
    const { result } = reply;
    const reference = await checkOrganization({ seats });
    const topology = (run: typeof result) => run.tasks.map(({ seat, parentId, status }) => ({
      seat: seat.replace(/^dynamic\..+$/, 'dynamic'),
      parent: run.tasks.find(({ id }) => id === parentId)?.seat.replace(/^dynamic\..+$/, 'dynamic'),
      status,
    }));
    assert.deepEqual(topology(result), topology(reference));
    const [handoff] = result.handoffs;
    const [submission] = result.submissions;
    assert.ok(handoff && submission);
    assert.equal(result.tasks.find(({ id }) => id === handoff.reviewerId)?.seat, 'checker');
    assert.equal(handoff.review?.verdict, 'approve');
    assert.equal(submission.text, reference.submissions[0]?.text);
    assert.equal(submission.versionId, handoff.id);
    assert.deepEqual(submission.reviewIds, [handoff.id]);
    observer.send(JSON.stringify({ type: 'RESUME', payload: { since: 0 } }));
    observer.send(JSON.stringify({ type: 'SNAPSHOT_REQUEST' }));
    for (let snapshots = 0; snapshots < 2;) {
      const { done, value } = await observed.next();
      if (done) throw new Error('Missing observer snapshot');
      const message = JSON.parse(String(value[0]));
      assert.notEqual(message.type, 'ORGANIZATION_CHECK_RESULT');
      if (message.type === 'SNAPSHOT') snapshots++;
    }
    assert.deepEqual(forwarded, [{ type: 'RESUME', payload: { since: 0 } }, { type: 'SNAPSHOT_REQUEST' }]);
    await received.return?.();
    await observed.return?.();
  } finally {
    for (const client of clients) client.terminate();
    await server.close();
  }
});
