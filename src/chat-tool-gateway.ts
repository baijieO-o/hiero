import { z } from 'zod';
import { createEditFileTool, createFindFilesTool, createGlobTool, createGrepTool, createListDirTool, createNewFileTool, createPatchFileTool, createReadFileTool, createSearchFilesTool, createWriteFileTool } from './basic-tools.js';
import { createWebFetchTool } from './web-tools.js';
import { createWebEvidenceTools } from './web-evidence.js';
import { BrowserSessions, createBrowserActionTools, createBrowserReadTools } from './browser-session.js';
import { registerLoadSkillTool } from './skill-tool.js';
import { CodeIndex, createSymbolSearchTool } from './code-index.js';
import { normalizeCategoryRules } from './tool-category-policy.js';
import { ToolGateway } from './tool-gateway.js';
import { CapabilityRouter } from './capability-router.js';
import { HotPlugRegistry } from './hot-plug.js';
import { WriteSnapshotStore } from './write-snapshots.js';
import type { ApprovalDecision } from './approval-broker.js';
import type { ProcessManager } from './process-manager.js';
import type { McpToolClient } from './mcp-client.js';
import { addDeepMemory, searchDeepMemory } from './deep-memory.js';
import { appendMemory } from './memory-store.js';

/** Tool names from HIERO_HITL_TOOLS (comma-separated) that always pause for approval outside auto mode. */
export function hitlBreakpointsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(['write_file', ...(env.HIERO_HITL_TOOLS ?? '').split(',').map((name) => name.trim()).filter((name) => name.length > 0)])];
}

/**
 * Chat breakpoints come only from HIERO_HITL_TOOLS. write_file is not hard-coded here, so it follows the 写入 category rule
 * like edit_file. Operators can still pin it with HIERO_HITL_TOOLS=write_file.
 */
export function chatBreakpointsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set((env.HIERO_HITL_TOOLS ?? '').split(',').map((name) => name.trim()).filter((name) => name.length > 0))];
}

/** Runtime-owned services the chat tools need. Passed in explicitly so the factory has no runtime dependency. */
export interface ChatToolGatewayDeps {
  writeSnapshots: WriteSnapshotStore;
  browserSessions: BrowserSessions;
  capabilityRouter: CapabilityRouter;
  codeIndexFor: (workspacePath: string) => CodeIndex;
  processes: ProcessManager;
  mcp: McpToolClient;
  hotPlug: HotPlugRegistry;
  requestApproval: (toolName: string, input: unknown) => Promise<ApprovalDecision>;
}

export interface ChatToolGatewayOptions {
  /** `false` keeps disabled tools listed, for the management API. */
  applyHotPlug?: boolean;
  categoryRules?: unknown;
  conversationId?: string | undefined;
  requestId?: string | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Chat tools run through a per-request ToolGateway so they share schema checks and the approval policy.
 * Memory writes change persistent state, so they are irreversible and need approval outside auto mode.
 */
export function createChatToolGateway(deps: ChatToolGatewayDeps, workspacePath: string, options: ChatToolGatewayOptions = {}): ToolGateway {
  const { applyHotPlug = true, categoryRules, conversationId } = options;
  const tools = new ToolGateway();
  tools.setCategoryRules(normalizeCategoryRules(categoryRules));
  tools.register(createReadFileTool(workspacePath));
  tools.register(createListDirTool(workspacePath));
  tools.register(createFindFilesTool(workspacePath));
  tools.register(createSearchFilesTool(workspacePath));
  tools.register(createWriteFileTool(workspacePath, deps.writeSnapshots));
  tools.register(createEditFileTool(workspacePath, deps.writeSnapshots));
  tools.register(createNewFileTool(workspacePath, deps.writeSnapshots));
  tools.register(createPatchFileTool(workspacePath, deps.writeSnapshots));
  tools.register(createGlobTool(workspacePath));
  tools.register(createGrepTool(workspacePath));
  const web = createWebEvidenceTools(process.env.HIERO_BRAVE_API_KEY);
  tools.register(web.search);
  tools.register(web.read);
  tools.register(createWebFetchTool());
  for (const tool of createBrowserReadTools(deps.browserSessions)) tools.register(tool);
  for (const tool of createBrowserActionTools(deps.browserSessions)) tools.register(tool);
  registerLoadSkillTool(tools, deps.capabilityRouter);
  tools.register(createSymbolSearchTool(deps.codeIndexFor(workspacePath)));
  tools.register({
    name: 'memory_recall',
    inputSchema: z.object({ query: z.string().default('') }),
    effect: 'read',
    execute: async ({ query }) => {
      const hits = await searchDeepMemory(workspacePath, query, 5, conversationId);
      return { hits: hits.map(({ id, scope, content, tags, score, source }) => ({ id, scope, content, tags, score, source })) };
    },
  });
  tools.register({
    name: 'memory_remember',
    inputSchema: z.object({ scope: z.string().optional(), content: z.string().default(''), tags: z.array(z.string()).optional(), source: z.string().optional(), session_only: z.boolean().optional() }),
    irreversible: true,
    effect: 'workspace',
    execute: async (args) => {
      const entry = await addDeepMemory(workspacePath, args.scope === 'global' ? 'global' : 'project', args.content, {
        tags: args.tags ?? [],
        source: args.source === 'inferred' ? 'inferred' : 'user',
        ...(args.session_only && conversationId ? { sessionId: conversationId } : {}),
      });
      return { ok: true, id: entry.id, source: entry.source };
    },
  });
  tools.register({
    name: 'memory_append',
    inputSchema: z.object({ scope: z.string().optional(), content: z.string().default('') }),
    irreversible: true,
    effect: 'workspace',
    execute: async (args) => {
      const record = await appendMemory(workspacePath, args.scope === 'global' ? 'global' : 'project', args.content);
      return { ok: true, length: record.content.length, limit: record.limit };
    },
  });
  const ownedProcesses = new Set<string>();
  const owner = options.requestId ? { requestId: options.requestId, conversationId } : undefined;
  const processInput = z.object({ id: z.string().uuid() });
  const assertOwned = (id: string) => {
    if (!ownedProcesses.has(id)) throw new Error('Process was not started by this execution.');
  };
  tools.register({
    name: 'start_process',
    inputSchema: z.object({ command: z.string().min(1) }),
    effect: 'external',
    execute: async (args) => {
      const info = deps.processes.start(args.command, workspacePath, 'agent', owner);
      ownedProcesses.add(info.id);
      return { ok: true, id: info.id, status: info.status };
    },
  });
  tools.register({
    name: 'open_shell', inputSchema: z.object({ shell: z.enum(['powershell', 'bash']) }), effect: 'external', irreversible: true,
    execute: ({ shell }) => {
      if (!options.signal || options.signal.aborted) throw new Error('An active chat execution is required.');
      if (deps.processes.list().filter(({ id, status, shell }) => ownedProcesses.has(id) && shell && status === 'running').length >= 4) throw new Error('This execution already owns four running shells. Stop one first.');
      const info = deps.processes.openShell(shell, workspacePath, owner);
      ownedProcesses.add(info.id);
      options.signal.addEventListener('abort', () => deps.processes.stopInteractive([info.id]), { once: true });
      return { id: info.id, shell, status: info.status };
    },
  });
  tools.register({ name: 'list_processes', inputSchema: z.object({}).strict(), effect: 'read', execute: () => {
    const records = deps.processes.list().filter(({ id }) => ownedProcesses.has(id));
    return { processes: records.slice(-50).map(({ id, status, exitCode, shell }) => ({ id, status, exitCode, shell })), truncated: records.length > 50 };
  } });
  tools.register({ name: 'stop_process', inputSchema: processInput, effect: 'external', irreversible: true, execute: ({ id }) => {
    assertOwned(id);
    if (!deps.processes.stop(id)) throw new Error('Process is not running.');
    return { id, stop_requested: true };
  } });
  tools.register({ name: 'write_process', inputSchema: processInput.extend({ input: z.string().min(1).max(16_000) }), effect: 'external', irreversible: true, execute: async ({ id, input }) => {
    assertOwned(id);
    await deps.processes.write(id, input);
    return { id, input_sent: true };
  } });
  tools.register({
    name: 'read_process',
    inputSchema: processInput,
    effect: 'read',
    execute: async ({ id }) => {
      assertOwned(id);
      return deps.processes.result(id);
    },
  });
  tools.register({
    name: 'list_resources', inputSchema: z.object({ server: z.string().min(1).optional(), cursor: z.string().min(1).optional() }).refine((args) => !args.cursor || args.server),
    effect: 'read', networkAccess: true,
    execute: async ({ server, cursor }) => {
      if (!server) return { servers: deps.mcp.resourceServers() };
      const result = await deps.mcp.listResources(server, cursor);
      return boundedResourceResult(result);
    },
  });
  tools.register({
    name: 'read_resource', inputSchema: z.object({ server: z.string().min(1), uri: z.url().max(2_000) }), effect: 'read', networkAccess: true,
    execute: async ({ server, uri }) => {
      const result = await deps.mcp.readResource(server, uri);
      let remaining = 10_000;
      let truncated = result.contents.length > 20;
      const contents = result.contents.slice(0, 20).map((item) => {
        const { uri, mimeType } = item;
        if (!('text' in item)) return { uri, mimeType, binary_omitted: true };
        const { text } = item;
        const excerpt = text.slice(0, remaining);
        remaining -= excerpt.length;
        if (excerpt.length !== text.length) truncated = true;
        return { uri, mimeType, text: excerpt };
      });
      return boundedResourceResult({ contents, truncated });
    },
  });
  tools.setApprover((toolName, input) => deps.requestApproval(toolName, input));
  tools.setBreakpoints(chatBreakpointsFromEnv());
  if (applyHotPlug) for (const name of deps.hotPlug.disabledToolNames()) tools.unregister(name);
  return tools;
}

function boundedResourceResult<T>(result: T): T {
  if (JSON.stringify(result).length > 14_000) throw new Error('MCP resource response exceeds the tool output budget. Request a narrower resource or page.');
  return result;
}
