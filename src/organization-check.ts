import assert from 'node:assert/strict';
import { z } from 'zod';
import { OrganizationPolicy } from './organization-policy.js';
import { OrganizationRun } from './organization-run.js';
import type { OrganizationCheckResult } from './organization-check-protocol.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/);
const fixture = z.object({ seats: z.array(z.object({
  id, job: z.enum(['coordinate', 'author', 'extract', 'review']), parent: id.optional(), dynamic: z.literal(true).optional(),
}).strict()).min(4).max(64) }).strict();

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

export function validateOrganization(input: unknown) {
  const { seats } = fixture.parse(input);
  const byId = new Map(seats.map((seat) => [seat.id, seat]));
  assert.equal(byId.size, seats.length, 'Seat IDs must be unique.');
  const roots = seats.filter(({ parent }) => parent === undefined);
  const [rootSeat] = roots;
  assert.ok(roots.length === 1 && rootSeat?.job === 'coordinate' && !rootSeat.dynamic, 'Expected one fixed coordinator root.');
  const [author, extractor, reviewer] = (['author', 'extract', 'review'] as const).map((job) => {
    const matches = seats.filter((seat) => seat.job === job);
    assert.equal(matches.length, 1, `Expected exactly one ${job} seat.`);
    return matches[0];
  });
  assert.ok(author && extractor && reviewer && !reviewer.dynamic && extractor.parent === author.id,
    'The extractor must report to the author and the reviewer must be fixed.');
  for (const seat of seats) {
    const parent = seat.parent && byId.get(seat.parent);
    assert.ok(!seat.parent || (parent && (parent.job === 'coordinate' || (parent === author && seat === extractor))),
      `Invalid parent for seat: ${seat.id}`);
    let current: (typeof seats)[number] = seat;
    let depth = 0;
    while (current.parent) {
      assert.ok(++depth <= 2, `Seat exceeds fixture depth or has a parent cycle: ${seat.id}`);
      const next = byId.get(current.parent);
      assert.ok(next, `Unknown parent: ${current.parent}`);
      current = next;
    }
  }

  const role = 'member@1.0.0';
  const policy = new OrganizationPolicy({
    capabilities: ['read'], maxDepth: 2, roles: [{ ref: role, capabilities: ['read'] }],
    seats: seats.filter(({ dynamic }) => !dynamic).map(({ id }) => ({ id, role })),
    seatTemplates: seats.filter(({ dynamic }) => dynamic).map(({ id, parent }) => ({ id, role, activatedBy: parent, limit: 1 })),
    relations: [
      ...seats.flatMap(({ id, parent }) => parent ? [{ from: parent, to: id, kind: 'spawn' }] : []),
      { from: author.id, to: reviewer.id, kind: 'review' },
      { from: author.id, to: rootSeat.id, kind: 'submit', requiredReviewers: [reviewer.id] },
    ],
  });
  return { seats, byId, rootSeat, author, extractor, reviewer, policy };
}

export async function checkOrganization(input: unknown): Promise<OrganizationCheckResult> {
  const { seats, byId, rootSeat, author, extractor, reviewer, policy } = validateOrganization(input);
  const source = ['A-17: 12 crates', 'B-32: 8 crates', 'C-09: excluded'];
  const expected = 'Total: 20 crates (A-17, B-32)';
  const reviewerReady = latch();
  const handoffReady = latch();
  const launched = new Map<string, { id: string; done: Promise<{ status: string }> }>();
  let recipientId = '';
  const run = new OrganizationRun(policy, seats.length, async (task) => {
    const node = byId.get(task.goal);
    assert.ok(node);
    const children = seats.filter(({ parent }) => parent === node.id).map((child) => {
      const seat = child.dynamic ? task.addSeat(child.id) : child.id;
      const handle = task.spawn({ seat, goal: child.id, context: child === extractor ? source : [], capabilities: ['read'] });
      launched.set(child.id, handle);
      if (child === reviewer) reviewerReady.resolve();
      return handle;
    });
    const results = await Promise.all(children.map(({ done }) => done));
    for (const result of results) if (result.status !== 'completed') throw new Error(result.reason);
    switch (node.job) {
      case 'extract': {
        const entries = task.context.filter((line) => line.endsWith(' crates')).map((line) => line.split(': '));
        const count = entries.reduce((sum, [, amount]) => sum + Number.parseInt(amount ?? '', 10), 0);
        return `Total: ${count} crates (${entries.map(([id]) => id).join(', ')})`;
      }
      case 'review': {
        assert.deepEqual(task.context, []);
        await handoffReady.promise;
        const [handoff] = task.handoffs.list();
        assert.ok(handoff, 'Reviewer did not receive the artifact.');
        task.handoffs.review(handoff.id, { verdict: handoff.text === expected ? 'approve' : 'request-changes', note: 'Checked against the fixture answer.' });
        return 'reviewed';
      }
      case 'author': {
        const [evidence] = results;
        assert.ok(evidence?.status === 'completed', 'Author did not receive extracted evidence.');
        await reviewerReady.promise;
        const handle = launched.get(reviewer.id);
        assert.ok(handle);
        const version = task.handoffs.send(handle.id, evidence.result);
        handoffReady.resolve();
        assert.equal((await handle.done).status, 'completed', 'Reviewer did not complete.');
        task.handoffs.submit(version, recipientId);
        return evidence.result;
      }
      case 'coordinate': return 'children completed';
    }
  });
  const root = run.start({ seat: rootSeat.id, goal: rootSeat.id, context: [], capabilities: ['read'] }, new Set(['read']));
  recipientId = root.id;
  const timeout = setTimeout(() => {
    run.cancel(root.id);
    reviewerReady.resolve();
    handoffReady.resolve();
  }, 5_000);
  try {
    const outcome = await root.done;
    if (outcome.status === 'cancelled') throw new Error('Organization check timed out.');
    if (outcome.status === 'failed') throw new Error(outcome.reason);
  } finally {
    clearTimeout(timeout);
  }
  const tasks = run.snapshot();
  for (const { id, parent, dynamic } of seats) {
    if (!parent) continue;
    const task = tasks.find((state) => state.id === launched.get(id)?.id);
    assert.ok(task);
    assert.equal(task.parentId, parent === rootSeat.id ? root.id : launched.get(parent)?.id);
    if (dynamic) assert.match(task.seat, /^dynamic\./);
    else assert.equal(task.seat, id);
  }
  const handoffs = run.handoffSnapshot();
  const submissions = run.submissionSnapshot();
  const [handoff] = handoffs;
  assert.equal(handoffs.length, 1);
  assert.ok(handoff);
  assert.equal(handoff.review?.verdict, 'approve');
  assert.equal(handoff.reviewerId, launched.get(reviewer.id)?.id);
  assert.deepEqual(submissions, [{
    versionId: handoff.id, authorId: launched.get(author.id)?.id, recipientId: root.id, text: expected, reviewIds: [handoff.id],
  }]);
  return { status: 'passed', tasks, handoffs, submissions };
}
