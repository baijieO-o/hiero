import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import { HieroRuntime } from '../src/hiero-runtime.js';
import { instanceDataDir } from '../src/instance-data.js';
import { startStaticServer } from '../src/static-server.js';

test('the workbench replays a CLI run that recovers from a missing report', { timeout: 30_000 }, async (t) => {
  const report = 'PRIVATE_FIXTURE_REPORT';
  const recruit = (id: string) => ({ type: 'recruit', member: { id, group: 'team', goal: 'Report the check' },
    replyGrant: { source: 'message', id: `reply-${id}` } });
  const wait = (from: string) => ({ type: 'wait_message', from });
  const turns = new Map<string, number>();
  let fixtureError: unknown;
  const model = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const { id } = JSON.parse(messages[1].content);
      const turn = (turns.get(id) ?? 0) + 1;
      turns.set(id, turn);
      let commands: object[] = [];
      if (id === 'root' && turn === 1) commands = [recruit('checker'), wait('checker')];
      if (id === 'root' && turn === 2) {
        assert.equal(JSON.parse(messages.at(-1).content).code, 'no_report');
        commands = [recruit('replacement'), wait('replacement')];
      }
      if (id === 'replacement' && turn === 1) commands = [{ type: 'message', target: 'root', text: report }];
      if (id === 'root' && turn === 3) assert.deepEqual(JSON.parse(messages.at(-1).content), {
        ok: true, result: { status: 'received', messages: [{ from: 'replacement', text: report }] },
      });

      const message = commands.length ? { content: '', tool_calls: commands.map((command, i) => ({
        id: `${id}-${turn}-${i}`, type: 'function', function: { name: 'organization', arguments: JSON.stringify(command) },
      })) } : { content: 'Done.' };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message }] }));
    } catch (cause) {
      fixtureError = cause;
      response.writeHead(500).end('Fixture failed');
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => model.close((error) => error ? reject(error) : resolve())));
  const modelAddress = model.address();
  assert.ok(modelAddress && typeof modelAddress !== 'string');

  const dir = await mkdtemp(join(tmpdir(), 'hiero-organization-replay-'));
  const file = join(dir, 'run.json');
  t.after(async () => { await unlink(file); await rmdir(dir); });
  await writeFile(file, JSON.stringify({ root: 'root', memberLimit: 3, turnLimit: 10, blueprint: {
    groups: ['team'], decisions: [], members: [{ id: 'root', group: 'team', goal: 'Reconcile fictional exhibit labels' }],
    grants: ['recruit', 'message'].map((action) => ({ id: action, holder: 'root', group: 'team', action, delegable: action === 'message' })),
  } }));
  const cli = fileURLToPath(new URL('../src/organization-governance-cli.js', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, file, '--public-trace'], {
    timeout: 8000, env: { ...process.env, HIERO_LLM_ENDPOINT: `http://127.0.0.1:${modelAddress.port}/v1`,
      HIERO_LLM_MODEL: 'fixture', HIERO_LLM_TOKENS: '' },
  }).catch((error: unknown) => { throw fixtureError ?? error; });
  assert.equal(stderr, '');
  assert.equal(turns.get('root'), 3);
  assert.doesNotMatch(stdout, /PRIVATE_FIXTURE_REPORT|no_report/);

  const web = startStaticServer(0);
  await once(web, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => web.close((error) => error ? reject(error) : resolve())));
  const webAddress = web.address();
  assert.ok(webAddress && typeof webAddress !== 'string');
  const browser = await chromium.launch({ channel: 'msedge', timeout: 8000 });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 780 } });
    page.setDefaultTimeout(5000);
    await page.routeWebSocket('**/*', (socket) => socket.close());
    const response = await page.goto(`http://127.0.0.1:${webAddress.port}/`);
    assert.equal(response?.status(), 200, 'Run npm.cmd run build:frontend before the replay test');
    await page.getByRole('button', { name: '协作大厅', exact: true }).click();
    const hall = page.getByRole('region', { name: '协作大厅' });
    await hall.getByRole('button', { name: '组织运行', exact: true }).click();
    await hall.getByLabel('组织运行记录').setInputFiles({ name: 'recovery.json', mimeType: 'application/json', buffer: Buffer.from(stdout) });
    await hall.getByText(/调度结束/).waitFor();
    const graph = hall.getByRole('region', { name: '组织成员关系图' });
    const rows = hall.getByRole('region', { name: '运行事件' }).locator('ol > li');
    const events = () => rows.evaluateAll((items) => items.map((item) => [item.getAttribute('value'), item.textContent]));
    const expected = [
      ['1', 'root · 招募 · checker：已执行'],
      ['2', 'root · 等待回报 · checker：开始等待'],
      ['3', 'root · 等待回报 · checker：未收到回报'],
      ['4', 'root · 招募 · replacement：已执行'],
      ['5', 'root · 等待回报 · replacement：开始等待'],
      ['6', 'root · 等待回报 · replacement：已收到回报'],
    ];
    assert.deepEqual(await events(), expected);
    for (const [member, start] of [['checker', 0], ['replacement', 3]] as const) {
      const node = graph.getByRole('button', { name: member, exact: true });
      const description = await node.getAttribute('aria-describedby');
      assert.ok(description);
      assert.equal(await graph.locator(`[id="${description}"]`).textContent(), '由 root 招募');
      await node.click();
      await hall.getByText('3 条事件', { exact: false }).waitFor();
      assert.deepEqual(await events(), expected.slice(start, start + 3));
    }
    await hall.getByRole('button', { name: '显示全部事件' }).click();
    await hall.getByText('6 条事件', { exact: true }).waitFor();
    assert.deepEqual(await events(), expected);

    await page.setViewportSize({ width: 560, height: 780 });
    const chat = page.getByRole('region', { name: '对话', exact: true });
    const debug = page.getByRole('region', { name: '调试控制台', exact: true });
    await chat.getByRole('button', { name: '收起对话侧栏' }).waitFor();
    await page.waitForFunction(() => {
      const chat = document.querySelector('[aria-label="对话"]')?.getBoundingClientRect();
      const debug = document.querySelector('[aria-label="调试控制台"]')?.getBoundingClientRect();
      return chat && debug && chat.width > 0 && chat.width <= 300 && chat.right <= debug.left + 1 && Math.abs(chat.top - debug.top) <= 1;
    });
    const chatBounds = await chat.boundingBox();
    const debugBounds = await debug.boundingBox();
    assert.ok(chatBounds && debugBounds, 'Both docked panels must be visible');
    assert.ok(chatBounds.width <= 300 && chatBounds.x + chatBounds.width <= debugBounds.x + 1 &&
      Math.abs(chatBounds.y - debugBounds.y) <= 1, JSON.stringify({ chatBounds, debugBounds }));
    const members = ['root', 'lead', 'checker', 'reviewer', 'deep-reviewer'];
    const deepTrace = { format: 'hiero-organization-trace-v1', root: 'root', status: 'settled', events: [
      ...members.slice(1).map((target, index) => ({ member: members[index], action: 'recruit', status: 'applied', target })),
      { member: 'root', action: 'recruit', status: 'applied', target: 'other' },
      { member: 'reviewer', action: 'wait_message', status: 'applied', target: 'deep-reviewer' },
    ] };
    await hall.getByLabel('组织运行记录').setInputFiles({ name: 'deep.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(deepTrace)) });
    const deep = graph.getByRole('button', { name: 'deep-reviewer', exact: true });
    await deep.waitFor();
    const graphWidth = await graph.evaluate((el) => el.clientWidth);
    assert.ok(graphWidth > 0 && graphWidth < await graph.evaluate((el) => el.scrollWidth), `Expected a horizontally scrollable graph, width: ${graphWidth}`);
    await deep.click();
    assert.equal(await deep.getAttribute('aria-pressed'), 'true');
    assert.ok(await graph.evaluate((el) => el.scrollLeft) > 0, 'Click must reach the horizontally clipped node');
    assert.deepEqual(await events(), [
      ['4', 'reviewer · 招募 · deep-reviewer：已执行'],
      ['6', 'reviewer · 等待回报 · deep-reviewer：已收到回报'],
    ]);
    await hall.getByRole('button', { name: '显示全部事件' }).click();
    await hall.getByText('6 条事件', { exact: true }).waitFor();
    assert.deepEqual((await events()).map(([number]) => number), ['1', '2', '3', '4', '5', '6']);
  } finally {
    await browser.close();
  }
});

test('the workbench runs an organization and keeps cancellation and reports on the initiating connection', { timeout: 30_000 }, async (t) => {
  const browser = await chromium.launch({ channel: 'msedge', timeout: 8000 });
  t.after(() => browser.close());
  const dir = await mkdtemp(join(tmpdir(), 'hiero-organization-live-'));
  const cwd = process.cwd();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(HIERO_|HOME$|USERPROFILE$)/i.test(key)));
  const report = 'PRIVATE_LIVE_FIXTURE_REPORT';
  let calls = 0;
  let lastTools: string[] = [];
  let selectedCapability: string | undefined;
  let selectedModel: string | undefined;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, tools, model: requestedModel } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls++;
    lastTools = tools.map((tool: { function: { name: string } }) => tool.function.name);
    const profile = JSON.parse(messages[1].content);
    selectedCapability = profile.capability;
    selectedModel = requestedModel;
    if (profile.task === 'Wait for cancellation') {
      response.once('close', () => model.emit('fixture-aborted'));
      model.emit('fixture-waiting');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: report } }] }));
  });
  t.after(async () => {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (/^(HIERO_|HOME$|USERPROFILE$)/i.test(key)) delete process.env[key];
    Object.assign(process.env, env);
    if (model.listening) {
      const closed = once(model, 'close');
      model.close();
      model.closeAllConnections();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  for (const key of Object.keys(env)) if (/^HIERO_/i.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, HIERO_LLM_ENDPOINT: `http://127.0.0.1:${address.port}/v1`, HIERO_LLM_MODEL: 'fixture' });
  process.chdir(dir);

  const runtime = new HieroRuntime(0, join(dir, 'state.db'));
  await mkdir(instanceDataDir(), { recursive: true });
  await writeFile(join(instanceDataDir(), 'organization-capabilities.json'), JSON.stringify({ tools: [], profiles: [
    { id: 'review-local', route: { kind: 'local', endpoint: `http://127.0.0.1:${address.port}/v1`, model: 'local-fixture' }, tools: [] },
    { id: 'review-default', route: { kind: 'default' }, tools: [], assign: ['review-local'] },
  ] }));
  const runtimePort = await runtime.listeningPort();
  const web = startStaticServer(0, undefined, runtimePort);
  await once(web, 'listening');
  const webAddress = web.address();
  assert.ok(webAddress && typeof webAddress !== 'string');
  const observer = new WebSocket(`ws://127.0.0.1:${runtimePort}`);
  const observed: string[] = [];
  observer.on('message', (message) => observed.push(String(message)));
  try {
    await once(observer, 'open');
    const page = await browser.newPage({ viewport: { width: 1100, height: 780 } });
    let activeRequestId: string | undefined;
    const catalogReplies: unknown[] = [];
    page.on('websocket', (socket) => {
      socket.on('framesent', ({ payload }) => {
        const message = JSON.parse(String(payload));
        if (message.type === 'organization_start') activeRequestId = message.request_id;
      });
      socket.on('framereceived', ({ payload }) => {
        const message = JSON.parse(String(payload));
        if (message.type === 'ORGANIZATION_LIVE' && message.payload.status === 'profiles') catalogReplies.push(message.payload.profiles);
      });
    });
    page.setDefaultTimeout(5000);
    assert.equal((await page.goto(`http://127.0.0.1:${webAddress.port}/`))?.status(), 200);
    await page.getByRole('button', { name: '协作大厅', exact: true }).click();
    const hall = page.getByRole('region', { name: '协作大厅' });
    await hall.getByRole('button', { name: '组织运行', exact: true }).click();
    await hall.getByText('启动模型组织运行', { exact: true }).click();
    await hall.getByRole('button', { name: '读取宿主能力配置' }).click();
    await hall.getByText('可选配置：2 项').waitFor();
    assert.deepEqual(catalogReplies, [[
      { id: 'review-local', route: 'local', model: 'local-fixture', tools: [], assign: [] },
      { id: 'review-default', route: 'default', model: 'fixture', tools: [], assign: ['review-local'] },
    ]]);
    await hall.getByRole('button', { name: '载入虚构盘点示例' }).click();
    await page.setViewportSize({ width: 560, height: 780 });
    await hall.getByLabel('模型与能力 · reviewer').selectOption('review-local');
    await hall.getByText('高级 JSON · 编辑成员、分组、授权和表决').click();
    const draft = hall.getByLabel('组织运行配置 JSON');
    assert.equal(JSON.parse(await draft.inputValue()).blueprint.members[1].capability, 'review-local');
    await page.setViewportSize({ width: 1100, height: 780 });
    const start = hall.getByRole('button', { name: '启动组织运行', exact: true });
    const input = (goal: string) => ({ root: 'root', memberLimit: 1, turnLimit: 2, blueprint: {
      groups: ['team'], decisions: [], members: [{ id: 'root', group: 'team', goal }], grants: [],
    } });
    await draft.fill(JSON.stringify({ ...input('Rejected fixture'), capabilities: ['file'] }));
    await start.click();
    await hall.getByRole('alert').getByText(/Unrecognized key/).waitFor();
    assert.equal(calls, 0);

    const unknown = input('Unapproved model route');
    await draft.fill(JSON.stringify({ ...unknown, blueprint: { ...unknown.blueprint, members: [{ ...unknown.blueprint.members[0], capability: 'unapproved' }] } }));
    await start.click();
    await hall.getByRole('alert').getByText(/Unknown organization capability profile/).waitFor();
    assert.equal(calls, 0);

    await draft.fill(JSON.stringify(input('Synthetic organization fixture')));
    await hall.getByLabel('模型与能力 · root').selectOption('review-local');
    await start.click();
    await hall.getByText(/调度结束/).waitFor();
    assert.equal(selectedCapability, 'review-local');
    assert.equal(selectedModel, 'local-fixture');
    assert.equal(await hall.getByText('启动成员报告（模型输出，未验收）').count(), 0);

    await draft.fill(JSON.stringify(input('Synthetic organization fixture')));
    await start.click();
    await hall.getByText(/调度结束/).waitFor();
    await hall.getByText('启动成员报告（模型输出，未验收）').click();
    await hall.getByText(report, { exact: true }).waitFor();
    assert.deepEqual(lastTools, ['read_messages']);

    const waiting = once(model, 'fixture-waiting');
    const aborted = once(model, 'fixture-aborted');
    await draft.fill(JSON.stringify(input('Wait for cancellation')));
    await start.click();
    await hall.getByText('组织正在运行…').waitFor();
    await waiting;
    assert.ok(activeRequestId);
    const denied = once(observer, 'message');
    observer.send(JSON.stringify({ type: 'organization_cancel', request_id: activeRequestId }));
    const [denial] = await denied;
    assert.deepEqual(JSON.parse(String(denial)), { type: 'ORGANIZATION_LIVE', payload: {
      request_id: activeRequestId, status: 'rejected', message: '没有可由当前连接取消的运行。',
    } });
    assert.equal(observed.filter((message) => message.includes('ORGANIZATION_LIVE') || message.includes(report)).length, 1);
    await hall.getByRole('button', { name: '取消组织运行' }).click();
    await hall.getByText(/已取消/).waitFor();
    await aborted;
    assert.equal(calls, 3);

    const waitingOnDisconnect = once(model, 'fixture-waiting');
    const abortedOnDisconnect = once(model, 'fixture-aborted');
    await start.click();
    await waitingOnDisconnect;
    await page.close();
    await abortedOnDisconnect;

    const restarted = once(observer, 'message');
    observer.send(JSON.stringify({ type: 'organization_start', request_id: 'after-disconnect', json: JSON.stringify(input('New fixture')) }));
    const [running] = await restarted;
    assert.equal(JSON.parse(String(running)).payload.status, 'running');
    const [finished] = await once(observer, 'message');
    assert.equal(JSON.parse(String(finished)).payload.report, report);
    assert.equal(calls, 5);
    assert.equal(observed.filter((message) => message.includes('ORGANIZATION_LIVE')).length, 3);
  } finally {
    observer.terminate();
    await runtime.close();
    await new Promise<void>((resolve, reject) => web.close((error) => error ? reject(error) : resolve()));
  }
});
