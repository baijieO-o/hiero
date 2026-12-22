import { strict as assert } from 'node:assert';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { McpToolClient } from '../src/mcp-client.js';
import { buildOrganizationCapabilities } from '../src/organization-capabilities.js';

function echoServer(): McpServer {
  const server = new McpServer({ name: 'echo-test', version: '1.0.0' });
  server.registerTool('echo', { description: 'Echoes the input text', inputSchema: { text: z.string() } }, async ({ text }) => ({
    content: [{ type: 'text', text: `echo:${text}` }],
  }));
  return server;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    request.on('data', (chunk) => { data += chunk; });
    request.on('end', () => {
      try { resolve(data ? JSON.parse(data) : undefined); } catch (cause) { reject(cause); }
    });
    request.on('error', reject);
  });
}

async function serveSse(): Promise<{ url: string; close: () => Promise<void> }> {
  const transports = new Map<string, SSEServerTransport>();
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', response);
      transports.set(transport.sessionId, transport);
      response.on('close', () => transports.delete(transport.sessionId));
      await echoServer().connect(transport);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/messages') {
      const transport = transports.get(url.searchParams.get('sessionId') ?? '');
      if (!transport) { response.writeHead(404).end(); return; }
      await transport.handlePostMessage(request, response, await readBody(request));
      return;
    }
    response.writeHead(404).end();
  });
  const base = await listen(server);
  return { url: `${base}/sse`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function serveStreamableHttp(createMcp = echoServer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (new URL(request.url ?? '/', 'http://127.0.0.1').pathname !== '/mcp') { response.writeHead(404).end(); return; }
    const transport = new StreamableHTTPServerTransport({});
    response.on('close', () => { void transport.close(); });
    await createMcp().connect(transport);
    await transport.handleRequest(request, response, await readBody(request));
  });
  const base = await listen(server);
  return { url: `${base}/mcp`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test('organization MCP binds fixed arguments to the named server and never starts stdio', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hiero-org-mcp-'));
  const dir = join(workspace, '.hiero');
  await mkdir(dir);
  const configFile = join(dir, 'mcp.json');
  let unusedConnections = 0;
  const unused = await serveStreamableHttp(() => { unusedConnections++; return echoServer(); });
  const remote = await serveStreamableHttp();
  t.after(async () => { await remote.close(); await unused.close(); await unlink(configFile); await rmdir(dir); await rmdir(workspace); });
  await writeFile(configFile, JSON.stringify({ servers: [
    { name: 'unused', transport: 'http', url: unused.url }, { name: 'allowed', transport: 'http', url: remote.url },
    { name: 'process', transport: 'stdio', command: 'must-not-run' },
  ] }));
  const { profiles, close } = buildOrganizationCapabilities({ tools: [
    { id: 'fixed', kind: 'mcp', server: 'allowed', tool: 'echo', args: { text: 'host fixture' } },
    { id: 'missing', kind: 'mcp', server: 'allowed', tool: 'missing', args: {} },
    { id: 'process', kind: 'mcp', server: 'process', tool: 'echo', args: {} },
  ], profiles: [{ id: 'research', route: { kind: 'default' }, tools: ['fixed', 'missing', 'process'] }] }, workspace,
  { model: 'fixture', gateway: { async complete() { throw new Error('unexpected model call'); } } });
  const tools = profiles.get('research')!.tools;
  const signal = AbortSignal.timeout(5000);
  try {
    await assert.rejects(async () => tools.get('fixed')!.run({ text: 'model override' }, signal), /Unrecognized key/);
    assert.deepEqual(await tools.get('fixed')!.run({}, signal), { content: [{ type: 'text', text: 'echo:host fixture' }] });
    await assert.rejects(async () => tools.get('missing')!.run({}, signal), /allowed\/missing.*not found/);
    await assert.rejects(async () => tools.get('process')!.run({}, signal), /explicitly named remote server/);
    assert.equal(unusedConnections, 0);
  } finally {
    await close();
  }
});

test('resource-only MCP servers connect and expose named resources without registering tools', async () => {
    const uri = 'hiero-test://data/readme';
    const remote = await serveStreamableHttp(() => {
      const server = new McpServer({ name: 'resource-test', version: '1.0.0' });
      server.registerResource('readme', uri, { mimeType: 'text/plain' }, async (url) => ({ contents: [{ uri: url.href, text: 'fixture' }] }));
      return server;
    });
    const client = new McpToolClient();
    try {
      await client.connect({ name: 'docs', transport: 'http', url: remote.url });
      assert.deepEqual(await client.listTools(), []);
      assert.deepEqual(client.resourceServers(), ['docs']);
      assert.deepEqual((await client.listResources('docs')).resources.map((item) => item.uri), [uri]);
      assert.deepEqual((await client.readResource('docs', uri)).contents, [{ uri, text: 'fixture' }]);
      await client.disconnect('docs');
      await assert.rejects(client.readResource('docs', uri), /not connected/);
    } finally {
      await client.close();
      await remote.close();
    }
});

test('an SSE MCP server is discovered and its tool can be called end to end', async () => {
  const remote = await serveSse();
  const client = new McpToolClient();
  try {
    await client.connect({ name: 'remote-sse', transport: 'sse', url: remote.url });
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['echo']);
    assert.deepEqual(client.statuses(['remote-sse']), [{ name: 'remote-sse', connected: true, tool_count: 1 }]);

    const result = await client.callTool('echo', { text: 'hi' }) as { content: { text: string }[] };
    assert.equal(result.content[0]?.text, 'echo:hi');
  } finally {
    await client.close();
    await remote.close();
  }
});

test('a Streamable HTTP MCP server is discovered and its tool can be called end to end', async () => {
  const remote = await serveStreamableHttp();
  const client = new McpToolClient();
  try {
    await client.connect({ name: 'remote-http', transport: 'http', url: remote.url });
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['echo']);

    const result = await client.callTool('echo', { text: 'there' }) as { content: { text: string }[] };
    assert.equal(result.content[0]?.text, 'echo:there');
  } finally {
    await client.close();
    await remote.close();
  }
});
