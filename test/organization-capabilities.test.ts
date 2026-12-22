import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { buildOrganizationCapabilities } from '../src/organization-capabilities.js';
import { runGovernedOrganization } from '../src/organization-governance-model.js';
import type { CompletionGateway, ModelMessage } from '../src/model-gateway.js';

const response = (calls: [string, unknown][] = [], content = '') => ({ model: 'fixture', token_id: '', content, tool_calls: calls.map(([name, args], index) => ({
  id: `call-${index}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
})) });

test('recruited capabilities isolate file and Skill data from the network role and deny unauthorized assignments', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hiero-org-caps-'));
  await writeFile(join(workspace, 'inventory.txt'), 'private inventory fixture');
  const skill = join(workspace, '.agent', 'skills', 'audit');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), 'private skill fixture');
  t.after(async () => {
    await unlink(join(workspace, 'inventory.txt'));
    await unlink(join(skill, 'SKILL.md'));
    for (const dir of [skill, join(workspace, '.agent', 'skills'), join(workspace, '.agent'), workspace]) await rmdir(dir);
  });
  const local: { model: string; messages: ModelMessage[] }[] = [];
  const server = createServer(async (request, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    local.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const calls: [string, unknown][] = local.length === 1 ? [
      ['use_capability', { id: 'inventory', args: {} }], ['use_capability', { id: 'audit', args: {} }],
      ['use_capability', { id: 'web', args: { query: 'not sent' } }],
      ['organization', { type: 'message', target: 'lead', text: 'private outbound fixture' }],
      ['organization', { type: 'update', change: { target: 'lead', field: 'goal', revision: 0, value: 'private update fixture' } }],
    ] : [];
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: response(calls, 'private final fixture') }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const publicHistory: ModelMessage[] = [];
  const recruit = (id: string, capability: string) => ({ type: 'recruit', member: { id, group: 'g', goal: 'fixture', capability } });
  const gateway: CompletionGateway = { async complete(_task, request) {
    const messages = request.messages!;
    publicHistory.push(...messages);
    const profile = JSON.parse(messages[1]!.content);
    if (messages.length === 2 && profile.id === 'lead') return response([
      ['organization', recruit('research', 'web')], ['organization', recruit('reader', 'data')], ['organization', recruit('forbidden', 'other')],
      ['organization', { type: 'grant', source: 'message', id: 'reader-report', holder: 'reader', scope: { action: 'message', group: 'g', target: 'lead' } }],
      ['organization', { type: 'grant', source: 'recruit', id: 'research-recruit', holder: 'research', scope: { action: 'recruit', group: 'g' } }],
      ['organization', { type: 'wait_message', from: 'reader' }],
    ]);
    if (messages.length === 2 && profile.id === 'research') {
      assert.match(request.tools!.find((tool) => tool.function.name === 'use_capability')!.function.description!, /web \(search\)/);
      assert.doesNotMatch(JSON.stringify(request.tools), /inventory|audit/);
      return response([['use_capability', { id: 'inventory', args: {} }], ['organization', recruit('other-reader', 'data')]]);
    }
    return response([], 'public final');
  } };
  const { profiles, close } = buildOrganizationCapabilities({ tools: [
    { id: 'inventory', kind: 'file', path: 'inventory.txt' }, { id: 'audit', kind: 'skill', name: 'audit' }, { id: 'web', kind: 'search' },
  ], profiles: [
    { id: 'lead', route: { kind: 'default' }, tools: [], assign: ['data', 'web'] },
    { id: 'web', route: { kind: 'default' }, tools: ['web'] },
    { id: 'data', route: { kind: 'local', model: 'local-fixture', endpoint: `http://127.0.0.1:${address.port}/v1` }, tools: ['inventory', 'audit'] },
    { id: 'other', route: { kind: 'default' }, tools: [] },
  ] }, workspace, { model: 'fixture', gateway });
  t.after(close);
  const grants = ['recruit', 'message'].map((action) => ({ id: action, holder: 'lead', action, group: 'g', delegable: true }));
  const run = await runGovernedOrganization({ blueprint: { groups: ['g'], members: [{ id: 'lead', group: 'g', goal: 'fixture', capability: 'lead' }], grants, decisions: [] },
    root: 'lead', workspace, gateway, model: 'fixture', memberLimit: 5, turnLimit: 12, signal: AbortSignal.timeout(5000), capabilities: profiles });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.equal(local.length, 2);
  assert.equal(local[1]!.model, 'local-fixture');
  const replies = local[1]!.messages.filter((message) => message.role === 'tool').map((message) => JSON.parse(message.content));
  assert.deepEqual(replies.slice(0, 2), [{ ok: true, result: 'private inventory fixture' }, { ok: true, result: 'private skill fixture' }]);
  assert.match(replies[2].error, /Capability denied/);
  assert.match(replies[3].error, /cannot leave/);
  assert.match(replies[4].error, /cannot modify/);
  assert.doesNotMatch(JSON.stringify([publicHistory, run]), /private \w+ fixture/);
  assert.ok(run.events.some((e) => e.member === 'lead' && e.action === 'recruit' && e.status === 'denied'));
  assert.ok(run.events.some((e) => e.member === 'lead' && e.action === 'wait_message' && e.status === 'denied'));
  assert.ok(run.events.some((e) => e.member === 'research' && e.action === 'recruit' && e.status === 'denied'));
  assert.equal(run.events.filter((e) => e.action === 'grant' && e.status === 'applied').length, 2);
  assert.ok(run.events.some((e) => e.member === 'research' && e.action === 'use_capability' && e.status === 'denied'));
});

test('private routes reject network tools, and default routes reject files and private Skills', () => {
  const primary = { model: 'fixture', gateway: { async complete() { throw new Error('unexpected model call'); } } };
  const tools = [{ id: 'private', kind: 'file', path: 'inventory.txt' }, { id: 'audit', kind: 'skill', name: 'audit' }, { id: 'search', kind: 'search' }];
  for (const alias of ['private', 'audit']) {
    assert.throws(() => buildOrganizationCapabilities({ tools, profiles: [{ id: 'default', route: { kind: 'default' }, tools: [alias] }] }, '.', primary), /Invalid organization tool/);
  }
  const local = { kind: 'local', model: 'fixture', endpoint: 'http://127.0.0.1:1/v1' };
  assert.throws(() => buildOrganizationCapabilities({ tools, profiles: [{ id: 'local', route: local, tools: ['search'] }] }, '.', primary), /Invalid organization tool/);
  assert.throws(() => buildOrganizationCapabilities({ tools, profiles: [{ id: 'local', route: { ...local, endpoint: 'http://192.0.2.1/v1' }, tools: [] }] }, '.', primary), /numeric loopback/);
});

test('local model redirects fail without following the redirect or falling back to a default model', async (t) => {
  const paths: (string | undefined)[] = [];
  const server = createServer((request, res) => {
    paths.push(request.url);
    res.writeHead(307, { location: '/unexpected' }).end();
  });

  test('network capabilities send only the configured page and the validated search query', async (t) => {
    const requests = t.mock.method(globalThis, 'fetch', async (input: URL) => {
      if (input.pathname === '/start') return new Response(null, { status: 302, headers: { location: '/article' } });
      if (input.pathname === '/article') return new Response('<main>fixture page</main>', { headers: { 'content-type': 'text/html' } });
      if (input.pathname === '/redirect') return new Response(null, { status: 302, headers: { location: 'https://8.8.4.4/blocked' } });
      assert.equal(input.hostname, 'api.search.brave.com');
      assert.equal(input.searchParams.get('q'), 'fictional exhibits');
      return Response.json({ web: { results: [{ title: 'fixture', url: 'https://example.test', description: 'fixture result' }] } });
    });
    const { profiles, close } = buildOrganizationCapabilities({ tools: [
      { id: 'fixed', kind: 'page', url: 'https://8.8.8.8/start' }, { id: 'redirect', kind: 'page', url: 'https://8.8.8.8/redirect' }, { id: 'search', kind: 'search' },
    ], profiles: [{ id: 'web', route: { kind: 'default' }, tools: ['fixed', 'redirect', 'search'] }] }, '.',
    { model: 'fixture', gateway: { async complete() { throw new Error('unexpected model call'); } } }, 'fixture-key');
    t.after(close);
    const tools = profiles.get('web')!.tools;
    const signal = AbortSignal.timeout(5000);
    await assert.rejects(async () => tools.get('fixed')!.run({ url: 'https://example.test' }, signal), /Unrecognized key/);
    assert.match(JSON.stringify(await tools.get('fixed')!.run({}, signal)), /fixture page/);
    await assert.rejects(async () => tools.get('redirect')!.run({}, signal), /outside its configured origin/);
    assert.match(JSON.stringify(await tools.get('search')!.run({ query: 'fictional exhibits' }, signal)), /fixture result/);
    assert.deepEqual(requests.mock.calls.map(({ arguments: [url] }) => {
      assert.ok(url instanceof URL);
      return url.pathname;
    }), ['/start', '/article', '/redirect', '/res/v1/web/search']);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  let fallbacks = 0;
  const gateway: CompletionGateway = { async complete() { fallbacks++; return response([], 'unexpected fallback'); } };
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const { profiles, close } = buildOrganizationCapabilities({ tools: [], profiles: [{ id: 'local', route: { kind: 'local', model: 'fixture', endpoint }, tools: [] }] }, '.', { model: 'fixture', gateway });
  t.after(close);
  const blueprint = { groups: ['g'], decisions: [], grants: [], members: [{ id: 'root', group: 'g', goal: 'fixture', capability: 'local' }] };
  const run = await runGovernedOrganization({ blueprint, root: 'root', workspace: '.', gateway, model: 'fixture', memberLimit: 1, turnLimit: 1, signal: AbortSignal.timeout(5000), capabilities: profiles });
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'Local organization model failed.');
  assert.deepEqual(paths, ['/v1/chat/completions']);
  assert.equal(fallbacks, 0);
});
