import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { normalizeEndpoint } from './llm-env.js';
import type { OrganizationProfileSummary } from './organization-live-protocol.js';
import { mcpConfigPath, mcpConfigSchema, toClientConfig, type McpConfigFile } from './mcp-config.js';
import { McpToolClient } from './mcp-client.js';
import { ModelGateway, OpenAICompatibleTransport, type CompletionGateway } from './model-gateway.js';
import { OrganizationFileResource } from './organization-file-resource.js';
import { fetchWebPage, searchWeb, webSearchInput } from './web-tools.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const tool = z.discriminatedUnion('kind', [
  z.strictObject({ id, kind: z.literal('file'), path: z.string().min(1) }),
  z.strictObject({ id, kind: z.literal('skill'), name: id, audience: z.enum(['local', 'public']).default('local') }),
  z.strictObject({ id, kind: z.literal('page'), url: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ id, kind: z.literal('search') }),
  z.strictObject({ id, kind: z.literal('mcp'), server: id, tool: z.string().min(1), args: z.record(z.string(), z.json()) }),
]);
const route = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('default') }),
  z.strictObject({ kind: z.literal('local'), model: z.string().trim().min(1), endpoint: z.url() }),
]);
const catalog = z.strictObject({
  tools: z.array(tool),
  profiles: z.array(z.strictObject({ id, route, tools: z.array(id), assign: z.array(id).default([]) })),
});

type ToolBinding = { kind: z.infer<typeof tool>['kind']; localOnly: boolean; run(args: unknown, signal: AbortSignal): unknown };
export type OrganizationCapability = {
  local: boolean; assign: readonly string[]; model: string; gateway: CompletionGateway;
  tools: ReadonlyMap<string, ToolBinding>;
};

export function buildOrganizationCapabilities(input: unknown, workspace: string, primary: { model: string; gateway: CompletionGateway }, apiKey?: string) {
  const config = catalog.parse(input);
  const mcp = new McpToolClient();
  let mcpConfig: McpConfigFile | undefined;
  const declared = new Map(config.tools.map((entry) => [entry.id, entry]));
  const ids = new Set(config.profiles.map((entry) => entry.id));
  if (declared.size !== config.tools.length || ids.size !== config.profiles.length) throw new Error('Duplicate organization tool or capability profile.');
  const registered = new Map<string, ToolBinding>();
  const noArgs = z.strictObject({});
  for (const entry of config.tools) {
    const run: ToolBinding['run'] = (() => {
      switch (entry.kind) {
        case 'file':
        case 'skill': {
          const path = entry.kind === 'file' ? entry.path : `.agent/skills/${entry.name}/SKILL.md`;
          const file = new OrganizationFileResource(workspace, path);
          return (args) => { noArgs.parse(args); return file.read(path).content; };
        }
        case 'page': {
          const page = new URL(entry.url);
          if (page.username || page.password) throw new Error('Organization page URLs cannot contain credentials.');
          return (args, signal) => {
            noArgs.parse(args);
            const sameOrigin: typeof fetch = (url, options) => {
              if (!(url instanceof URL) || url.origin !== page.origin) throw new Error('Organization page redirected outside its configured origin.');
              return fetch(url, options);
            };
            return fetchWebPage(page.href, sameOrigin, undefined, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
          };
        }
        case 'search': return (args, signal) => {
          const { query, count } = webSearchInput.strict().omit({ before: true, after: true }).parse(args);
          return searchWeb(query, count, apiKey, (url, options) => fetch(url, {
            ...options, redirect: 'error', signal: AbortSignal.any(options?.signal ? [signal, options.signal] : [signal]),
          }));
        };
        case 'mcp': return async (args, signal) => {
          noArgs.parse(args);
          signal.throwIfAborted();
          mcpConfig ??= mcpConfigSchema.parse(JSON.parse((await readFile(mcpConfigPath(workspace), { encoding: 'utf8', signal })).replace(/^\uFEFF/, '')));
          const matches = mcpConfig.servers.filter(({ name }) => name === entry.server);
          const server = matches[0];
          if (matches.length !== 1 || !server?.enabled || server.transport === 'stdio') throw new Error('Organization MCP requires one enabled, explicitly named remote server.');
          await mcp.connect(toClientConfig(server), { signal, timeout: 15_000 });
          signal.throwIfAborted();
          return mcp.callServerTool(entry.server, entry.tool, entry.args, signal);
        };
      }
    })();
    registered.set(entry.id, { kind: entry.kind, localOnly: entry.kind === 'file' || (entry.kind === 'skill' && entry.audience === 'local'), run });
  }
  const profiles = new Map<string, OrganizationCapability>();
  for (const profile of config.profiles) {
    const local = profile.route.kind === 'local';
    let connection = primary;
    if (profile.route.kind === 'local') {
      const endpoint = new URL(normalizeEndpoint(profile.route.endpoint));
      if (!['127.0.0.1', '[::1]'].includes(endpoint.hostname) || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || profile.route.model === 'auto') {
        throw new Error('Local organization model requires an explicit model and a numeric loopback HTTP(S) endpoint without credentials.');
      }
      connection = { model: profile.route.model, gateway: new ModelGateway(new OpenAICompatibleTransport(endpoint.href, undefined, undefined, undefined, 'error'), []) };
    }
    if (profile.assign.some((target) => !ids.has(target))) throw new Error('Unknown assignable organization capability profile.');
    const tools = new Map<string, ToolBinding>();
    for (const alias of profile.tools) {
      const binding = registered.get(alias);
      if (!binding || tools.has(alias) || (local ? !['file', 'skill'].includes(binding.kind) : binding.localOnly)) {
        throw new Error(`Invalid organization tool '${alias}' for profile '${profile.id}'.`);
      }
      tools.set(alias, binding);
    }
    profiles.set(profile.id, { local, assign: profile.assign, ...connection, tools });
  }
  const summary: OrganizationProfileSummary[] = [...profiles].map(([id, profile]) => ({
    id, route: profile.local ? 'local' : 'default', model: profile.model, tools: [...profile.tools.keys()], assign: [...profile.assign],
  }));
  return { profiles, summary, close: () => mcp.close() };
}
