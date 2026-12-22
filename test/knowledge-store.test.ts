import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KnowledgeStore } from '../src/knowledge-store.js';

const bytes = (text: string) => Buffer.from(text, 'utf8');

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hiero-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('literal multilingual search gives exact lines and bounded excerpts, with no-match distinct from truncation', async (t) => {
  const store = new KnowledgeStore(join(await fixture(t), 'knowledge.db'));
  try {
    const source = '# Manual\r\n\r\n存档迁移使用 SAVE.V2。\r\nBackup first.\nBackup again.';
    const doc = store.importDocument('manual.md', bytes(source));
    store.importDocument('batch.txt', bytes(('Backup\n').repeat(50)));
    const chinese = store.search('存档迁移');
    assert.deepEqual(chinese, { hits: [{ id: doc.id, name: 'manual.md', version: 1, start_line: 3, end_line: 3, excerpt: '存档迁移使用 SAVE.V2。' }], truncated: false });
    assert.equal(store.search('save.v2').hits[0]?.start_line, 3);
    assert.deepEqual(store.search('save.v[2]'), { hits: [], truncated: false });
    assert.equal(store.read(doc.id, 1, 1, 10).text, source);
    assert.equal(store.read(doc.id, 1, 2, 3).text, '\r\n存档迁移使用 SAVE.V2。\r\n');
    assert.equal(store.search('backup').hits.length, 50);
    assert.equal(store.search('backup').truncated, true);
    store.importDocument('long.txt', bytes(`${'长'.repeat(500)} UNIQUE ${'末'.repeat(500)}`));
    const excerpt = store.search('unique').hits[0]?.excerpt;
    assert.match(excerpt ?? '', /^….*UNIQUE.*…$/);
    assert.ok(excerpt && excerpt.length <= 88);
  } finally { store.close(); }
});

test('replacement invalidates old citations, rejected replacements preserve content, and removal survives reopening', async (t) => {
  const path = join(await fixture(t), 'knowledge.db');
  const store = new KnowledgeStore(path);
  let id: string;
  try {
    const original = store.importDocument('old.txt', bytes('old evidence'));
    id = original.id;
    assert.throws(() => store.replaceDocument(id, 'old.txt', Uint8Array.of(0xff)), /valid UTF-8/);
    assert.throws(() => store.importDocument('folder\\other.md', bytes('text')), /without paths/);
    assert.throws(() => store.importDocument('big.txt', Buffer.alloc(1024 * 1024 + 1)), /1 MiB/);
    assert.equal(store.read(id, original.version, 1, 1).text, 'old evidence');
    const current = store.replaceDocument(id, 'current.txt', bytes('new evidence'));
    assert.equal(current.id, id);
    assert.equal(current.version, original.version + 1);
    assert.equal(store.search('old evidence').hits.length, 0);
    assert.throws(() => store.read(id, original.version, 1, 1), /version is no longer available/);
  } finally { store.close(); }

  const reopened = new KnowledgeStore(path);
  try {
    const [current] = reopened.list();
    assert.ok(current && current.id === id);
    assert.equal(reopened.read(id, current.version, 1, 1).text, 'new evidence');
    reopened.removeDocument(id);
    assert.throws(() => reopened.read(id, current.version, 1, 1), /no longer exists/);
  } finally { reopened.close(); }
  const afterRemoval = new KnowledgeStore(path);
  try { assert.deepEqual(afterRemoval.search('evidence'), { hits: [], truncated: false }); }
  finally { afterRemoval.close(); }
});

test('default knowledge stores stay isolated for two copies importing from the same workspace', async (t) => {
  const root = await fixture(t);
  const a = join(root, 'a');
  const b = join(root, 'b');
  const home = join(root, 'home');
  const shared = join(root, 'shared');
  await Promise.all([a, b, home, shared].map((path) => mkdir(path)));
  const source = join(shared, 'reference.md');
  await writeFile(source, 'original snapshot');
  const run = (cwd: string, script: string) => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { KnowledgeStore } from ${JSON.stringify(new URL('../src/knowledge-store.js', import.meta.url).href)};
    const store = new KnowledgeStore();
    try { ${script} } finally { store.close(); }
  `, source], { cwd, env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home } });
  run(a, "store.importDocument('reference.md', readFileSync(process.argv[1]));");
  await writeFile(source, 'updated source, not imported');
  run(b, "assert.deepEqual(store.list(), []); assert.equal(store.search('snapshot').hits.length, 0);");
  run(a, "assert.equal(store.search('snapshot').hits.length, 1); assert.equal(store.search('updated').hits.length, 0);");
  run(a, "const [doc] = store.list(); store.removeDocument(doc.id); assert.deepEqual(store.list(), []);");
  assert.equal(await readFile(source, 'utf8'), 'updated source, not imported');
});
