import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeTitle, TITLE_MAX_CHARS } from '../src/conversation-title.js';

test('normalizeTitle strips reasoning, quotes, and punctuation', () => {
  assert.equal(normalizeTitle('<think>先想想</think>\n“整理工作区配置”。'), '整理工作区配置');
  assert.equal(normalizeTitle('标题：《修复登录跳转》'), '修复登录跳转');
});

test('normalizeTitle keeps only the first line and caps length', () => {
  assert.equal(normalizeTitle('第一行\n第二行'), '第一行');
  assert.equal(normalizeTitle('一'.repeat(40)).length, TITLE_MAX_CHARS);
});

test('normalizeTitle returns empty for blank output', () => {
  assert.equal(normalizeTitle('  \n  '), '');
});
