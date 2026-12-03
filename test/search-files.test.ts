import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSearchFilesTool } from '../src/basic-tools.js';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'hiero-search-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.ts'), 'const Needle = 1;\nother line\nneedle again\n');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'needle inside dependency\n');
  return root;
}

test('search_files finds case-insensitive matches with file and line, skipping dependency folders', async () => {
  const root = workspace();
  try {
    const tool = createSearchFilesTool(root);
    const result = await tool.execute({ query: 'NEEDLE', path: '.', limit: 50 });
    assert.deepEqual(result.matches.map((m) => [m.file, m.line]), [['src/app.ts', 1], ['src/app.ts', 3]]);
    assert.equal(result.truncated, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search_files stops at the limit and reports truncation', async () => {
  const root = workspace();
  try {
    const tool = createSearchFilesTool(root);
    const result = await tool.execute({ query: 'needle', path: '.', limit: 1 });
    assert.equal(result.matches.length, 1);
    assert.equal(result.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
