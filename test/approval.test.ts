import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { z } from 'zod';
import { ApprovalBroker } from '../src/approval-broker.js';
import { RunResourceLeases, ToolGateway } from '../src/tool-gateway.js';

test('run leases queue dependent operations and isolate cancellation', async () => {
  const leases = new RunResourceLeases();
  const a = new AbortController();
  const b = new AbortController();
  const c = new AbortController();
  await leases.acquire('browser', 'a', a.signal);
  await leases.acquire('browser', 'a', a.signal);
  let acquired = false;
  const waiting = leases.acquire('browser', 'b', b.signal).then(() => { acquired = true; });
  const cancelled = assert.rejects(leases.acquire('browser', 'c', c.signal), /cancelled/);
  c.abort();
  await cancelled;
  await Promise.resolve();
  assert.equal(acquired, false);
  leases.release('c');
  await Promise.resolve();
  assert.equal(acquired, false);
  leases.release('a');
  await waiting;
  assert.equal(acquired, true);
  leases.release('b');
});

test('workspace writes require approval in standard mode when configured as a breakpoint', async () => {
  const gateway = new ToolGateway();
  let ran = 0;
  gateway.register({
    name: 'write_file', irreversible: true, effect: 'workspace', inputSchema: z.object({ path: z.string() }),
    execute: async () => { ran += 1; return 'written'; },
  } as never);
  gateway.setBreakpoints(['write_file']);
  await assert.rejects(() => gateway.execute('write_file', { path: 'a' }, 'i', 'standard'), /GOV-001/);
  gateway.setApprover(async () => ({ approved: true }));
  assert.equal((await gateway.execute('write_file', { path: 'a' }, 'i', 'standard')).result, 'written');
  assert.equal(ran, 1);
});

test('ApprovalBroker resolves approve and deny, ignores unknown or duplicate ids', async () => {
  const seen: string[] = [];
  const broker = new ApprovalBroker((request) => seen.push(request.approval_id));
  const first = broker.request('term_exec', 'run', {});
  const second = broker.request('term_exec', 'run', {});
  assert.equal(broker.respond('missing', true), false);
  assert.equal(broker.respond(seen[0]!, true), true);
  assert.equal(broker.respond(seen[0]!, false), false);
  assert.deepEqual(await first, { approved: true });
  assert.equal(broker.respond(seen[1]!, false), true);
  assert.deepEqual(await second, { approved: false });
  assert.equal(broker.pendingRequests().length, 0);
});

test('ApprovalBroker auto-denies after timeout and marks it as timed out', async () => {
  const broker = new ApprovalBroker(() => undefined, 5);
  assert.deepEqual(await broker.request('term_exec', 'run', {}), { approved: false, timed_out: true });
});

test('ApprovalBroker preserves ownership and deadline when synchronizing pending approvals', async () => {
  const settled: string[] = [];
  const broker = new ApprovalBroker(() => undefined, 120_000, (id) => settled.push(id));
  const a = new AbortController();
  const b = new AbortController();
  const first = broker.request('write_file', 'A', {}, { request_id: 'run-a', conversation_id: 'a', workspace: 'workspace-a', signal: a.signal });
  const second = broker.request('write_file', 'B', {}, { request_id: 'run-b', conversation_id: 'b', workspace: 'workspace-b', signal: b.signal });
  const pending = broker.pendingRequests();
  assert.equal(pending[0]?.request_id, 'run-a');
  assert.equal(pending[0]?.workspace, 'workspace-a');
  assert.equal(broker.pendingRequests()[0]?.deadline, pending[0]?.deadline);
  a.abort();
  assert.deepEqual(await first, { approved: false, cancelled: true });
  assert.deepEqual(settled, [pending[0]!.approval_id]);
  assert.equal(broker.respond(pending[0]!.approval_id, true), false);
  assert.equal(broker.pendingRequests()[0]?.conversation_id, 'b');
  broker.respond(pending[1]!.approval_id, true);
  assert.deepEqual(await second, { approved: true });
  assert.equal(broker.pendingRequests().length, 0);
});

test('ApprovalBroker never publishes an approval for an already cancelled run', async () => {
  const controller = new AbortController();
  controller.abort();
  const broker = new ApprovalBroker(() => assert.fail('cancelled approval was published'));
  assert.deepEqual(await broker.request('write_file', 'A', {}, { request_id: 'a', workspace: 'w', signal: controller.signal }), { approved: false, cancelled: true });
  assert.equal(broker.pendingRequests().length, 0);
});

test('ToolGateway says when an approval timed out instead of a generic denial', async () => {
  const gateway = new ToolGateway();
  gateway.setApprover(async () => ({ approved: false, timed_out: true }));
  gateway.register({
    name: 'write_file', irreversible: true, inputSchema: z.object({ path: z.string() }),
    execute: async () => 'written',
  });

  await assert.rejects(gateway.execute('write_file', { path: 'a' }, 'intent', 'standard'), /审批已超时/);
});

test('ToolGateway reports cancellation separately from operator denial', async () => {
  const gateway = new ToolGateway();
  gateway.setApprover(async () => ({ approved: false, cancelled: true }));
  gateway.register({ name: 'write_file', irreversible: true, inputSchema: z.object({}), execute: () => assert.fail('cancelled tool ran') });
  await assert.rejects(gateway.execute('write_file', {}, 'intent', 'standard'), /GOV-005/);
});

test('ToolGateway reports a no-op review as no-change, not as an approval failure', async () => {
  const gateway = new ToolGateway();
  gateway.setApprover(async () => ({ approved: true, accepted_hunks: [] }));
  gateway.register({
    name: 'edit_file', irreversible: true, inputSchema: z.object({ path: z.string() }),
    review: async () => ({ hunkIds: [0], preview: 'x', apply: () => null }),
    execute: async () => 'edited',
  } as never);
  await assert.rejects(gateway.execute('edit_file', { path: 'a' }, 'intent', 'auto'), (error: unknown) => {
    assert.match(String(error), /GOV-004/);
    assert.doesNotMatch(String(error), /GOV-001/);
    return true;
  });
});

test('ToolGateway waits for approver on irreversible tools and enforces denial', async () => {
  const gateway = new ToolGateway();
  let ran = 0;
  gateway.register({
    name: 'write_file', irreversible: true, inputSchema: z.object({ path: z.string() }),
    execute: async () => { ran += 1; return 'written'; },
  } as never);
  await assert.rejects(() => gateway.execute('write_file', { path: 'a' }, 'i', 'standard'), /GOV-001/);
  gateway.setApprover(async () => ({ approved: true }));
  assert.equal((await gateway.execute('write_file', { path: 'a' }, 'i', 'standard')).result, 'written');
  gateway.setApprover(async () => ({ approved: false }));
  await assert.rejects(() => gateway.execute('write_file', { path: 'a' }, 'i', 'standard'), /GOV-001/);
  assert.equal(ran, 1);
});

