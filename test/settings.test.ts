import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HieroRuntime } from '../src/hiero-runtime.js';
import { SecretStore } from '../src/secret-store.js';

test('saveModelSettings keeps existing tokens when the token field is blank', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-save-'));
  const previous = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS, model: process.env.HIERO_LLM_MODEL };
  process.env.HIERO_LLM_TOKENS = 'kept-one,kept-two';
  const runtime = new HieroRuntime(0);
  runtime.secrets = new SecretStore(join(root, 'store'));
  runtime.secrets.set('HIERO_LLM_TOKENS', 'kept-one,kept-two');
  try {
    const saved = runtime.saveModelSettings({ endpoint: 'https://save.test/v1', model: 'save-model', tokens: '' }, root);
    assert.equal(saved.endpoint, 'https://save.test/v1/chat/completions');
    assert.equal(saved.model, 'save-model');
    assert.equal(saved.token_count, 2);
    const text = readFileSync(join(root, '.env'), 'utf8');
    assert.ok(!text.includes('kept-one'), 'tokens must not be written to .env');
    assert.ok(text.includes('HIERO_LLM_ENDPOINT=https://save.test/v1/chat/completions'));
    assert.equal(runtime.secrets.get('HIERO_LLM_TOKENS'), 'kept-one,kept-two');
  } finally {
    await runtime.close();
    for (const [key, value] of Object.entries({ HIERO_LLM_ENDPOINT: previous.endpoint, HIERO_LLM_TOKENS: previous.tokens, HIERO_LLM_MODEL: previous.model })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('saveModelSettings persists the global protocol and normalizes the endpoint for it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-protocol-'));
  const previous = { endpoint: process.env.HIERO_LLM_ENDPOINT, protocol: process.env.HIERO_LLM_PROTOCOL, tokens: process.env.HIERO_LLM_TOKENS };
  const runtime = new HieroRuntime(0);
  runtime.secrets = new SecretStore(join(root, 'store'));
  try {
    const saved = runtime.saveModelSettings({ endpoint: 'https://anthropic.test', protocol: 'anthropic', model: 'claude-x', tokens: 'k1' }, root);
    assert.equal(saved.protocol, 'anthropic');
    assert.equal(saved.endpoint, 'https://anthropic.test/v1/messages');
    const text = readFileSync(join(root, '.env'), 'utf8');
    assert.ok(text.includes('HIERO_LLM_PROTOCOL=anthropic'));
    assert.equal(runtime.readModelSettings().protocol, 'anthropic');

    const fallback = runtime.saveModelSettings({ endpoint: 'https://plain.test/v1', protocol: 'bogus', model: 'm', tokens: '' }, root);
    assert.equal(fallback.protocol, 'openai');
    assert.equal(fallback.endpoint, 'https://plain.test/v1/chat/completions');
  } finally {
    await runtime.close();
    for (const [key, value] of Object.entries({ HIERO_LLM_ENDPOINT: previous.endpoint, HIERO_LLM_PROTOCOL: previous.protocol, HIERO_LLM_TOKENS: previous.tokens })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('readModelSettings reports token count without exposing token values', async () => {
  const previous = { endpoint: process.env.HIERO_LLM_ENDPOINT, tokens: process.env.HIERO_LLM_TOKENS, model: process.env.HIERO_LLM_MODEL };
  process.env.HIERO_LLM_ENDPOINT = 'https://example.test/v1';
  process.env.HIERO_LLM_TOKENS = 'secret-one, secret-two';
  process.env.HIERO_LLM_MODEL = 'demo-model';
  const runtime = new HieroRuntime(0);
  try {
    const settings = runtime.readModelSettings();
    assert.equal(settings.endpoint, 'https://example.test/v1');
    assert.equal(settings.model, 'demo-model');
    assert.equal(settings.token_count, 2);
    assert.ok(!JSON.stringify(settings).includes('secret'));
  } finally {
    await runtime.close();
    for (const [key, value] of Object.entries({ HIERO_LLM_ENDPOINT: previous.endpoint, HIERO_LLM_TOKENS: previous.tokens, HIERO_LLM_MODEL: previous.model })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('settings persist exact and base addresses and reject invalid URLs before writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hiero-endpoint-'));
  const keys = ['HIERO_LLM_ENDPOINT', 'HIERO_LLM_ENDPOINT_MODE', 'HIERO_LLM_PROTOCOL', 'HIERO_LLM_MODEL', 'HIERO_LLM_TOKENS', 'HIERO_LLM_TASK_MODELS'];
  const previous = keys.map((key) => [key, process.env[key]] as const);
  const runtime = new HieroRuntime(0);
  runtime.secrets = new SecretStore(join(root, 'store'));
  try {
    const endpoint = 'https://save.test/custom/?version=1&tag=a%20b';
    const input = { endpoint, protocol: 'openai', model: 'demo', tokens: '' };
    const saved = runtime.saveModelSettings({ ...input, endpoint_mode: 'exact' }, root);
    assert.equal(saved.endpoint, endpoint);
    assert.equal(saved.endpoint_mode, 'exact');
    const path = join(root, '.env');
    const text = readFileSync(path, 'utf8');
    assert.ok(text.includes(`HIERO_LLM_ENDPOINT=${endpoint}\n`));
    assert.ok(text.includes('HIERO_LLM_ENDPOINT_MODE=exact\n'));
    assert.throws(() => runtime.saveModelSettings({ ...input, endpoint: 'https://save.test/path#fragment', endpoint_mode: 'exact' }, root), /片段/);
    assert.equal(readFileSync(path, 'utf8'), text);
    const base = runtime.saveModelSettings({ ...input, endpoint: 'https://save.test/v1', endpoint_mode: 'base' }, root);
    assert.equal(base.endpoint, 'https://save.test/v1');
    assert.equal(runtime.readModelSettings().endpoint_mode, 'base');
  } finally {
    await runtime.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true });
  }
});
