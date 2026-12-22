import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrganizationPolicy } from '../src/organization-policy.js';

const names = ['read', 'edit', 'notes', 'review', 'shell', 'network'];
const config = {
  capabilities: ['read', 'edit', 'notes', 'review', 'shell'],
  maxDepth: 2,
  roles: [
    { ref: 'convener@1.0.0', capabilities: names },
    { ref: 'member@1.0.0', capabilities: names },
  ],
  seats: [
    { id: 'root', role: 'convener@1.0.0' },
    { id: 'north', role: 'member@1.0.0' },
    { id: 'south', role: 'member@1.0.0' },
    { id: 'temporary', role: 'member@1.0.0' },
  ],
  relations: [
    { from: 'root', to: 'north', kind: 'spawn' },
    { from: 'root', to: 'south', kind: 'spawn' },
    { from: 'north', to: 'temporary', kind: 'spawn' },
    { from: 'temporary', to: 'north', kind: 'spawn' },
    { from: 'north', to: 'south', kind: 'review' },
    { from: 'south', to: 'north', kind: 'review' },
  ],
};

test('caller-defined seats reuse roles without inheriting one another’s relations', () => {
  const policy = new OrganizationPolicy(config);
  const ceiling = new Set(names);
  const root = policy.authorizeRoot('root', ceiling, ceiling);
  const north = policy.decideSpawn(root, 'north', ceiling, ceiling);
  const south = policy.decideSpawn(root, 'south', ceiling, ceiling);
  assert.ok(north.allowed && south.allowed);
  assert.equal(north.grant.role, south.grant.role);
  assert.ok(policy.hasRelation('north', 'south', 'review') && policy.hasRelation('south', 'north', 'review'));
  assert.deepEqual(policy.decideSpawn(north.grant, 'south', ceiling, ceiling), { allowed: false, reason: 'missing-spawn-relation' });
  assert.deepEqual(policy.decideSpawn(south.grant, 'temporary', ceiling, ceiling), { allowed: false, reason: 'missing-spawn-relation' });
});

test('delegation intersects every ceiling, and cyclic spawn relationships are depth bounded', () => {
  const policy = new OrganizationPolicy({ ...config, roles: [config.roles[0], { ref: 'member@1.0.0', capabilities: ['read', 'edit', 'notes', 'shell'] }] });
  const all = new Set(names);
  const root = policy.authorizeRoot('root', new Set(['read', 'edit', 'notes', 'review', 'network']), all);
  assert.deepEqual(root.capabilities, ['read', 'edit', 'notes', 'review']);
  const north = policy.decideSpawn(root, 'north', new Set(['read', 'edit', 'review', 'shell']), new Set(['read', 'notes', 'review', 'shell']));
  assert.ok(north.allowed);
  assert.deepEqual(north.grant.capabilities, ['read']);
  const temporary = policy.decideSpawn(north.grant, 'temporary', all, all);
  assert.ok(temporary.allowed);
  assert.deepEqual(temporary.grant.capabilities, ['read']);
  assert.deepEqual(policy.decideSpawn(temporary.grant, 'north', all, all), { allowed: false, reason: 'depth-limit' });
  assert.deepEqual(policy.decideSpawn({ ...north.grant, capabilities: names }, 'temporary', all, all), { allowed: false, reason: 'invalid-parent-grant' });
  const another = new OrganizationPolicy(config);
  assert.deepEqual(another.decideSpawn(north.grant, 'temporary', all, all), { allowed: false, reason: 'invalid-parent-grant' });
});

test('invalid contracts and dangling relations fail at load time', () => {
  assert.throws(() => new OrganizationPolicy({ ...config, roles: [...config.roles, config.roles[0]] }), /Duplicate role contract/);
  assert.throws(() => new OrganizationPolicy({ ...config, seats: [{ id: 'root', role: 'convener@2.0.0' }] }), /Unknown role contract/);
  assert.throws(() => new OrganizationPolicy({ ...config, relations: [{ from: 'root', to: 'absent', kind: 'spawn' }] }), /Unknown seat/);
  assert.throws(() => new OrganizationPolicy({ ...config, relations: [{ from: 'root', to: 'north', kind: 'grant' }] }), /kind/);
});

test('submit relations require distinct non-author seats reachable by review relations', () => {
  const submit = { from: 'north', to: 'root', kind: 'submit' };
  for (const requiredReviewers of [['south', 'south'], ['north'], ['temporary']]) {
    assert.throws(() => new OrganizationPolicy({ ...config, relations: [...config.relations, { ...submit, requiredReviewers }] }), /Invalid required review seats/);
  }
  assert.throws(() => new OrganizationPolicy({ ...config, relations: [...config.relations, submit] }), /requiredReviewers/);
});
