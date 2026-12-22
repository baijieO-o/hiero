import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ApprovalBroker } from '../src/approval-broker.js';
import { OrganizationFileResource } from '../src/organization-file-resource.js';
import { OrganizationPolicy } from '../src/organization-policy.js';
import { OrganizationResources } from '../src/organization-resources.js';
import { OrganizationRun } from '../src/organization-run.js';

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'hiero-org-file-'));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test('an authorized task reads one real UTF-8 file but cannot write or request approval through its read-only adapter', async (t) => {
  const root = workspace(t);
  mkdirSync(join(root, 'docs'));
  const name = 'docs/guide.txt';
  const path = join(root, 'docs', 'guide.txt');
  writeFileSync(path, '\uFEFFcaf\u00e9\r\n');
  const policy = new OrganizationPolicy({ capabilities: ['read', 'write'], maxDepth: 0,
    roles: [{ ref: 'reader@1.0.0', capabilities: ['read', 'write'] }], seats: [{ id: 'reader', role: 'reader@1.0.0' }], relations: [] });
  const permissions = [{ operation: 'read', resource: name }, { operation: 'write', resource: name }] as const;
  const adapter = new OrganizationFileResource(root, name);
  const broker = new ApprovalBroker(() => assert.fail('The read-only adapter must never prompt.'));
  const resources = new OrganizationResources(permissions, new Map([['reader@1.0.0', permissions]]), adapter, broker, root);
  const run = new OrganizationRun(policy, 1, async (task) => {
    assert.ok(task.resources);
    const snapshot = task.resources.read(name);
    assert.throws(() => task.resources?.read('docs/GUIDE.txt'), /denied/);
    await assert.rejects(task.resources.write(name, 'replacement'), /read-only/);
    return snapshot.content;
  }, undefined, resources);
  assert.deepEqual(await run.start({ seat: 'reader', goal: 'Read guide', context: [], capabilities: ['read', 'write'], resources: permissions }, new Set(['read', 'write'])).done,
    { status: 'completed', result: '\uFEFFcaf\u00e9\r\n' });
  assert.equal(adapter.read(name).content, '\uFEFFcaf\u00e9\r\n');
  assert.deepEqual(broker.pendingRequests(), []);
});

test('the read version changes with content or replacement identity and rejects unsupported text', (t) => {
  const root = workspace(t);
  const path = join(root, 'a.txt');
  writeFileSync(path, 'first');
  const adapter = new OrganizationFileResource(root, 'a.txt');
  const first = adapter.read('a.txt');
  assert.deepEqual(adapter.read('a.txt'), first);
  writeFileSync(path, 'other');
  const second = adapter.read('a.txt');
  assert.notEqual(second.version, first.version);
  renameSync(path, join(root, 'old.txt'));
  writeFileSync(path, 'other');
  assert.notEqual(adapter.read('a.txt').version, second.version);
  writeFileSync(path, Buffer.from([0xc3, 0x28]));
  assert.throws(() => adapter.read('a.txt'), /not UTF-8/);
  writeFileSync(path, Buffer.alloc(200_001, 0x61));
  assert.throws(() => adapter.read('a.txt'), /size limit/);
});

test('the adapter refuses traversal, alternate resource names, directory links and hard links', (t) => {
  const root = workspace(t);
  const outside = workspace(t);
  const external = join(outside, 'private.txt');
  writeFileSync(external, 'outside');
  for (const name of ['../private.txt', '/private.txt', 'C:private.txt', 'dir\\private.txt', 'NUL.txt', 'a.txt:stream']) {
    assert.throws(() => new OrganizationFileResource(root, name), /workspace-relative/);
  }
  const junction = join(root, 'link');
  symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = new OrganizationFileResource(root, 'link/private.txt');
  assert.throws(() => linked.read('link/private.txt'), /Linked|different target/);
  assert.throws(() => linked.read('private.txt'), /does not match/);
  linkSync(external, join(root, 'hard.txt'));
  assert.throws(() => new OrganizationFileResource(root, 'hard.txt').read('hard.txt'), /without additional links/);
});
