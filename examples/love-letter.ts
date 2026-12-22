import { randomInt, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { runCollaboration, type CollaborationTurn } from '../src/collaboration.js';
import type { TaskContract } from '../src/contracts.js';
import { normalizeEndpoint } from '../src/llm-env.js';
import { ModelGateway, OpenAICompatibleTransport, parseTokenList, type CompletionGateway } from '../src/model-gateway.js';

const seats = ['A', 'B', 'C', 'D'] as const;
type Seat = typeof seats[number];
const cards = [1, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8];
type Move = { card: number; target?: Seat; guess?: number };
type Event = { actor: Seat; move: Move; discarded?: number; eliminated?: Seat; dropped?: number; hit?: boolean };
type Player = { id: Seat; hand: number[]; alive: boolean; protected: boolean; discards: number[]; known: Partial<Record<Seat, number>> };
type Setup = { starter: Seat; decks: number[][] };
type View = { round: number; me: Seat; hand: number[]; known: Player['known']; remaining: number; players: Array<Omit<Player, 'hand' | 'known'>>; events: Event[]; legal: Move[] };
type Decision = { index: number; model: string };
type Choose = (seat: Seat, view: View) => Promise<Decision>;
type Turn = Decision & Event;
type Round = { starter: Seat; turns: Turn[]; winners: Seat[]; showdown: Array<{ id: Seat; card: number; discardTotal: number }> };
type Match = { setup: Setup; rounds: Round[]; scores: Record<Seat, number> };

export async function playLoveLetter(setup: Setup, choose: Choose): Promise<Match> {
  const roles = new Map(seats.map((seat) => [seat, (view: View) => choose(seat, view)]));
  const { result } = await runCollaboration(loveLetterFlow(setup), roles, { turnLimit: 4 * (cards.length - 1 - seats.length) });
  return result;
}

function* loveLetterFlow(setup: Setup): Generator<CollaborationTurn<Seat, View>, Match, Decision> {
  assert.ok(seats.includes(setup.starter));
  assert.equal(setup.decks.length, 4);
  const scores = { A: 0, B: 0, C: 0, D: 0 };
  const rounds: Round[] = [];
  let current = seats.indexOf(setup.starter);
  for (const [index, order] of setup.decks.entries()) {
    assert.deepEqual([...order].sort((a, b) => a - b), cards, 'Invalid deck');
    const deck = [...order];
    let burn = deck.pop();
    const table: Player[] = seats.map((id) => ({ id, hand: [deck.pop()!], alive: true, protected: false, discards: [], known: {} }));
    const round: Round = { starter: seats[current]!, turns: [], winners: [], showdown: [] };
    const events: Event[] = [];
    const alive = () => table.filter((player) => player.alive);
    const forget = (player: Player) => { for (const other of table) delete other.known[player.id]; };
    while (deck.length && alive().length > 1) {
      const actor = table[current]!;
      current = (current + 1) % seats.length;
      if (!actor.alive) continue;
      actor.protected = false;
      actor.hand.push(deck.pop()!);
      const opponents = alive().filter((player) => player !== actor && !player.protected).map((player) => player.id);
      const legal: Move[] = [];
      for (const card of new Set(actor.hand)) {
        if ((card === 5 || card === 6) && actor.hand.includes(7)) continue;
        if (card === 5) for (const target of [...opponents, actor.id]) legal.push({ card, target });
        else if (card === 1 && opponents.length) for (const target of opponents) for (let guess = 2; guess <= 8; guess++) legal.push({ card, target, guess });
        else if ([2, 3, 6].includes(card) && opponents.length) for (const target of opponents) legal.push({ card, target });
        else legal.push({ card });
      }
      const view: View = { round: index + 1, me: actor.id, hand: actor.hand, known: actor.known, remaining: deck.length,
        players: table.map(({ id, alive, protected: shield, discards }) => ({ id, alive, protected: shield, discards })), events, legal };
      const decision = yield { role: actor.id, view };
      const move = Number.isInteger(decision.index) ? legal[decision.index] : undefined;
      assert.ok(move && typeof decision.model === 'string' && decision.model, `Invalid move in round ${index + 1} from ${actor.id}`);
      const target = table.find((player) => player.id === move.target);
      const event: Event = { actor: actor.id, move };
      const eliminate = (player: Player) => {
        forget(player);
        player.alive = false;
        player.protected = false;
        event.eliminated = player.id;
        const dropped = player.hand.pop();
        if (dropped !== undefined) { player.discards.push(dropped); event.dropped = dropped; }
      };
      actor.hand.splice(actor.hand.indexOf(move.card), 1);
      actor.discards.push(move.card);
      forget(actor);
      switch (move.card) {
        case 1: if (target) { event.hit = target.hand[0] === move.guess; if (event.hit) eliminate(target); } break;
        case 2: if (target) actor.known[target.id] = target.hand[0]!; break;
        case 3: {
          if (!target) break;
          const mine = actor.hand[0]!, theirs = target.hand[0]!;
          actor.known[target.id] = theirs;
          target.known[actor.id] = mine;
          if (mine !== theirs) eliminate(mine < theirs ? actor : target);
          break;
        }
        case 4: actor.protected = true; break;
        case 5: {
          assert.ok(target);
          forget(target);
          const discarded = target.hand.pop()!;
          target.discards.push(discarded);
          event.discarded = discarded;
          if (discarded === 8) eliminate(target);
          else if (deck.length) target.hand.push(deck.pop()!);
          else { assert.notEqual(burn, undefined); target.hand.push(burn!); burn = undefined; }
          break;
        }
        case 6: if (target) {
          forget(target);
          [actor.hand[0], target.hand[0]] = [target.hand[0]!, actor.hand[0]!];
          actor.known[target.id] = target.hand[0]!;
          target.known[actor.id] = actor.hand[0]!;
        } break;
        case 8: eliminate(actor); break;
      }
      for (const player of table) assert.equal(player.hand.length, Number(player.alive));
      assert.deepEqual([...deck, ...(burn === undefined ? [] : [burn]), ...table.flatMap((player) => [...player.hand, ...player.discards])].sort((a, b) => a - b), cards);
      events.push(event);
      round.turns.push({ index: decision.index, model: decision.model, ...event });
    }
    round.showdown = alive().map(({ id, hand, discards }) => ({ id, card: hand[0]!, discardTotal: discards.reduce((total, card) => total + card, 0) }));
    const best = [...round.showdown].sort((a, b) => b.card - a.card || b.discardTotal - a.discardTotal)[0]!;
    round.winners = round.showdown.filter((player) => player.card === best.card && player.discardTotal === best.discardTotal).map((player) => player.id);
    for (const id of round.winners) scores[id]++;
    current = seats.indexOf(round.winners[0]!);
    rounds.push(round);
  }
  return { setup, rounds, scores };
}

export async function verifyLoveLetter(record: Match): Promise<void> {
  const offsets = [0, 0, 0, 0];
  const replay = await playLoveLetter(record.setup, async (seat, view) => {
    const round = view.round - 1;
    const offset = offsets[round]!;
    offsets[round] = offset + 1;
    const turn = record.rounds[round]?.turns[offset];
    assert.ok(turn && turn.actor === seat, `Missing or out-of-order action in round ${view.round}`);
    return { index: turn.index, model: turn.model };
  });
  assert.deepEqual(replay, record, 'Replayed events or result disagree with the report');
}

export function modelPlayers(gateway: CompletionGateway, models: Record<Seat, string>, workspace: string): Choose {
  const tasks = new Map(seats.map((seat): [Seat, TaskContract] => [seat, {
    task_id: randomUUID(), workspace_path: workspace, model_config: { preferred_model: models[seat], fallback_chain: [] },
    permission_mode: 'strict', context_mode: 'ephemeral', acceptance_criteria: [], budget_envelope: { max_tokens: 0, max_time_ms: 120_000 },
  }]));
  return async (seat, view) => {
    const response = await gateway.complete(tasks.get(seat)!, { prompt: '', messages: [
      { role: 'system', content: 'Play your seat in 16-card Love Letter. Cards 1–8 are Guard, Priest, Baron, Handmaid, Prince, King, Countess, Princess. Prefer survival and strong final hands. The referee enumerated all legal actions. Return only the zero-based index of your chosen move in legal, as a JSON integer.' },
      { role: 'user', content: JSON.stringify(view) },
    ] });
    let index: unknown;
    try { index = JSON.parse(response.content); } catch (cause) { throw new Error(`Seat ${seat} did not return a JSON index in round ${view.round}.`, { cause }); }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= view.legal.length) throw new Error(`Seat ${seat} returned an illegal move index in round ${view.round}.`);
    return { index, model: response.model };
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, file] = process.argv.slice(2);
    if (mode === '--verify' && file) {
      await verifyLoveLetter(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
      console.log('Verified four rounds by replaying every action.');
    } else if (mode === '--play' && !file) {
      const endpoint = process.env.HIERO_LLM_ENDPOINT;
      const model = process.env.HIERO_LLM_MODEL;
      if (!endpoint || !model || model === 'auto') throw new Error('Set HIERO_LLM_ENDPOINT and an explicit HIERO_LLM_MODEL before playing.');
      const gateway = new ModelGateway(new OpenAICompatibleTransport(normalizeEndpoint(endpoint)), parseTokenList(process.env.HIERO_LLM_TOKENS));
      const setup = { starter: seats[randomInt(seats.length)]!, decks: Array.from({ length: 4 }, () => {
        const deck = [...cards];
        for (let i = deck.length - 1; i > 0; i--) { const j = randomInt(i + 1); [deck[i], deck[j]] = [deck[j]!, deck[i]!]; }
        return deck;
      }) };
      const result = await playLoveLetter(setup, modelPlayers(gateway, { A: model, B: model, C: model, D: model }, process.cwd()));
      await verifyLoveLetter(result);
      console.log(JSON.stringify(result, null, 2));
    } else throw new Error('Usage: love-letter.js --play | --verify <report.json>');
  } catch (cause) {
    console.error(cause instanceof Error ? cause.message : String(cause));
    process.exitCode = 1;
  }
}
