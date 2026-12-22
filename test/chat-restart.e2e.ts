import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

test('backend restart during approval preserves chat without replaying the pending edit', { timeout: 45_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hiero-chat-restart-'));
  const profile = join(workspace, 'profile');
  const note = join(workspace, 'note.txt');
  await mkdir(profile);
  await writeFile(note, 'unchanged');
  const configPath = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { userConfigPath } from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)}; console.log(userConfigPath());`,
  ], { cwd: workspace, env: { ...process.env, HOME: profile, USERPROFILE: profile }, encoding: 'utf8' }).trim();
  await mkdir(join(configPath, '..'), { recursive: true });
  await writeFile(configPath, JSON.stringify({ chat: { name: 'Handbook Guide' } }));

  const firstPrompt = 'Report the fixture status.';
  const reply = 'The fixture is ready.';
  const editPrompt = 'Change the fixture note after approval.';
  const modelRequests: unknown[] = [];
  let fixtureError: unknown;
  const model = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: Array<{ role: string; content: unknown }> };
      assert.match(String(body.messages[0]?.content), /^You are Handbook Guide, a helpful AI assistant\./);
      const prompt = body.messages.filter((message) => message.role === 'user').at(-1)?.content;
      modelRequests.push(prompt);
      assert.equal(request.url, '/v1/chat/completions');
      assert.deepEqual(modelRequests, [firstPrompt, editPrompt].slice(0, modelRequests.length));
      const message = prompt === firstPrompt ? { role: 'assistant', content: reply } : {
        role: 'assistant', content: '', tool_calls: [{ id: 'pending-edit', type: 'function', function: {
          name: 'edit_file', arguments: JSON.stringify({ path: 'note.txt', old_string: 'unchanged', new_string: 'unapproved change' }),
        } }],
      };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'fixture', choices: [{ message }] }));
    } catch (cause) {
      fixtureError = cause;
      response.writeHead(500).end('Fixture request failed');
    }
  });

  let runtime: ReturnType<typeof start> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await runtime?.stop();
      } finally {
        if (model.listening) {
          const closed = once(model, 'close');
          model.close();
          model.closeAllConnections();
          await closed;
        }
        await rm(workspace, { recursive: true, force: true });
      }
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIERO_'))),
    HOME: profile, USERPROFILE: profile, HIERO_LLM_ENDPOINT: `http://127.0.0.1:${address.port}/v1`,
    HIERO_LLM_TOKENS: '', HIERO_LLM_MODEL: 'fixture',
  };
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));

  function start(wsPort = 0, uiPort = 0) {
    const child = spawn(process.execPath, [entry, '--no-open'], {
      cwd: workspace, env: { ...env, HIERO_WS_PORT: String(wsPort), HIERO_UI_PORT: String(uiPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
    const ready = (async () => {
      try {
        for await (const [chunk] of on(child.stdout, 'data', { close: ['end'], signal: AbortSignal.timeout(8000) })) {
          stdout += String(chunk);
          const ws = /Hiero runtime listening on ws:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(stdout)?.[1];
          const ui = /Hiero UI: http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(stdout)?.[1];
          if (ws && ui) return { ws: Number(ws), ui: Number(ui) };
        }
      } catch (cause) {
        throw new Error(`Runtime not ready:\n${stdout}\n${stderr}`, { cause });
      }
      throw new Error(`Runtime exited before advertising its ports:\n${stdout}\n${stderr}`);
    })();
    return {
      ready: Promise.race([ready, closed.then(([code]) => { throw new Error(`Runtime exited with ${code}:\n${stdout}\n${stderr}`); })]),
      async stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      },
    };
  }

  try {
    runtime = start();
    const { ws, ui } = await runtime.ready;
    browser = await chromium.launch({ channel: 'msedge', timeout: 8000 });
    const page = await browser.newPage({ viewport: { width: 1100, height: 780 } });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    const frames: Array<{ type: string; request_id?: string }> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).port === String(ws)) {
        socket.on('framesent', ({ payload }) => frames.push(JSON.parse(String(payload))));
      }
    });
    assert.equal((await page.goto(`http://127.0.0.1:${ui}`))?.status(), 200);
    const chat = page.getByRole('tabpanel', { name: '对话' });
    await chat.locator('.chat-title-actions').getByRole('button', { name: '重命名' }).click();
    const title = chat.locator('.chat-rename-input');
    await title.fill('Restart fixture');
    await title.press('Enter');
    const send = async (text: string) => {
      await chat.getByRole('textbox', { name: '聊天草稿' }).fill(text);
      await chat.getByRole('button', { name: '发送', exact: true }).click();
    };

    await send(firstPrompt);
    await chat.getByText(reply, { exact: true }).waitFor();
    await send(editPrompt);
    const approval = page.getByRole('alertdialog').filter({ hasText: 'edit_file' });
    await approval.getByText('+ unapproved change', { exact: false }).waitFor();
    const pending = frames.filter((frame) => frame.type === 'chat').at(-1)?.request_id;
    assert.ok(pending);
    assert.deepEqual(modelRequests, [firstPrompt, editPrompt]);
    assert.equal(await readFile(note, 'utf8'), 'unchanged');

    await runtime.stop();
    runtime = start(ws, ui);
    assert.deepEqual(await runtime.ready, { ws, ui });
    await chat.getByText('未找到该请求的记录，可能后端已重启，请重试。', { exact: false }).first().waitFor();
    await approval.waitFor({ state: 'hidden' });
    await page.reload();
    for (const text of [firstPrompt, reply, editPrompt]) await chat.getByText(text, { exact: true }).waitFor();
    assert.equal(await approval.count(), 0);
    assert.ok(frames.some((frame) => frame.type === 'chat_attach' && frame.request_id === pending));
    assert.equal(frames.filter((frame) => frame.type === 'chat').length, 2);
    assert.ok(!frames.some((frame) => frame.type === 'approval_response'));
    assert.deepEqual(modelRequests, [firstPrompt, editPrompt]);
    assert.equal(await readFile(note, 'utf8'), 'unchanged');
    assert.deepEqual(errors, []);
  } catch (cause) {
    throw fixtureError ?? cause;
  }
});
