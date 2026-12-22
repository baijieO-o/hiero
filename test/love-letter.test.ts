import test from 'node:test';
import assert from 'node:assert/strict';
import { modelPlayers, playLoveLetter, verifyLoveLetter } from '../examples/love-letter.js';

const deck = [1, 2, 1, 3, 8, 4, 5, 4, 1, 6, 2, 7, 5, 3, 1, 1];
const setup = { starter: 'A' as const, decks: Array.from({ length: 4 }, () => [...deck]) };

test('four model seats receive only the active seat view, never tools or other seats’ private knowledge', async () => {
  const identities = new Map<string, string>();
  let calls = 0;
  const choose = modelPlayers({ complete: async (task, request) => {
    assert.equal(request.tools, undefined);
    assert.equal(request.messages?.length, 2);
    const view = JSON.parse(request.messages![1]!.content);
    assert.equal(view.me, task.model_config.preferred_model);
    assert.equal(view.hand.length, 2);
    assert.ok(view.players.every((player: object) => !('hand' in player) && !('known' in player)));
    assert.ok(!('decks' in view) && !('burn' in view));
    assert.ok(view.events.every((event: object) => !('private' in event) && !('known' in event)));
    if (calls === 1) assert.deepEqual(view.known, {}, 'B must not receive A’s Priest result');
    assert.equal(identities.get(view.me) ?? task.task_id, task.task_id);
    identities.set(view.me, task.task_id);
    const priest = calls++ === 0 ? view.legal.findIndex((move: { card: number; target?: string }) => move.card === 2 && move.target === 'B') : -1;
    return { model: view.me, token_id: '', content: String(priest < 0 ? 0 : priest) };
  } }, { A: 'A', B: 'B', C: 'C', D: 'D' }, '.');
  const result = await playLoveLetter(setup, choose);
  assert.equal(result.rounds[0]?.turns[0]?.move.card, 2);
  assert.equal(new Set(identities.values()).size, 4);
  assert.equal(calls, result.rounds.flatMap((round) => round.turns).length);
  await verifyLoveLetter(result);
  const changed = structuredClone(result);
  changed.rounds[0]!.turns[0]!.move = { card: 8 };
  await assert.rejects(verifyLoveLetter(changed), /disagree/);
});

test('invalid model decisions fail the match without making a substitute move', async () => {
  const choose = modelPlayers({ complete: async () => ({ model: 'fixture', token_id: '', content: '999' }) }, { A: 'fixture', B: 'fixture', C: 'fixture', D: 'fixture' }, '.');
  await assert.rejects(playLoveLetter(setup, choose), /Seat A returned an illegal move index in round 1/);
});

test('fixed opening resolves a private Priest peek, a Baron comparison and a correct Guard guess', async () => {
  const result = await playLoveLetter(setup, async (seat, view) => {
    let index = 0;
    if (view.round === 1) {
      if (view.events.length === 0) index = view.legal.findIndex((move) => move.card === 2 && move.target === 'B');
      if (view.events.length === 1) index = view.legal.findIndex((move) => move.card === 3 && move.target === 'C');
      if (view.events.length === 2) index = view.legal.findIndex((move) => move.card === 1 && move.target === 'B' && move.guess === 6);
      if (view.events.length === 3) {
        assert.equal(seat, 'A');
        assert.deepEqual(view.known, {});
      }
    }
    return { index, model: 'fixture' };
  });
  assert.deepEqual(result.rounds[0]!.turns.slice(0, 3).map(({ index, model, ...event }) => event), [
    { actor: 'A', move: { card: 2, target: 'B' } },
    { actor: 'B', move: { card: 3, target: 'C' }, eliminated: 'C', dropped: 5 },
    { actor: 'D', move: { card: 1, target: 'B', guess: 6 }, hit: true, eliminated: 'B', dropped: 6 },
  ]);
});
