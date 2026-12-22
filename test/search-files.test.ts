import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEditFileTool, createFindFilesTool, createListDirTool, createReadFileTool, createSearchFilesTool, createWriteFileTool } from '../src/basic-tools.js';
import { ToolGateway } from '../src/tool-gateway.js';
import { WriteSnapshotStore } from '../src/write-snapshots.js';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'hiero-search-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.ts'), 'const Needle = 1;\nother line\nneedle again\n');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'needle inside dependency\n');
  return root;
}

test('auto discovers, reads and writes sibling files without approval, while other modes stay in the workspace', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-file-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = join(root, 'workspace');
  const sibling = join(root, 'sibling');
  const existing = join(sibling, 'note.txt');
  const created = join(sibling, 'nested', 'new.txt');
  mkdirSync(local);
  mkdirSync(sibling);
  writeFileSync(existing, 'test needle');
  const snapshots = new WriteSnapshotStore();
  const gateway = new ToolGateway();
  gateway.setApprover(() => { throw new Error('Unexpected approval'); });
  gateway.register(createReadFileTool(local));
  gateway.register(createListDirTool(local));
  gateway.register(createFindFilesTool(local));
  gateway.register(createSearchFilesTool(local));
  gateway.register(createEditFileTool(local, snapshots));
  gateway.register(createWriteFileTool(local, snapshots));

  for (const mode of ['strict', 'standard'] as const) {
    await assert.rejects(gateway.execute('read_file', { path: existing }, 'read', mode), /inside the configured workspace/);
    await assert.rejects(gateway.execute('write_file', { path: created, content: 'blocked' }, 'write', mode), /inside the configured workspace/);
  }
  const isolated = new ToolGateway(false);
  isolated.register(createReadFileTool(local));
  await assert.rejects(isolated.execute('read_file', { path: existing }, 'read', 'auto'), /inside the configured workspace/);
  assert.deepEqual((await gateway.execute('find_files', { path: sibling, name: 'note.txt' }, 'find', 'auto')).result, { files: [existing], truncated: false });
  const { result: matches } = await gateway.execute('search_files', { path: sibling, query: 'needle' }, 'search', 'auto');
  assert.equal((matches as { matches: { file: string }[] }).matches[0]?.file, existing);
  const { result: listing } = await gateway.execute('list_dir', { path: sibling }, 'list', 'auto');
  assert.deepEqual(listing, { path: sibling, entries: [{ name: 'note.txt', type: 'file' }], totalEntries: 1 });
  assert.deepEqual((await gateway.execute('read_file', { path: existing }, 'read', 'auto')).result, { path: existing, content: 'test needle' });
  await gateway.execute('edit_file', { path: existing, old_string: 'needle', new_string: 'edited' }, 'edit', 'auto');
  await gateway.execute('write_file', { path: created, content: 'new' }, 'write', 'auto');
  assert.equal(await fs.readFile(existing, 'utf8'), 'test edited');
  assert.equal(await fs.readFile(created, 'utf8'), 'new');
  assert.deepEqual(await snapshots.rollback(), { restored: [created, existing], skipped: [] });
  assert.equal(await fs.readFile(existing, 'utf8'), 'test needle');
  await assert.rejects(fs.stat(created), { code: 'ENOENT' });
});

test('search_files finds case-insensitive matches with file and line, skipping dependency folders', async () => {
  const root = workspace();
  try {
    const tool = createSearchFilesTool(root);
    const result = await tool.execute({ query: 'NEEDLE', path: '.', limit: 50 });
    assert.deepEqual(result.matches.map((m) => [m.file, m.line]), [['src/app.ts', 1], ['src/app.ts', 3]]);
    assert.equal(result.truncated, false);
    assert.equal(result.skipped.excludedDirectories, 1);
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
    assert.equal((await tool.execute({ query: 'again', path: '.', limit: 1 })).truncated, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search_files reports skipped content separately from an empty result or invalid root', async () => {
  const root = workspace();
  try {
    writeFileSync(join(root, 'large.txt'), 'needle'.padEnd(1_000_001));
    writeFileSync(join(root, 'binary.dat'), '\0needle');
    symlinkSync(join(root, 'src'), join(root, 'linked'), 'junction');
    const search = createSearchFilesTool(root);
    const args = { query: 'needle', path: '.', limit: 50 };
    assert.deepEqual(await search.execute({ ...args, query: 'absent' }), {
      query: 'absent', matches: [], truncated: false,
      skipped: { excludedDirectories: 1, largeFiles: 1, binaryFiles: 1, nonRegularEntries: 1 },
      failures: { count: 0 },
    });
    await assert.rejects(async () => search.execute({ ...args, path: 'missing' }), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search_files preserves matches and reports inaccessible files and subdirectories', async (t) => {
  const root = workspace();
  const inaccessibleFile = join(root, 'a.txt');
  const inaccessibleDirectory = join(root, 'src', 'private');
  const denied = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  try {
    writeFileSync(inaccessibleFile, 'needle');
    mkdirSync(inaccessibleDirectory);
    const originalRead = fs.readFile;
    const originalList = fs.readdir;
    const readMock = t.mock.method(fs, 'readFile', new Proxy(originalRead, {
      apply: (target, receiver, args) => args[0] === inaccessibleFile
        ? Promise.reject(denied) : Reflect.apply(target, receiver, args),
    }));
    const listMock = t.mock.method(fs, 'readdir', new Proxy(originalList, {
      apply: (target, receiver, args) => args[0] === inaccessibleDirectory
        ? Promise.reject(denied) : Reflect.apply(target, receiver, args),
    }));
    syncBuiltinESMExports();
    try {
      const result = await createSearchFilesTool(root).execute({ query: 'needle', path: '.', limit: 50 });
      assert.deepEqual(result.matches.map(({ line }) => line), [1, 3]);
      assert.deepEqual(result.failures, { count: 2, first: { path: 'a.txt', code: 'EACCES' } });
      assert.equal(result.truncated, false);
    } finally {
      readMock.mock.restore();
      listMock.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search_files keeps escaped results under the model cap and reports omitted matches', async () => {
  const root = workspace();
  try {
    const line = 'needle' + '\\"'.repeat(147);
    writeFileSync(join(root, 'bulk.txt'), `${line}\n`.repeat(200));
    const result = await createSearchFilesTool(root).execute({ query: 'needle', path: '.', limit: 200 });
    assert.ok(result.matches.length > 1 && result.matches.length < 200);
    assert.ok(JSON.stringify(result).length < 16_000);
    assert.deepEqual(result.matches.map((match) => match.line), result.matches.map((_, index) => index + 1));
    assert.equal(result.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a source directory past the initial listing is discoverable and its search hit can be read by line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-find-and-read-'));
  try {
    for (let index = 503; index >= 0; index--) mkdirSync(join(root, `dir-${String(index).padStart(3, '0')}`));
    const source = ['// 前一行', 'const Needle = "中文";', '// 后一行'];
    writeFileSync(join(root, 'dir-503', 'note.ts'), source.join('\r\n'));
    writeFileSync(join(root, 'before-directories.txt'), 'not a directory');
    const list = createListDirTool(root);
    const first = await list.execute(list.inputSchema.parse({}));
    const names = Array.from({ length: 504 }, (_, index) => `dir-${String(index).padStart(3, '0')}`).concat('before-directories.txt');
    assert.ok(first.entries.length > 0 && first.entries.length < 500);
    assert.deepEqual(first.entries.map(({ name }) => name), names.slice(0, first.entries.length));
    assert.equal(first.totalEntries, 505);
    assert.equal(first.nextOffset, first.entries.length + 1);
    const read = createReadFileTool(root);
    assert.equal((await read.execute({ path: '.' })).nextOffset, first.nextOffset);
    const second = await list.execute(list.inputSchema.parse({ offset: first.nextOffset }));
    assert.deepEqual(second.entries.map(({ name }) => name), names.slice(first.entries.length));
    assert.equal(second.nextOffset, undefined);
    const target = second.entries.find(({ name }) => name === 'dir-503');
    assert.ok(target);
    const hits = await createSearchFilesTool(root).execute({ path: target.name, query: 'needle', limit: 1 });
    assert.deepEqual(hits.matches, [{ file: 'dir-503/note.ts', line: 2, text: source[1] }]);
    assert.equal(hits.truncated, false);
    const page = await read.execute({ path: hits.matches[0]!.file, offset: hits.matches[0]!.line, limit: 1 });
    assert.equal(page.content, `${source[1]}\r\n`);
    assert.equal(page.nextOffset, 3);
    const find = createFindFilesTool(root);
    const found = await find.execute(find.inputSchema.parse({ name: 'note.ts' }));
    assert.deepEqual(found, { files: ['dir-503/note.ts'], truncated: false });
    assert.deepEqual(await read.execute({ path: found.files[0]!, offset: 2, limit: 1 }), page);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('find_files distinguishes no match, truncated results and a failed starting directory', async () => {
  const root = workspace();
  try {
    mkdirSync(join(root, 'src', 'nested'));
    writeFileSync(join(root, 'src', 'nested', 'app.ts'), '');
    writeFileSync(join(root, 'node_modules', 'pkg', 'app.ts'), '');
    const find = createFindFilesTool(root);
    const lookup = (args: unknown) => find.execute(find.inputSchema.parse(args));
    assert.deepEqual(await lookup({ name: 'app.ts', limit: 1 }), { files: ['src/app.ts'], truncated: true });
    assert.deepEqual(await lookup({ name: 'app.ts', path: 'src/nested', limit: 1 }), { files: ['src/nested/app.ts'], truncated: false });
    assert.deepEqual(await lookup({ name: 'APP.ts' }), { files: [], truncated: false });
    assert.throws(() => lookup({ name: '**/app.ts' }), /exact file name/i);
    await assert.rejects(async () => lookup({ name: 'app.ts', path: 'missing' }), { code: 'ENOENT' });
    await assert.rejects(async () => lookup({ name: 'app.ts', path: 'src/app.ts' }), { code: 'ENOTDIR' });
    await assert.rejects(async () => lookup({ name: 'app.ts', path: '..' }), /inside the configured workspace/);
    assert.deepEqual(await lookup({ name: 'app.ts' }), { files: ['src/app.ts', 'src/nested/app.ts'], truncated: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('find_files does not follow directory links outside the workspace', async () => {
  const root = workspace();
  const outside = mkdtempSync(join(tmpdir(), 'hiero-find-outside-'));
  try {
    writeFileSync(join(outside, 'unique.txt'), '');
    symlinkSync(outside, join(root, 'linked'), 'junction');
    const find = createFindFilesTool(root);
    const args = find.inputSchema.parse({ name: 'unique.txt' });
    assert.deepEqual(await find.execute(args), { files: [], truncated: false });
    await assert.rejects(async () => find.execute({ ...args, path: 'linked' }), /inside the configured workspace/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('list_dir pages with long names stay below the model result cap without omitting entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-long-names-'));
  try {
    const names = Array.from({ length: 100 }, (_, index) => `${String(index).padStart(3, '0')}-${'x'.repeat(170)}.txt`);
    for (const name of names) writeFileSync(join(root, name), '');
    const list = createListDirTool(root);
    const first = await list.execute(list.inputSchema.parse({}));
    assert.ok(JSON.stringify(first).length <= 16_000);
    assert.ok(first.nextOffset);
    const second = await list.execute(list.inputSchema.parse({ offset: first.nextOffset }));
    assert.ok(JSON.stringify(second).length <= 16_000);
    assert.deepEqual([...first.entries, ...second.entries].map(({ name }) => name), names);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('glob and grep support patterns without bypassing file scope; creation and patch reject stale input', async () => {
  const { createGlobTool, createGrepTool, createNewFileTool, createPatchFileTool } = await import('../src/basic-tools.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ToolGateway } = await import('../src/tool-gateway.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hiero-tool-additions-'));
  try {
    const tools = new ToolGateway();
    tools.register(createNewFileTool(root));
    tools.register(createPatchFileTool(root));
    tools.register(createGlobTool(root));
    tools.register(createGrepTool(root));
    const run = async (name: string, args: unknown) => (await tools.execute(name, args, 'test', 'auto')).result;
    await run('create_file', { path: 'nested/example.ts', content: 'item1\r\nitem2\r\n' });
    await run('create_file', { path: 'empty.ts', content: '' });
    await assert.rejects(run('create_file', { path: 'nested/example.ts', content: 'not written' }), /EEXIST/);
    await assert.rejects(tools.execute('glob', { path: '..', pattern: '**/*.ts' }, 'test', 'standard'), /inside the configured workspace/);
    assert.deepEqual(await run('glob', { pattern: '**/*.ts' }), { files: ['empty.ts', 'nested/example.ts'], truncated: false });
    const patch = '@@ -1,2 +1,2 @@\n item1\n-item2\n+item42\n';
    await run('apply_patch', { path: 'nested/example.ts', patch });
    assert.equal(await fs.readFile(path.join(root, 'nested/example.ts'), 'utf8'), 'item1\r\nitem42\r\n');
    await assert.rejects(run('apply_patch', { path: 'nested/example.ts', patch }), /Patch context does not match/);
    await assert.rejects(run('apply_patch', { path: 'nested/example.ts', patch: '@@\n-item42\n+item99' }), /numbered unified-diff hunk header/);
    await assert.rejects(run('grep', { path: 'empty.ts', query: 'item' }), /existing directory/);
    await assert.rejects(run('grep', { path: 'missing', query: 'item' }), /existing directory/);
    assert.deepEqual(await run('grep', { query: '^item[0-9]{2}$' }), { matches: [{ file: 'nested/example.ts', line: 2, text: 'item42' }], truncated: false });
    assert.deepEqual(await run('grep', { query: 'does-not-exist' }), { matches: [], truncated: false });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
