import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { z } from 'zod';
import { ApprovalBroker } from '../src/approval-broker.js';
import { ToolGateway } from '../src/tool-gateway.js';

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

test('ToolGateway says when an approval timed out instead of a generic denial', async () => {
  const gateway = new ToolGateway();
  gateway.setApprover(async () => ({ approved: false, timed_out: true }));
  gateway.register({
    name: 'write_file', irreversible: true, inputSchema: z.object({ path: z.string() }),
    execute: async () => 'written',
  });
  await assert.rejects(gateway.execute('write_file', { path: 'a' }, 'intent', 'standard'), /审批已超时/);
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

