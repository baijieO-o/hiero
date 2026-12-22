import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OrganizationPolicy } from '../src/organization-policy.js';
import { checkOrganization } from '../src/organization-check.js';
import { OrganizationRun, type OrganizationTaskInput } from '../src/organization-run.js';
import { OrganizationTaskStore } from '../src/organization-task-store.js';

const policy = new OrganizationPolicy({
  capabilities: ['read', 'edit'],
  maxDepth: 2,
  roles: [{ ref: 'member@1.0.0', capabilities: ['read', 'edit'] }],
  seats: ['root', 'worker', 'helper', 'peer'].map((id) => ({ id, role: 'member@1.0.0' })),
  relations: [
    { from: 'root', to: 'worker', kind: 'spawn' },
    { from: 'root', to: 'peer', kind: 'spawn' },
    { from: 'worker', to: 'helper', kind: 'spawn' },
    { from: 'worker', to: 'peer', kind: 'review' },
  ],
});
const read = new Set(['read']);
const input = (seat: string, context: readonly string[] = []): OrganizationTaskInput => ({ seat, goal: `Run ${seat}`, context, capabilities: ['read', 'edit'] });

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

test('descendants receive only explicit copied context and share the total task budget', async () => {
  const run = new OrganizationRun(policy, 3, async (task) => {
    assert.deepEqual(task.capabilities, ['read']);
    if (task.seat === 'root') {
      assert.deepEqual(task.context, ['root-only']);
      const context = ['selected evidence'];
      const worker = task.spawn(input('worker', context));
      context.push('not supplied');
      assert.deepEqual(await worker.done, { status: 'completed', result: 'worker' });
      assert.throws(() => task.spawn(input('peer')), /budget exhausted/);
    } else if (task.seat === 'worker') {
      assert.deepEqual(task.context, ['selected evidence']);
      assert.throws(() => task.spawn(input('peer')), /missing-spawn-relation/);
      assert.deepEqual(await task.spawn(input('helper')).done, { status: 'completed', result: 'helper' });
    } else {
      assert.deepEqual(task.context, []);
    }
    return task.seat;
  });
  const root = run.start(input('root', ['root-only']), read);
  assert.deepEqual(await root.done, { status: 'completed', result: 'root' });
  const [first, child, grandchild] = run.snapshot();
  assert.equal(first?.id, root.id);
  assert.equal(child?.parentId, root.id);
  assert.equal(grandchild?.parentId, child?.id);
  assert.equal(run.snapshot().length, 3);
});

test('cancellation settles the entire subtree before notifying executors and ignores late results', async () => {
  const ready = latch();
  const release = latch();
  const bodiesReturned = latch();
  const aborted: string[] = [];
  let returned = 0;
  const run = new OrganizationRun(policy, 3, async (task) => {
    task.signal.addEventListener('abort', () => {
      aborted.push(task.seat);
      assert.ok(run.snapshot().every(({ status }) => status === 'cancelled'));
      assert.throws(() => task.spawn(input('helper')), /settled task/);
    });
    if (task.seat === 'root') await task.spawn(input('worker')).done;
    if (task.seat === 'worker') await task.spawn(input('helper')).done;
    if (task.seat === 'helper') ready.resolve();
    await release.promise;
    if (++returned === 3) bodiesReturned.resolve();
    return 'late result';
  });
  const root = run.start(input('root'), read);
  await ready.promise;
  assert.equal(run.cancel(root.id), true);
  assert.equal((await root.done).status, 'cancelled');
  assert.deepEqual(aborted.sort(), ['helper', 'root', 'worker']);
  release.resolve();
  await bodiesReturned.promise;
  await Promise.resolve();
  assert.deepEqual(run.snapshot().map(({ status }) => status), ['cancelled', 'cancelled', 'cancelled']);
  assert.equal(run.cancel(root.id), false);
});

test('cancelling one instance leaves other instances at the same seat and review neighbors running', async () => {
  const started = latch();
  const release = latch();
  const children: string[] = [];
  const run = new OrganizationRun(policy, 4, async (task) => {
    if (task.seat !== 'root') {
      await release.promise;
      task.signal.throwIfAborted();
      return task.seat;
    }
    const first = task.spawn(input('worker'));
    const second = task.spawn(input('worker'));
    const peer = task.spawn(input('peer'));
    assert.throws(() => task.spawn(input('peer')), /budget exhausted/);
    children.push(first.id, second.id, peer.id);
    started.resolve();
    assert.equal((await first.done).status, 'cancelled');
    assert.equal((await second.done).status, 'completed');
    assert.equal((await peer.done).status, 'completed');
    return 'root';
  });
  const root = run.start(input('root'), read);
  await Promise.race([started.promise, root.done]);
  const [first, second, peer] = children;
  assert.ok(first && second && peer);
  assert.equal(new Set(children).size, 3);
  assert.equal(run.cancel(first), true);
  assert.deepEqual(run.snapshot().map(({ status }) => status), ['running', 'cancelled', 'running', 'running']);
  release.resolve();
  assert.equal((await root.done).status, 'completed');
});

test('handoffs cross sibling tasks only on a directed review edge and bind the exact reviewer instance', async () => {
  const sent = latch();
  const reviewed = latch();
  const checked = latch();
  let authorId = '';
  let reviewerId = '';
  let handoffId = '';
  const run = new OrganizationRun(policy, 4, async (task) => {
    if (task.seat === 'root') {
      const reviewer = task.spawn(input('peer'));
      reviewerId = reviewer.id;
      const other = task.spawn(input('peer'));
      const author = task.spawn(input('worker', ['private input']));
      authorId = author.id;
      await sent.promise;
      assert.deepEqual(task.handoffs.list(), []);
      const outcomes = await Promise.all([reviewer.done, other.done, author.done]);
      assert.deepEqual(outcomes.map(({ status }) => status), ['completed', 'completed', 'completed']);
    } else if (task.seat === 'worker') {
      try {
        assert.throws(() => task.handoffs.send(task.id, 'self'), /allowed review relation/);
        assert.throws(() => task.handoffs.send(reviewerId, '界'.repeat(5462)), /16384 UTF-8 bytes/);
        handoffId = task.handoffs.send(reviewerId, 'selected finding');
        assert.throws(() => task.handoffs.review(handoffId, { verdict: 'approve', note: 'self' }), /not assigned/);
      } finally {
        sent.resolve();
      }
      await reviewed.promise;
      assert.deepEqual(task.handoffs.list()[0]?.review, { verdict: 'request-changes', note: 'Add a source.' });
    } else if (task.id === reviewerId) {
      try {
        await checked.promise;
        assert.deepEqual(task.context, []);
        const [handoff] = task.handoffs.list();
        assert.ok(handoff);
        assert.deepEqual(handoff, { id: handoffId, authorId, reviewerId, text: 'selected finding' });
        assert.throws(() => task.handoffs.send(handoff.authorId, 'reverse'), /allowed review relation/);
        assert.throws(() => task.handoffs.review(handoffId, { verdict: 'approve', note: ' ' }), /non-empty note/);
        const decision = { verdict: 'request-changes' as const, note: 'Add a source.' };
        task.handoffs.review(handoffId, decision);
        decision.note = 'overwritten';
        assert.throws(() => task.handoffs.review(handoffId, { verdict: 'approve', note: 'retry' }), /already reviewed/);
      } finally {
        reviewed.resolve();
      }
    } else {
      try {
        await sent.promise;
        assert.deepEqual(task.handoffs.list(), []);
        assert.throws(() => task.handoffs.review(handoffId, { verdict: 'approve', note: 'sibling' }), /not assigned/);
      } finally {
        checked.resolve();
      }
    }
    return task.seat;
  });
  const root = run.start(input('root'), read);
  assert.deepEqual(await root.done, { status: 'completed', result: 'root' });
  assert.equal(run.handoffSnapshot().length, 1);
  assert.deepEqual(run.handoffSnapshot()[0]?.review, { verdict: 'request-changes', note: 'Add a source.' });
});

test('handoff budgets are cumulative and cancellation blocks further exchange without cancelling review neighbors', async () => {
  const sent = latch();
  const cancelled = latch();
  let authorId = '';
  let reviewerId = '';
  let handoffId = '';
  let authorHandoffs: Parameters<ConstructorParameters<typeof OrganizationRun>[2]>[0]['handoffs'] | undefined;
  const run = new OrganizationRun(policy, 3, async (task) => {
    if (task.seat === 'root') {
      const reviewer = task.spawn(input('peer'));
      reviewerId = reviewer.id;
      const author = task.spawn(input('worker'));
      authorId = author.id;
      assert.equal((await author.done).status, 'cancelled');
      assert.deepEqual(await reviewer.done, { status: 'completed', result: 'peer' });
    } else if (task.seat === 'worker') {
      authorHandoffs = task.handoffs;
      try {
        for (let index = 0; index < 16; index++) handoffId = task.handoffs.send(reviewerId, 'finding');
        assert.throws(() => task.handoffs.send(reviewerId, 'overflow'), /budget exhausted/);
      } finally {
        sent.resolve();
      }
      await cancelled.promise;
    } else {
      await cancelled.promise;
      assert.throws(() => task.handoffs.review(handoffId, { verdict: 'approve', note: 'late' }), /settled author/);
    }
    return task.seat;
  });

  const root = run.start(input('root'), read);
  await Promise.race([sent.promise, root.done]);
  assert.equal(run.handoffSnapshot().length, 16);
  assert.equal(run.cancel(authorId), true);
  cancelled.resolve();
  assert.deepEqual(await root.done, { status: 'completed', result: 'root' });
  const handoffs = authorHandoffs;
  assert.ok(handoffs);
  assert.throws(() => handoffs.send(reviewerId, 'late'), /settled task/);
  assert.throws(() => handoffs.list(), /settled task/);
  assert.ok(run.handoffSnapshot().every(({ review }) => review === undefined));
});

test('submission binds completed approvals from the required seats to one version and one allowed recipient', async () => {
  const gatePolicy = new OrganizationPolicy({
    capabilities: [], maxDepth: 2,
    roles: [{ ref: 'member@1.0.0', capabilities: [] }],
    seats: ['desk', 'author', 'north', 'south'].map((id) => ({ id, role: 'member@1.0.0' })),
    relations: [
      { from: 'desk', to: 'author', kind: 'spawn' },
      { from: 'author', to: 'north', kind: 'spawn' },
      { from: 'author', to: 'south', kind: 'spawn' },
      { from: 'author', to: 'north', kind: 'review' },
      { from: 'author', to: 'south', kind: 'review' },
      { from: 'author', to: 'desk', kind: 'submit', requiredReviewers: ['north', 'south'] },
    ],
  });
  let deskId = '';
  let authorId = '';
  let failedReviewerId = '';
  let acceptedVersion = '';
  const run = new OrganizationRun(gatePolicy, 5, async (task) => {
    if (task.seat === 'desk') {
      deskId = task.id;
      const author = task.spawn(input('author'));
      authorId = author.id;
      assert.deepEqual(await author.done, { status: 'completed', result: 'author' });
    } else if (task.seat === 'author') {
      const north = task.spawn(input('north'));
      const duplicate = task.spawn(input('north'));
      failedReviewerId = duplicate.id;
      const south = task.spawn(input('south'));
      assert.throws(() => task.handoffs.send([north.id, duplicate.id], 'invalid'), /one reviewer per seat/);
      assert.deepEqual(task.handoffs.list(), []);
      const northOnly = task.handoffs.send(north.id, 'same text');
      task.handoffs.send(south.id, 'same text');
      const rejected = task.handoffs.send([north.id, south.id], 'revise');
      const failedReview = task.handoffs.send([duplicate.id, south.id], 'reviewer failed');
      acceptedVersion = task.handoffs.send([north.id, south.id], 'same text');
      assert.throws(() => task.handoffs.submit(acceptedVersion, deskId), /completed approval/);
      const results = await Promise.all([north.done, duplicate.done, south.done]);
      assert.deepEqual(results.map(({ status }) => status), ['completed', 'failed', 'completed']);
      assert.throws(() => task.handoffs.submit(northOnly, deskId), /seat: south/);
      assert.throws(() => task.handoffs.submit(rejected, deskId), /seat: south/);
      assert.throws(() => task.handoffs.submit(failedReview, deskId), /seat: north/);
      assert.throws(() => task.handoffs.submit(acceptedVersion, north.id), /allowed submit relation/);
      task.handoffs.submit(acceptedVersion, deskId);
      assert.throws(() => task.handoffs.submit(acceptedVersion, deskId), /already submitted/);
    } else {
      for (const { id, text } of task.handoffs.list()) {
        assert.throws(() => task.handoffs.submit(acceptedVersion, deskId), /not owned/);
        task.handoffs.review(id, { verdict: text === 'revise' && task.seat === 'south' ? 'request-changes' : 'approve', note: 'Reviewed' });
      }
      if (task.id === failedReviewerId) throw new Error('Reviewer failed after recording an opinion.');
    }
    return task.seat;
  });
  assert.deepEqual(await run.start(input('desk'), read).done, { status: 'completed', result: 'desk' });
  const [submission] = run.submissionSnapshot();
  assert.equal(run.submissionSnapshot().length, 1);
  assert.deepEqual(submission, {
    versionId: acceptedVersion, authorId, recipientId: deskId, text: 'same text',
    reviewIds: run.handoffSnapshot().slice(-2).map(({ id }) => id),
  });
});

test('a run expands from a seat template, delegates through it and submits after cross-branch review', async () => {
  const mixed = new OrganizationPolicy({
    capabilities: ['read', 'edit'], maxDepth: 2,
    roles: [{ ref: 'member@1.0.0', capabilities: ['read', 'edit'] }],
    seats: ['organizer', 'witness', 'collector'].map((id) => ({ id, role: 'member@1.0.0' })),
    seatTemplates: [{ id: 'analysis', role: 'member@1.0.0', activatedBy: 'organizer', limit: 1 }],
    relations: [
      { from: 'organizer', to: 'analysis', kind: 'spawn' },
      { from: 'organizer', to: 'witness', kind: 'spawn' },
      { from: 'analysis', to: 'collector', kind: 'spawn' },
      { from: 'collector', to: 'collector', kind: 'spawn' },
      { from: 'analysis', to: 'witness', kind: 'review' },
      { from: 'analysis', to: 'organizer', kind: 'submit', requiredReviewers: ['witness'] },
    ],
  });
  let previousSeat: string | undefined;
  for (let pass = 0; pass < 2; pass++) {
    const ready = latch();
    let addedSeat = '';
    let recipientId = '';
    let witness: { id: string; done: Promise<{ status: string }> } | undefined;
    let activate: ((template: string) => string) | undefined;
    const run = new OrganizationRun(mixed, 4, async (task) => {
      if (task.seat === 'organizer') {
        recipientId = task.id;
        assert.throws(() => task.spawn(input('analysis')), /unknown-seat/);
        const priorSeat = previousSeat;
        if (priorSeat) assert.throws(() => task.spawn(input(priorSeat)), /unknown-seat/);
        addedSeat = task.addSeat('analysis');
        assert.notEqual(addedSeat, previousSeat);
        assert.throws(() => task.addSeat('analysis'), /limit exhausted/);
        activate = task.addSeat;
        witness = task.spawn(input('witness'));
        const author = task.spawn(input(addedSeat));
        assert.deepEqual(await author.done, { status: 'completed', result: 'submitted' });
        assert.throws(() => task.spawn(input(addedSeat)), /task budget exhausted/);
      } else if (task.seat === addedSeat) {
        assert.ok(witness);
        let versionId: string;
        try {
          assert.deepEqual(task.capabilities, ['read']);
          const evidence = await task.spawn(input('collector')).done;
          assert.deepEqual(evidence, { status: 'completed', result: 'evidence' });
          assert.equal(evidence.status, 'completed');
          versionId = task.handoffs.send(witness.id, `finding backed by ${evidence.result}`);
        } finally {
          ready.resolve();
        }
        assert.equal((await witness.done).status, 'completed');
        task.handoffs.submit(versionId, recipientId);
        return 'submitted';
      } else if (task.seat === 'witness') {
        assert.throws(() => task.addSeat('analysis'), /allowed template/);
        assert.throws(() => task.spawn(input(addedSeat)), /missing-spawn-relation/);
        await ready.promise;
        const [handoff] = task.handoffs.list();
        assert.equal(handoff?.text, 'finding backed by evidence');
        assert.ok(handoff);
        task.handoffs.review(handoff.id, { verdict: 'approve', note: 'Evidence checked' });
      } else {
        assert.equal(task.seat, 'collector');
        assert.throws(() => task.spawn(input('collector')), /depth-limit/);
        return 'evidence';
      }
      return task.seat;
    });
    const root = run.start(input('organizer'), read);
    assert.deepEqual(await root.done, { status: 'completed', result: 'organizer' });
    const author = run.snapshot().find(({ seat }) => seat === addedSeat);
    assert.ok(author && author.parentId === root.id);
    assert.equal(run.snapshot().find(({ seat }) => seat === 'collector')?.parentId, author.id);
    assert.deepEqual(run.submissionSnapshot().map(({ authorId, recipientId, text }) => ({ authorId, recipientId, text })), [
      { authorId: author.id, recipientId: root.id, text: 'finding backed by evidence' },
    ]);
    const add = activate;
    assert.ok(add);
    assert.throws(() => add('analysis'), /settled task/);
    previousSeat = addedSeat;
  }
});

type ComparisonSeat = { id: string; job: 'coordinate' | 'author' | 'extract' | 'review'; parent?: string; dynamic?: true };
const comparisonOrganizations: { name: string; seats: readonly ComparisonSeat[]; depths: readonly number[] }[] = [
  {
    name: 'fixed studio', depths: [0, 1, 1, 2],
    seats: [
      { id: 'director', job: 'coordinate' },
      { id: 'editor', job: 'author', parent: 'director' },
      { id: 'researcher', job: 'extract', parent: 'editor' },
      { id: 'proofreader', job: 'review', parent: 'director' },
    ],
  },
  {
    name: 'dynamic team', depths: [0, 1, 1, 2],
    seats: [
      { id: 'dispatcher', job: 'coordinate' },
      { id: 'draft-worker', job: 'author', parent: 'dispatcher' },
      { id: 'fact-worker', job: 'extract', parent: 'draft-worker', dynamic: true },
      { id: 'checker', job: 'review', parent: 'dispatcher' },
    ],
  },
  {
    name: 'mixed internal configuration', depths: [0, 1, 1, 2, 2],
    seats: [
      { id: 'council', job: 'coordinate' },
      { id: 'field-desk', job: 'author', parent: 'council', dynamic: true },
      { id: 'archives', job: 'extract', parent: 'field-desk' },
      { id: 'peer-desk', job: 'coordinate', parent: 'council' },
      { id: 'auditor', job: 'review', parent: 'peer-desk' },
    ],
  },
];

for (const scenario of comparisonOrganizations) {
  test(`same evidence task through ${scenario.name}`, async () => {
    const { tasks, submissions } = await checkOrganization({ seats: scenario.seats });
    const depths = new Map<string, number>();
    for (const { id, parentId } of tasks) {
      const parentDepth = parentId === null ? -1 : depths.get(parentId);
      assert.notEqual(parentDepth, undefined);
      depths.set(id, (parentDepth ?? -1) + 1);
    }
    assert.deepEqual([...depths.values()].sort(), scenario.depths);
    assert.equal(submissions[0]?.text, 'Total: 20 crates (A-17, B-32)');
  });
}

const lowerHouse = Array.from({ length: 7 }, (_, i) => `lower-${i + 1}`);
const upperHouse = Array.from({ length: 5 }, (_, i) => `upper-${i + 1}`);
const chamberSeats = [...lowerHouse, ...upperHouse];
const parliament = new OrganizationPolicy({
  capabilities: [], maxDepth: 2,
  roles: [{ ref: 'member@1.0.0', capabilities: [] }],
  seats: ['desk', 'author', ...chamberSeats].map((id) => ({ id, role: 'member@1.0.0' })),
  relations: [
    { from: 'desk', to: 'author', kind: 'spawn' },
    ...chamberSeats.flatMap((to) => [{ from: 'author', to, kind: 'spawn' }, { from: 'author', to, kind: 'review' }]),
  ],
});

for (const scenario of [
  { name: 'both chambers pass at threshold', lower: 4, upper: 3, cleared: true, upperVoted: true },
  { name: 'lower chamber vetoes', lower: 3, upper: 5, cleared: false, upperVoted: false },
  { name: 'upper chamber vetoes', lower: 4, upper: 2, cleared: false, upperVoted: true },
]) {
  test(`bicameral rehearsal: ${scenario.name}`, { timeout: 5_000 }, async (t) => {
    const yes = new Set([...lowerHouse.slice(0, scenario.lower), ...upperHouse.slice(0, scenario.upper)]);
    const openUpper = latch();
    const events: string[] = [];
    const text = 'Total: 20 crates (A-17, B-32)';
    let versionId = '';
    let lowerPassed = false;
    const clearances: { versionId: string; reviewIds: string[] }[] = [];
    const run = new OrganizationRun(parliament, 2 + chamberSeats.length, async (task) => {
      if (task.seat === 'desk') {
        const outcome = await task.spawn(input('author')).done;
        assert.ok(outcome.status === 'completed', outcome.status === 'completed' ? '' : outcome.reason);
      } else if (task.seat === 'author') {
        const lower = lowerHouse.map((seat) => task.spawn(input(seat)));
        const upper = upperHouse.map((seat) => task.spawn(input(seat)));
        versionId = task.handoffs.send([...lower, ...upper].map(({ id }) => id), text);
        const approvals = async (chamber: typeof lower) => {
          const votes = await Promise.all(chamber.map(({ done }) => done));
          for (const vote of votes) assert.ok(vote.status === 'completed', vote.status === 'completed' ? '' : vote.reason);
          const ids = new Set(chamber.map(({ id }) => id));
          return task.handoffs.list().filter(({ reviewerId, review }) => ids.has(reviewerId) && review?.verdict === 'approve').map(({ id }) => id);
        };
        let lowerApprovals: string[];
        try {
          lowerApprovals = await approvals(lower);
          lowerPassed = lowerApprovals.length >= 4;
          events.push('lower decided');
        } finally {
          openUpper.resolve();
        }
        const upperApprovals = await approvals(upper);
        if (lowerPassed && upperApprovals.length >= 3) {
          clearances.push({ versionId, reviewIds: [...lowerApprovals, ...upperApprovals] });
        }
      } else {
        if (upperHouse.includes(task.seat)) {
          await openUpper.promise;
          if (!lowerPassed) return 'not called to vote';
          events.push('upper voted');
        }
        const [handoff] = task.handoffs.list();
        assert.equal(handoff?.text, text);
        assert.ok(handoff);
        task.handoffs.review(handoff.id, { verdict: yes.has(task.seat) ? 'approve' : 'request-changes', note: 'Scripted chamber ballot.' });
      }
      return task.seat;
    });

    const outcome = await run.start(input('desk'), read).done;
    assert.ok(outcome.status === 'completed', outcome.status === 'completed' ? '' : outcome.reason);
    const tasks = run.snapshot();
    assert.equal(tasks.length, 14);
    assert.deepEqual(tasks.slice(2).map(({ seat }) => seat), chamberSeats);
    const handoffs = run.handoffSnapshot();
    assert.equal(handoffs.length, 12);
    assert.equal(handoffs[0]?.id, versionId);
    const lower = handoffs.slice(0, 7);
    const upper = handoffs.slice(7);
    assert.equal(lower.filter(({ review }) => review).length, 7);
    assert.equal(lower.filter(({ review }) => review?.verdict === 'approve').length, scenario.lower);
    assert.equal(upper.filter(({ review }) => review).length, scenario.upperVoted ? 5 : 0);
    assert.equal(upper.filter(({ review }) => review?.verdict === 'approve').length, scenario.upperVoted ? scenario.upper : 0);
    assert.deepEqual(events, ['lower decided', ...Array<string>(scenario.upperVoted ? 5 : 0).fill('upper voted')]);
    assert.deepEqual(clearances, scenario.cleared ? [{ versionId, reviewIds: handoffs.filter(({ review }) => review?.verdict === 'approve').map(({ id }) => id) }] : []);
    assert.deepEqual(run.submissionSnapshot(), []);
    t.diagnostic(`lower ${scenario.lower}/7; upper ${scenario.upperVoted ? `${scenario.upper}/5` : 'not held'}; offline clearances ${clearances.length}`);
  });
}

test('the organization CLI reads an external Windows-style UTF-8 JSON file and fails closed on bad input', () => {
  const cli = fileURLToPath(new URL('../src/organization-check-cli.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'hiero-org-check-'));
  try {
    const file = join(dir, 'external organization.json');
    const seats = [
      { id: 'intake', job: 'coordinate' },
      { id: 'draft', job: 'author', parent: 'intake', dynamic: true },
      { id: 'lookup', job: 'extract', parent: 'draft' },
      { id: 'verify', job: 'review', parent: 'intake' },
    ];
    writeFileSync(file, '\uFEFF' + JSON.stringify({ seats }));
    const accepted = spawnSync(process.execPath, [cli, file], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stderr, '');
    const output: Awaited<ReturnType<typeof checkOrganization>> = JSON.parse(accepted.stdout);
    assert.equal(output.status, 'passed');
    assert.equal(output.tasks.length, seats.length);
    const root = output.tasks.find(({ seat }) => seat === 'intake');
    const draft = output.tasks.find(({ seat }) => seat.startsWith('dynamic.'));
    const lookup = output.tasks.find(({ seat }) => seat === 'lookup');
    const reviewer = output.tasks.find(({ seat }) => seat === 'verify');
    assert.ok(root && draft && lookup && reviewer);
    assert.equal(root.parentId, null);
    assert.equal(draft.parentId, root.id);
    assert.equal(lookup.parentId, draft.id);
    assert.equal(reviewer.parentId, root.id);
    assert.equal(output.handoffs.length, 1);
    const [handoff] = output.handoffs;
    assert.ok(handoff);
    assert.equal(handoff.reviewerId, reviewer.id);
    assert.equal(handoff.review?.verdict, 'approve');
    assert.deepEqual(output.submissions, [{
      versionId: handoff.id, authorId: draft.id, recipientId: root.id,
      text: 'Total: 20 crates (A-17, B-32)', reviewIds: [handoff.id],
    }]);

    writeFileSync(file, JSON.stringify({ seats: seats.map((seat) => seat.id === 'verify' ? { ...seat, parent: 'missing' } : seat) }));
    const denied = spawnSync(process.execPath, [cli, file], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, /Invalid parent for seat: verify/);

    writeFileSync(file, '{');
    const malformed = spawnSync(process.execPath, [cli, file], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(malformed.status, 1);
    assert.equal(malformed.stdout, '');
    assert.match(malformed.stderr, /^Organization check failed:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a parent that returns without settling its child fails rather than orphaning it', async () => {
  const run = new OrganizationRun(policy, 2, async (task) => {
    if (task.seat === 'root') {
      task.spawn(input('worker'));
      return 'premature success';
    }
    await new Promise<void>((resolve) => task.signal.addEventListener('abort', () => resolve(), { once: true }));
    return 'late worker result';
  });
  const root = run.start(input('root'), read);
  assert.deepEqual(await root.done, { status: 'failed', reason: 'Executor returned with unsettled child tasks.' });
  assert.deepEqual(run.snapshot().map(({ status }) => status), ['failed', 'cancelled']);
});

test('reopening task history only interrupts unfinished rows and never replays the executor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-org-history-'));
  const path = join(dir, 'tasks.db');
  let store = new OrganizationTaskStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const ready = latch();
  const release = latch();
  let executions = 0;
  const run = new OrganizationRun(policy, 4, async (task) => {
    executions++;
    if (task.seat === 'root') {
      await task.spawn(input('worker', ['private context'])).done;
      await task.spawn(input('peer')).done;
      await task.spawn(input('worker')).done;
    } else if (task.seat === 'peer') {
      throw new Error('private failure');
    } else if (!task.context.length) {
      ready.resolve();
      await release.promise;
    }
    return 'private result';
  }, store);
  const root = run.start({ ...input('root'), goal: 'private goal' }, read);
  await Promise.race([ready.promise, root.done]);
  const before = store.list(root.id);
  assert.deepEqual(before.map(({ status }) => status), ['running', 'completed', 'failed', 'running']);
  store.close();
  store = new OrganizationTaskStore(path);
  const after = store.list(root.id);
  assert.deepEqual(after.map(({ status }) => status), ['interrupted', 'completed', 'failed', 'interrupted']);
  assert.deepEqual(after.slice(1, 3), before.slice(1, 3));
  assert.ok(after.every(({ endedAt }) => endedAt !== null));
  assert.deepEqual(after.map(({ parentId }) => parentId), [null, root.id, root.id, root.id]);
  assert.doesNotMatch(readFileSync(path).toString('latin1'), /private (goal|context|failure|result)/);
  assert.throws(() => store.finish([{ id: root.id, status: 'completed' }]), /no longer running/);
  release.resolve();
  assert.equal((await root.done).status, 'failed');
  assert.equal(executions, 4);
  assert.deepEqual(store.list(root.id), after);
  store.close();
  store = new OrganizationTaskStore(path);
  assert.deepEqual(store.list(root.id), after);
});

test('persisted cancellation snapshots the whole subtree before abort callbacks can observe it', async (t) => {
  const store = new OrganizationTaskStore(':memory:');
  t.after(() => store.close());
  const ready = latch();
  const observed: string[][] = [];
  const run = new OrganizationRun(policy, 2, async (task) => {
    task.signal.addEventListener('abort', () => observed.push(store.list(root.id).map(({ status }) => status)));
    if (task.seat === 'root') await task.spawn(input('worker')).done;
    else await new Promise<void>((resolve) => {
      task.signal.addEventListener('abort', () => resolve(), { once: true });
      ready.resolve();
    });
    return 'late result';
  }, store);
  const root = run.start(input('root'), read);
  await Promise.race([ready.promise, root.done]);
  assert.equal(run.cancel(root.id), true);
  assert.equal((await root.done).status, 'cancelled');
  assert.deepEqual(observed, [['cancelled', 'cancelled'], ['cancelled', 'cancelled']]);
});

test('a rejected terminal update rolls back the entire batch', (t) => {
  const store = new OrganizationTaskStore(':memory:');
  t.after(() => store.close());
  store.start({ id: 'root', runId: 'root', parentId: null, seat: 'root', role: 'member@1.0.0' });
  assert.throws(() => store.finish([
    { id: 'root', status: 'cancelled' },
    { id: 'missing', status: 'cancelled' },
  ]), /missing is no longer running/);
  assert.deepEqual(store.list('root').map(({ status, endedAt }) => ({ status, endedAt })), [{ status: 'running', endedAt: null }]);
});
