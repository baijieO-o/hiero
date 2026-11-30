import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getFullDiff, normalizeCommitMessage } from '../src/git-service.js';

test('normalizeCommitMessage keeps the first line and drops code fences', () => {
  assert.equal(normalizeCommitMessage('```\n修复提交面板的状态刷新\n```'), '修复提交面板的状态刷新');
  assert.equal(normalizeCommitMessage('<think>想想</think>\nfix: keep draft editable\nbody'), 'fix: keep draft editable');
});

test('normalizeCommitMessage returns empty for blank output', () => {
  assert.equal(normalizeCommitMessage('  \n  '), '');
});

test('getFullDiff includes untracked file contents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hiero-fulldiff-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'new.txt'), 'hello untracked\n');
    const diff = await getFullDiff(dir, 10_000);
    assert.match(diff, /new file mode/);
    assert.match(diff, /\+hello untracked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
