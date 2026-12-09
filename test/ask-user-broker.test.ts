import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AskUserBroker } from '../src/ask-user-broker.js';

test('AskUserBroker resolves submitted and declined answers, ignores unknown or duplicate ids', async () => {
  const seen: string[] = [];
  const broker = new AskUserBroker((request) => seen.push(request.ask_id));
  const first = broker.ask('pick one', [{ key: 'choice', type: 'enum', title: 'Choice', options: [{ value: 'a', label: 'A' }] }]);
  const second = broker.ask('confirm?', [{ key: 'ok', type: 'boolean', title: 'OK' }]);
  assert.equal(broker.respond('missing', { status: 'declined' }), false);
  assert.equal(broker.respond(seen[0]!, { status: 'submitted', values: { choice: 'a' } }), true);
  assert.equal(broker.respond(seen[0]!, { status: 'declined' }), false);
  assert.deepEqual(await first, { status: 'submitted', values: { choice: 'a' } });
  assert.equal(broker.respond(seen[1]!, { status: 'declined' }), true);
  assert.deepEqual(await second, { status: 'declined' });
});

test('AskUserBroker treats a timeout as cancelled', async () => {
  const broker = new AskUserBroker(() => undefined, 5);
  assert.deepEqual(await broker.ask('wait', [{ key: 'n', type: 'number', title: 'N' }]), { status: 'cancelled' });
});

test('cancelling a run invalidates only its own pending question', async () => {
  const settled: string[] = [];
  const broker = new AskUserBroker(() => undefined, 120_000, (id) => settled.push(id));
  const a = new AbortController();
  const b = new AbortController();
  const first = broker.ask('A', [], { request_id: 'a', workspace: 'wa', signal: a.signal });
  const second = broker.ask('B', [], { request_id: 'b', workspace: 'wb', signal: b.signal });
  const pending = broker.pendingRequests();
  assert.equal(pending[0]?.workspace, 'wa');
  assert.equal(pending[0]?.deadline, broker.pendingRequests()[0]?.deadline);
  a.abort();
  assert.deepEqual(await first, { status: 'cancelled' });
  assert.deepEqual(settled, [pending[0]!.ask_id]);
  assert.equal(broker.respond(pending[0]!.ask_id, { status: 'submitted', values: {} }), false);
  assert.equal(broker.pendingRequests()[0]?.request_id, 'b');
  broker.respond(pending[1]!.ask_id, { status: 'declined' });
  assert.deepEqual(await second, { status: 'declined' });
});
