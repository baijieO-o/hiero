import test from 'node:test';
import assert from 'node:assert/strict';
import { runExportReview } from '../examples/review-rework.js';
import { CollaborationError, runCollaboration, type CollaborationTurn } from '../src/collaboration.js';

test('review rejection sends actionable feedback to the author and only exposes the current draft to the reviewer', async () => {
  const feedback = 'Use comma separation and list title before status.';
  const original = { delimiter: ';' as const, columns: ['status', 'title'] };
  const revised = { delimiter: ',' as const, columns: ['title', 'status'] };
  const { result, completed } = await runExportReview(async (view) => {
    assert.equal(view.draft, undefined);
    assert.equal(view.feedback, view.feedback === undefined ? undefined : feedback);
    return { draft: view.feedback === undefined ? original : revised };
  }, async (view) => {
    assert.equal(view.feedback, undefined);
    const draft = view.draft!;
    if (draft.delimiter === ';') {
      assert.deepEqual(draft, original);
      return { approved: false, feedback };
    }
    assert.deepEqual(draft, revised);
    draft.columns.reverse();
    return { approved: true };
  });
  assert.deepEqual(completed.map(({ role }) => role), ['author', 'reviewer', 'author', 'reviewer']);
  assert.deepEqual(result, { draft: revised, reviews: [{ approved: false, feedback }, { approved: true }] });
});

test('review approval cannot bypass acceptance checks', async () => {
  await assert.rejects(runExportReview(async () => ({ draft: { delimiter: ';', columns: ['title', 'status'] } }), async () => ({ approved: true })), (error: unknown) => {
    assert.ok(error instanceof CollaborationError);
    assert.equal(error.status, 'failed');
    assert.deepEqual(error.completed, [{ role: 'author', turn: 1 }]);
    assert.deepEqual(error.pending, { role: 'reviewer', turn: 2 });
    assert.match(error.message, /does not satisfy the export contract/);
    return true;
  });
});

test('repeated rejection ends at the turn limit without dispatching another author', async () => {
  let writes = 0;
  await assert.rejects(runExportReview(async () => {
    writes++;
    return { draft: { delimiter: ';', columns: ['title', 'status'] } };
  }, async () => ({ approved: false, feedback: 'Use comma separation.' })), (error: unknown) => {
    assert.ok(error instanceof CollaborationError);
    assert.equal(error.status, 'turn_limit');
    assert.equal(error.completed.length, 6);
    assert.deepEqual(error.pending, { role: 'author', turn: 7 });
    return true;
  });
  assert.equal(writes, 3);
});

test('cancelled collaboration never applies the active role’s late reply', async () => {
  const controller = new AbortController();
  let applied = false;
  function* flow(): Generator<CollaborationTurn<'author', string>, void, string> {
    yield { role: 'author', view: 'draft' };
    applied = true;
  }
  const roles = new Map([['author' as const, async (_view: string, signal?: AbortSignal) => {
    assert.equal(signal, controller.signal);
    controller.abort(new Error('Stopped by caller'));
    return 'late';
  }]]);
  await assert.rejects(runCollaboration(flow(), roles, { signal: controller.signal, turnLimit: 1 }), (error: unknown) => {
    assert.ok(error instanceof CollaborationError);
    assert.equal(error.status, 'cancelled');
    assert.deepEqual(error.completed, []);
    assert.deepEqual(error.pending, { role: 'author', turn: 1 });
    assert.match(error.message, /Stopped by caller/);
    return true;
  });
  assert.equal(applied, false);
});
