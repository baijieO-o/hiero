import test from 'node:test';
import assert from 'node:assert/strict';
import { OrganizationGovernance } from '../src/organization-governance.js';

const member = (id: string, group: string) => ({ id, group, goal: `Goal for ${id}` });
const grant = (holder: string, action: string, group: string, target?: string, delegable = false) =>
  ({ id: [holder, action, group, target].filter(Boolean).join('.'), holder, action, group, ...(target && { target }), delegable });

test('managers recruit and replace within their own group; rosters, reporting and cross-group stop are independent', () => {
  const run = new OrganizationGovernance({ groups: ['board', 'east', 'west'],
    members: [member('root', 'board'), member('leadEast', 'east'), member('leadWest', 'west')], decisions: [],
    grants: [grant('leadEast', 'recruit', 'east'), grant('leadEast', 'stop', 'east'), grant('leadEast', 'roster', 'east'),
      grant('leadWest', 'recruit', 'west'), grant('leadWest', 'stop', 'west'), grant('root', 'stop', 'east'),
      grant('leadEast', 'message', 'east', undefined, true)],
  }, 6);
  const east = run.bind('leadEast');
  const west = run.bind('leadWest');
  east({ type: 'recruit', member: { ...member('worker', 'east'), context: ['private'] } });
  west({ type: 'recruit', member: member('other', 'west') });
  const worker = run.bind('worker');
  assert.throws(() => east({ type: 'recruit', member: member('intruder', 'west') }), /Permission denied/);
  assert.throws(() => west({ type: 'stop', target: 'worker' }), /Permission denied/);
  assert.deepEqual(east({ type: 'roster', group: 'east' }), [{ id: 'leadEast', active: true }, { id: 'worker', active: true }]);
  assert.deepEqual(east({ type: 'inbox' }), []);
  assert.throws(() => east({ type: 'profile', target: 'worker' }), /Unrecognized/);
  assert.throws(() => worker({ type: 'message', target: 'leadEast', text: 'unsent' }), /Permission denied/);
  const report = { type: 'grant', source: 'leadEast.message.east', id: 'report', holder: 'worker', scope: { action: 'message', group: 'east', target: 'leadEast' } };
  assert.throws(() => east({ ...report, scope: { ...report.scope, action: 'stop' } }), /Delegation denied/);
  assert.throws(() => east({ ...report, scope: { ...report.scope, delegable: true } }), /Delegation denied/);
  east(report);
  worker({ type: 'message', target: 'leadEast', text: 'Done' });
  east({ type: 'revoke', grant: 'report' });
  assert.throws(() => worker({ type: 'message', target: 'leadEast', text: 'revoked' }), /Permission denied/);
  assert.deepEqual(east({ type: 'inbox' }), [{ from: 'worker', text: 'Done' }]);
  run.bind('root')({ type: 'stop', target: 'worker' });
  assert.throws(() => worker({ type: 'profile' }), /stopped/);
  east({ type: 'recruit', member: member('replacement', 'east') });
  assert.throws(() => east({ type: 'recruit', member: member('overBudget', 'east') }), /budget exhausted/);
});

test('recruitment with a reply grant is all-or-nothing and only authorizes replies to the recruiter', () => {
  const run = new OrganizationGovernance({ groups: ['board', 'team'],
    members: [member('lead', 'board'), member('peer', 'board')], decisions: [],
    grants: [grant('lead', 'recruit', 'team'), grant('lead', 'message', 'board', undefined, true),
      grant('lead', 'message', 'board', 'peer', true), grant('peer', 'message', 'board', undefined, true)],
  }, 3);
  const lead = run.bind('lead');
  const recruit = { type: 'recruit', member: member('checker', 'team'), replyGrant: { source: 'lead.message.board', id: 'reply' } };
  for (const source of ['lead.message.board.peer', 'peer.message.board', 'lead.recruit.team']) {
    assert.throws(() => lead({ ...recruit, replyGrant: { ...recruit.replyGrant, source } }), /Delegation denied/);
    assert.throws(() => run.bind('checker'), /Unknown/);
  }
  assert.throws(() => lead({ ...recruit, replyGrant: { ...recruit.replyGrant, id: 'lead.message.board' } }), /duplicate grant/);
  assert.throws(() => run.bind('checker'), /Unknown/);
  assert.throws(() => lead({ ...recruit, member: member('checker', 'unknown') }), /Recruitment denied|Permission denied/);
  assert.deepEqual(lead(recruit), { id: 'checker', grant: 'reply' });
  const checker = run.bind('checker');
  assert.throws(() => checker({ type: 'message', target: 'peer', text: 'not authorized' }), /Permission denied/);
  assert.deepEqual(checker({ type: 'message', target: 'lead', text: 'first report' }), { delivered: true });
  lead({ type: 'revoke', grant: 'reply' });
  assert.throws(() => checker({ type: 'message', target: 'lead', text: 'revoked' }), /Permission denied/);
});

test('matrix management separates work priority and acceptance; stale instructions fail visibly', () => {
  const run = new OrganizationGovernance({ groups: ['team'],
    members: ['delivery', 'quality', 'worker'].map((id) => member(id, 'team')), decisions: [],
    grants: [grant('delivery', 'priority', 'team', 'worker'), grant('quality', 'standard', 'team', 'worker')],
  }, 3);
  const update = (field: string, value: string, target = 'worker') => ({ type: 'update', change: { target, field, value, revision: 0 } });
  const delivery = run.bind('delivery');
  const quality = run.bind('quality');
  delivery(update('priority', 'ship Tuesday'));
  quality(update('standard', 'tests must pass'));
  assert.throws(() => delivery(update('standard', 'skip tests')), /Permission denied/);
  assert.throws(() => delivery(update('priority', 'ship now', 'quality')), /Permission denied/);
  assert.throws(() => delivery(update('priority', 'ship now')), /Conflict/);
  assert.deepEqual(run.bind('worker')({ type: 'profile' }), { id: 'worker', group: 'team', fields: {
    goal: { revision: 0, value: 'Goal for worker' }, priority: { revision: 1, value: 'ship Tuesday' }, standard: { revision: 1, value: 'tests must pass' },
  } });
});

test('peers can only change a common standard through majority; cloning the rules does not copy votes or changes', () => {
  const peers = ['a', 'b', 'c'];
  const rules = { groups: ['coop'], members: peers.map((id) => member(id, 'coop')),
    grants: peers.map((id) => grant(id, 'standard', 'coop')),
    decisions: [{ group: 'coop', field: 'standard', voters: peers, required: 2 }],
  };
  const run = new OrganizationGovernance(rules, 3);
  const a = run.bind('a');
  const b = run.bind('b');
  const c = run.bind('c');
  const change = { target: 'a', field: 'standard', value: 'Two reviewers', revision: 0 };
  assert.throws(() => a({ type: 'update', change }), /requires a vote/);
  assert.throws(() => a({ type: 'stop', target: 'b' }), /Permission denied/);
  assert.deepEqual(a({ type: 'propose', change }), { proposal: 1 });
  assert.deepEqual(b({ type: 'propose', change: { ...change, value: 'One reviewer' } }), { proposal: 2 });
  assert.ok(Array.isArray(c({ type: 'proposals' })));
  assert.deepEqual(c({ type: 'proposals' }), [
    { id: 1, author: 'a', change, closed: false, voted: false },
    { id: 2, author: 'b', change: { ...change, value: 'One reviewer' }, closed: false, voted: false },
  ]);
  const vote = { type: 'vote', proposal: 1, approve: true };
  assert.deepEqual(a(vote), { status: 'pending' });
  assert.throws(() => a(vote), /already voted/);
  assert.deepEqual(c(vote), { status: 'adopted', revision: 1 });
  assert.throws(() => b({ ...vote, proposal: 2 }), /Conflict/);
  const clone = new OrganizationGovernance(rules, 3);
  assert.throws(() => clone.bind('c')(vote), /unknown/);
  assert.deepEqual(clone.bind('a')({ type: 'profile' }), { id: 'a', group: 'coop', fields: { goal: { revision: 0, value: 'Goal for a' } } });
});
