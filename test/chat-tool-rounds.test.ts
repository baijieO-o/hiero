import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeChatToolRounds } from '../src/chat-tool-rounds.js';

test('missing or -1 keeps the chat tool loop unlimited', () => {
  assert.equal(normalizeChatToolRounds(undefined), Infinity);
  assert.equal(normalizeChatToolRounds(-1), Infinity);
  assert.equal(normalizeChatToolRounds(0), Infinity);
});

test('a positive setting caps the rounds and tolerates string input from storage', () => {
  assert.equal(normalizeChatToolRounds(30), 30);
  assert.equal(normalizeChatToolRounds('30'), 30);
  assert.equal(normalizeChatToolRounds(12.6), 13);
});

test('non-numeric input falls back to unlimited instead of stopping the run', () => {
  assert.equal(normalizeChatToolRounds('abc'), Infinity);
  assert.equal(normalizeChatToolRounds(''), Infinity);
  assert.equal(normalizeChatToolRounds(null), Infinity);
});
