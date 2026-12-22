import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApprovalBroker, type ApprovalRequest } from '../src/approval-broker.js';
import { OrganizationPolicy } from '../src/organization-policy.js';
import { OrganizationResources, type OrganizationResourcePermission } from '../src/organization-resources.js';
import { OrganizationRun, type OrganizationTaskInput } from '../src/organization-run.js';

const operations = ['read', 'write'] as const;
const readA = { operation: 'read', resource: 'a' } as const;
const writeA = { operation: 'write', resource: 'a' } as const;
const readB = { operation: 'read', resource: 'b' } as const;
const readC = { operation: 'read', resource: 'c' } as const;
const policy = new OrganizationPolicy({
  capabilities: operations, maxDepth: 1,
  roles: [{ ref: 'one@1.0.0', capabilities: operations }, { ref: 'two@1.0.0', capabilities: operations }],
  seats: [{ id: 'first', role: 'one@1.0.0' }, { id: 'second', role: 'two@1.0.0' }],
  relations: [{ from: 'first', to: 'second', kind: 'spawn' }],
});
const input = (seat: string, resources: readonly OrganizationResourcePermission[]): OrganizationTaskInput => ({
  seat, goal: 'Verify resources', context: [], capabilities: operations, resources,
});

function fixture(notify: (request: ApprovalRequest) => void, timeoutMs?: number) {
  const broker = new ApprovalBroker(notify, timeoutMs);
  const data = new Map([['a', { version: '1', content: 'original' }], ['b', { version: '1', content: 'other' }]]);
  const reads: string[] = [];
  const resources = new OrganizationResources([readA, writeA, readB], new Map([
    ['one@1.0.0', [readA, writeA, readC]], ['two@1.0.0', [readA, readB]],
  ]), {
    read(resource) {
      reads.push(resource);
      const state = data.get(resource);
      if (!state) throw new Error('Unknown resource');
      return state;
    },
    replace(resource, version, content) {
      if (data.get(resource)?.version !== version) return false;
      data.set(resource, { version: String(Number(version) + 1), content });
      return true;
    },
  }, broker, 'offline');
  return { broker, data, reads, resources };
}

test('resource scopes deny before accessing the adapter or requesting approval, including for children', async () => {
  const requests: ApprovalRequest[] = [];
  const { resources, reads } = fixture((request) => requests.push(request));
  let emptyChild = true;
  const run = new OrganizationRun(policy, 3, async (task) => {
    const access = task.resources;
    assert.ok(access);
    if (task.seat === 'first') {
      assert.throws(() => access.read('b'), /denied/);
      assert.throws(() => access.read('c'), /denied/);
      assert.equal((await task.spawn(input('second', [])).done).status, 'completed');
      assert.equal((await task.spawn(input('second', [readA, writeA, readB])).done).status, 'completed');
    } else {
      if (emptyChild) {
        assert.throws(() => access.read('a'), /denied/);
        emptyChild = false;
      } else {
        assert.equal(access.read('a').content, 'original');
      }
      assert.throws(() => access.read('b'), /denied/);
      await assert.rejects(access.write('a', 'unauthorized'), /denied/);
    }
    return 'checked';
  }, undefined, resources);
  assert.deepEqual(await run.start(input('first', [readA, writeA, readB, readC]), new Set(operations)).done, { status: 'completed', result: 'checked' });
  assert.deepEqual(reads, ['a']);
  assert.deepEqual(requests, []);
});

test('approved writes are bound to content and version, and stale or partial approvals cannot commit', async () => {
  const { broker, resources, data } = fixture((request) => {
    if (request.input && typeof request.input === 'object' && 'content' in request.input) {
      if (request.input.content === 'timeout') return;
      if (request.input.content === 'stale') data.set('a', { version: '3', content: 'new baseline' });
      broker.respond(request.approval_id, request.input.content !== 'rejected', request.input.content === 'partial' ? [1] : undefined);
    }
  }, 20);
  const run = new OrganizationRun(policy, 1, async (task) => {
    assert.ok(task.resources);
    await task.resources.write('a', 'approved');
    assert.deepEqual(data.get('a'), { version: '2', content: 'approved' });
    await assert.rejects(task.resources.write('a', 'rejected'), /not approved in full/);
    await assert.rejects(task.resources.write('a', 'partial'), /not approved in full/);
    await assert.rejects(task.resources.write('a', 'timeout'), /timed out/);
    assert.deepEqual(data.get('a'), { version: '2', content: 'approved' });
    await assert.rejects(task.resources.write('a', 'stale'), /changed after proposal/);
    return 'checked';
  }, undefined, resources);
  assert.deepEqual(await run.start(input('first', [writeA]), new Set(operations)).done, { status: 'completed', result: 'checked' });
  assert.deepEqual(data.get('a'), { version: '3', content: 'new baseline' });
});

test('a task that is cancelled or returns with a pending approval cannot commit later', async () => {
  for (const cancel of [true, false]) {
    let requestId = '';
    let write: Promise<void> | undefined;
    const { broker, resources, data } = fixture((request) => { requestId = request.approval_id; }, 100);
    const run = new OrganizationRun(policy, 1, async (task) => {
      assert.ok(task.resources);
      write = task.resources.write('a', 'late');
      const rejected = assert.rejects(write, /access ended/);
      if (cancel) {
        assert.equal(broker.respond(requestId, true), true);
        run.cancel(task.id);
        await rejected;
      } else {
        return 'returned';
      }
      return 'cancelled';
    }, undefined, resources);
    const result = await run.start(input('first', [writeA]), new Set(operations)).done;
    assert.equal(result.status, cancel ? 'cancelled' : 'completed');
    assert.ok(write);
    await assert.rejects(write, /access ended/);
    assert.ok(requestId);
    assert.equal(broker.respond(requestId, true), false);
    assert.deepEqual(data.get('a'), { version: '1', content: 'original' });
  }
});
