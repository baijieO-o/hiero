import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { defaultFrontendDir } from '../src/static-server.js';

test('built workbenches advertise independent runtimes and persist storage settings per copy', {
  skip: !existsSync(join(defaultFrontendDir(), 'index.html')) && 'Run npm run build:frontend first',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-startup-'));
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const children: Array<{ process: ChildProcess; closed: Promise<unknown> }> = [];

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIERO_')));

  async function start(name: string, override?: string) {
    const cwd = join(root, name);
    await mkdir(cwd, { recursive: true });
    const child = spawn(process.execPath, ['--no-warnings', entry], {
      cwd,
      env: { ...env, USERPROFILE: root, HOME: root, HIERO_WS_PORT: '0', HIERO_UI_PORT: '0', HIERO_DATA_ROOT: override },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close').catch(() => undefined);
    children.push({ process: child, closed });
    return new Promise<{ runtimePort: string; uiUrl: string; dataDir: string; stop: () => Promise<unknown> }>((resolve, reject) => {
      let output = '';
      let errors = '';
      const timeout = setTimeout(() => reject(new Error(`Startup timed out for ${name}: ${errors}`)), 10_000);
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
      child.once('close', (code) => { clearTimeout(timeout); reject(new Error(`${name} exited with ${code}: ${errors}`)); });
      child.stderr.on('data', (chunk) => { errors += chunk; });
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const runtimePort = /Hiero runtime listening on ws:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(output)?.[1];
        const uiUrl = /Hiero UI: (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(output)?.[1];
        const dataDir = /Hiero instance data: ([^\r\n]+)\r?\n/.exec(output)?.[1];
        if (!runtimePort || !uiUrl || !dataDir) return;
        clearTimeout(timeout);
        resolve({ runtimePort, uiUrl, dataDir, stop: () => { child.kill(); return closed; } });
      });
    });
  }

  async function storageRequest(server: Awaited<ReturnType<typeof start>>, request: object) {
    const ws = new WebSocket(`ws://127.0.0.1:${server.runtimePort}`, { origin: server.uiUrl, handshakeTimeout: 5000 });
    try {
      await once(ws, 'message', { signal: AbortSignal.timeout(5000) });
      const pending = once(ws, 'message', { signal: AbortSignal.timeout(5000) });
      ws.send(JSON.stringify(request));
      const [event] = await pending;
      const message = JSON.parse(event.toString());
      assert.equal(message.type, 'STORAGE_SETTINGS');
      return message.payload;
    } finally {
      ws.terminate();
    }
  }

  try {
    const a = await start('a');
    const b = await start('b');
    assert.notEqual(a.uiUrl, b.uiUrl);
    assert.notEqual(a.runtimePort, b.runtimePort);
    for (const { runtimePort, uiUrl } of [a, b]) {
      const ui = await fetch(uiUrl, { signal: AbortSignal.timeout(5000) });
      assert.equal(ui.status, 200);
      const html = await ui.text();
      const servedPort = /<meta name="hiero-runtime-port" content="(\d+)">/.exec(html)?.[1];
      assert.equal(servedPort, runtimePort);
      const health = await fetch(`http://127.0.0.1:${servedPort}/health`, { signal: AbortSignal.timeout(5000) });
      assert.equal(health.status, 200);
      const ws = new WebSocket(`ws://127.0.0.1:${servedPort}`, { origin: uiUrl, handshakeTimeout: 5000 });
      try {
        const [message] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) });
        assert.equal(JSON.parse(message.toString()).type, 'SNAPSHOT');
        const request = async (payload: object) => {
          const response = once(ws, 'message', { signal: AbortSignal.timeout(5000) });
          ws.send(JSON.stringify(payload));
          const [event] = await response;
          const message = JSON.parse(event.toString());
          assert.equal(message.type, 'HOT_PLUG_RESULT');
          return message.payload;
        };
        const capabilities = await request({ type: 'hot_plug_list' });
        assert.equal(capabilities.ok, true);
        assert.equal('adapters' in capabilities, false);
        assert.ok(Array.isArray(capabilities.servers));
        assert.ok(Array.isArray(capabilities.skills));
        assert.ok(capabilities.tools.some((tool: { name: string }) => tool.name === 'read_file'));
        assert.ok(capabilities.tools.some((tool: { name: string }) => tool.name === 'find_files'));
        const retired = await request({ type: 'hot_plug_set', kind: 'adapter', name: 'read_file', enabled: false });
        assert.equal(retired.ok, false);
        const after = await request({ type: 'hot_plug_list' });
        assert.deepEqual(after.tools, capabilities.tools);
      } finally {
        ws.terminate();
      }
    }
    await t.test('storage switch takes effect after restart without migrating state or changing copies', async () => {
      const defaultRoot = join(root, '.hiero-zero');
      const selected = join(root, 'custom data');
      const settingsFile = join(defaultRoot, 'storage-settings', `${basename(a.dataDir)}.json`);
      const fixture = 'fixture-old-data';
      await writeFile(join(a.dataDir, fixture), 'unchanged');
      const get = { type: 'storage_settings_get' };
      const save = (root: unknown) => ({ type: 'storage_settings_save', root });
      assert.deepEqual(await storageRequest(a, get), { ok: true, saved: false, activeDirectory: a.dataDir, environmentOverride: false, savedRoot: null, defaultRoot });
      assert.deepEqual(await storageRequest(a, save(selected)), { ok: true, saved: true, activeDirectory: a.dataDir, environmentOverride: false, savedRoot: selected, defaultRoot });
      assert.equal(existsSync(join(selected, 'instances', basename(a.dataDir), 'hiero.db')), false);
      const invalidRoots = ['relative', join(a.dataDir, fixture), undefined];
      if (process.platform === 'win32') invalidRoots.push('\\drive-relative', '\\\\remote\\share');
      for (const invalid of invalidRoots) assert.equal((await storageRequest(a, save(invalid))).ok, false, String(invalid));
      assert.equal((await storageRequest(a, get)).activeDirectory, a.dataDir);
      assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')), selected);
      await b.stop();
      const other = await start('b');
      assert.equal(other.dataDir, b.dataDir);
      assert.equal((await storageRequest(other, get)).savedRoot, null);
      await a.stop();
      const overridden = await start('a', join(root, 'override'));
      assert.deepEqual(await storageRequest(overridden, get), { ok: true, saved: false, activeDirectory: join(root, 'override', 'instances', basename(a.dataDir)), environmentOverride: true, savedRoot: selected, defaultRoot });
      await overridden.stop();
      const switched = await start('a');
      assert.equal(switched.dataDir, join(selected, 'instances', basename(a.dataDir)));
      assert.equal(existsSync(join(switched.dataDir, 'hiero.db')), true);
      assert.equal(existsSync(join(switched.dataDir, fixture)), false);
      assert.equal(await readFile(join(a.dataDir, fixture), 'utf8'), 'unchanged');
      assert.deepEqual(await storageRequest(switched, save(null)), { ok: true, saved: true, activeDirectory: switched.dataDir, environmentOverride: false, savedRoot: null, defaultRoot });
      await switched.stop();
      const restored = await start('a');
      assert.equal(restored.dataDir, a.dataDir);
    });
  } finally {
    for (const child of children) child.process.kill();
    await Promise.all(children.map((child) => child.closed));
    await rm(root, { recursive: true, force: true });
  }
});
