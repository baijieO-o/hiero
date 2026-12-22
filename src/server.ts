#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultFrontendDir, startStaticServer } from './static-server.js';
import { HieroRuntime } from './hiero-runtime.js';
import { loadLocalLlmEnv, migrateEnvSecrets } from './llm-env.js';
import { parseTokenList } from './model-gateway.js';
import { SecretStore } from './secret-store.js';
import { initializeInstanceDataDir } from './instance-data.js';

function readPort(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) {
    throw new Error(`${name} must be an integer between 0 and 65535`);
  }
  return Number(value);
}

async function main(): Promise<void> {
  const wsPort = readPort('HIERO_WS_PORT', 8080);
  const uiPort = readPort('HIERO_UI_PORT', 5173);
  const openUi = process.argv.includes('--open') && !process.argv.includes('--no-open');
  const frontendDir = defaultFrontendDir();
  const hasFrontend = existsSync(join(frontendDir, 'index.html'));
  if (openUi && !hasFrontend) throw new Error('Built UI not found; run npm run build:frontend first');

  const dataDir = initializeInstanceDataDir();
  const secretStore = new SecretStore();
  const migrated = migrateEnvSecrets(secretStore);
  if (migrated.length > 0) console.log(`Moved to encrypted store: ${migrated.join(', ')} (backup: .env.bak)`);
  loadLocalLlmEnv(process.cwd(), secretStore);
  const runtime = new HieroRuntime(wsPort);
  const runtimePort = await runtime.listeningPort();
  const uiServer = hasFrontend ? startStaticServer(uiPort, frontendDir, runtimePort) : undefined;
  let uiUrl: string | undefined;
  if (uiServer) {
    await once(uiServer, 'listening');
    const address = uiServer.address();
    if (!address || typeof address === 'string') throw new Error('UI has no TCP listening address');
    uiUrl = `http://127.0.0.1:${address.port}`;
  }

  process.once('SIGINT', async () => {
    uiServer?.close();
    await runtime.close();
    process.exit(0);
  });

  runtime.startMcpServers();
  console.log(`Hiero instance data: ${dataDir}`);
  console.log(`Hiero runtime listening on ws://127.0.0.1:${runtimePort}`);
  if (uiUrl) console.log(`Hiero UI: ${uiUrl}`);
  console.log(`LLM model: ${process.env.HIERO_LLM_MODEL ?? 'not configured'}; tokens loaded: ${parseTokenList(process.env.HIERO_LLM_TOKENS).length}`);
  if (openUi && uiUrl) {
    const url = uiUrl;
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], (error) => {
      if (error) console.error(`Could not open the browser. Open ${url} manually: ${error.message}`);
    });
  }
}

await main().catch((error: unknown) => {
  console.error('Hiero startup failed:', error);
  process.exit(1);
});
