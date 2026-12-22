import { createServer, type Server as HttpServer } from 'node:http';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import type { ErrorRecord, HandoffDocument } from './contracts.js';
import { AgentStateMachine, type AgentState, type StateTransition } from './state-machine.js';
import type { VerificationResult } from './verification.js';
import type { TaskStatus } from './task-status.js';
import type { ChatTraceEvent } from './chat-trace.js';
import type { PlanStep } from './chat-plan.js';
import type { StoredChatTrace } from './trace-store.js';
import type { ManagedProcessInfo, ManagedProcessLine } from './process-manager.js';
import type { TaskRecord } from './state-store.js';
import type { ContextUsageBreakdown } from './context-usage.js';
import type { UsageStats } from './usage-stats.js';
import type { McpServerEntry } from './mcp-config.js';
import type { McpServerStatus } from './mcp-client.js';
import { isAllowedOrigin, isLoopbackAddress } from './ws-guard.js';
import { SystemStatsSampler, type SystemStats } from './system-stats.js';
import type { ScheduledTask } from './scheduled-tasks.js';
import type { ApprovalRequest } from './approval-broker.js';
import type { AskUserRequest } from './ask-user-broker.js';
import type { KnowledgeAnswerResult, KnowledgeResult } from './knowledge-protocol.js';
import { KnowledgeStore } from './knowledge-store.js';
import { handleKnowledgeRequest } from './knowledge-workbench.js';
import { checkOrganization, validateOrganization } from './organization-check.js';
import { MAX_ORGANIZATION_JSON_BYTES, type OrganizationCheckReply } from './organization-check-protocol.js';
import type { instanceStorageSettings } from './instance-data.js';
export type RuntimeEvent =
  | { type: 'SYSTEM_STATS'; payload: SystemStats & { timestamp: string } }
  | { type: 'STATE_CHANGE'; payload: { node: AgentState; status: 'running' | 'completed' } }
  | { type: 'FILE_DIFF'; payload: { path: string; original: string; modified: string; workspace: string } }
  | { type: 'FILE_DIFF_RESET'; payload: { task_id: string } }
  | { type: 'WORKTREE_STATE'; payload: { conversation_id: string; workspace: string; path: string } }
  | { type: 'WORKTREE_RESULT'; payload: { action: 'worktree_merge' | 'worktree_remove'; conversation_id: string; ok: boolean; message?: string; outcome?: unknown } }
  | { type: 'GIT_RESULT'; payload: { action: 'git_status' | 'git_diff' | 'git_commit' | 'git_push' | 'git_suggest_message'; ok: boolean; message?: string | undefined; data?: unknown } }
  | { type: 'PROCESS_STATE'; payload: { processes: ManagedProcessInfo[] } }
  | { type: 'PROCESS_OUTPUT'; payload: { id: string; lines: ManagedProcessLine[] } }
  | { type: 'ALLOWLIST_STATE'; payload: { roots: string[] } }
  | { type: 'ALLOWLIST_ERROR'; payload: { message: string } }
  | { type: 'FILE_REVERT_RESULT'; payload: { path: string; ok: true; status: 'restored' | 'skipped' } | { path: string; ok: false; message: string } }
  | { type: 'HANDOFF_TRIGGERED'; payload: HandoffDocument }
  | { type: 'VERIFY_RESULT'; payload: VerificationResult }
  | { type: 'DAG_TASK'; payload: { task_id: string; goal: string; read_only: boolean; status: 'running' | 'completed' | 'failed'; error?: string } }
  | { type: 'REWIND_RESULT'; payload: { restored: string[]; skipped: string[] } }
  | { type: 'EXTENSION_READY'; payload: { request_id: string; plugin_path: string; mcp_config_path: string } }
  | { type: 'ERROR'; payload: ErrorRecord }
  | { type: 'CHAT_DELTA'; payload: { request_id: string; text: string } }
  | { type: 'CHAT_RUN_STATUS'; payload: { request_id: string; status: 'running' | 'waiting_approval' } }
  | { type: 'CHAT_RESET'; payload: { request_id: string } }
  | { type: 'CHAT_TOOL'; payload: { request_id: string; name: string; arguments: string; result: string } }
  | { type: 'CHAT_AGENT_RESULT'; payload: { request_id: string; id: string; result: unknown } }
  | { type: 'CHAT_REPLY'; payload: { request_id: string; content: string; model: string; saved_path?: string; usage?: { input_tokens: number; output_tokens: number; calls: number; duration_ms: number }; status?: TaskStatus; verification?: VerificationResult | undefined } }
  | { type: 'CHAT_ERROR'; payload: { request_id: string; code: string; message: string } }
  | { type: 'CHAT_TRACE'; payload: { request_id: string; events: ChatTraceEvent[] } }
  | { type: 'CHAT_TRACE_HISTORY'; payload: { workspace: string; traces: StoredChatTrace[] } }
  | { type: 'TASK_HISTORY'; payload: { tasks: Array<TaskRecord & { resume: { allowed: true } | { allowed: false; reason: string } }> } | { error: string } }
  | { type: 'TASK_RESUME_RESULT'; payload: { task_id: string; status: 'completed' | 'failed'; summary: string } }
  | { type: 'KNOWLEDGE_RESULT'; payload: KnowledgeResult }
  | { type: 'KNOWLEDGE_ANSWER'; payload: KnowledgeAnswerResult }
  | { type: 'ORGANIZATION_CHECK_RESULT'; payload: OrganizationCheckReply }
  | { type: 'ORGANIZATION_LIVE'; payload: import('./organization-live-protocol.js').OrganizationLiveReply }
  | { type: 'CHAT_CANCELLED'; payload: { request_id: string } }
  | { type: 'CHAT_STEER_QUEUED'; payload: { request_id: string; steer_id: string } }
  | { type: 'CHAT_STEER_APPLIED'; payload: { request_id: string; steer_id: string } }
  | { type: 'CHAT_STEER_REJECTED'; payload: { request_id: string; steer_id: string; reason: string } }
  | { type: 'CHAT_PLAN'; payload: { request_id: string; steps: PlanStep[] } }
  | { type: 'CHAT_UNKNOWN'; payload: { request_id: string } }
  | { type: 'CHAT_USAGE'; payload: { request_id: string; usage: ContextUsageBreakdown } }
  | { type: 'USAGE_STATS'; payload: { request_id: string } & UsageStats }
  | { type: 'MODEL_LIST'; payload: { request_id: string; models: string[]; error?: string } }
  | { type: 'CHAT_TITLED'; payload: { request_id: string; title: string } }
  | { type: 'CHAT_COMPACTED'; payload: { request_id: string; summary: string; before_tokens: number; after_tokens: number; kept_messages: number } | { request_id: string; ok: false; message: string } }
  | { type: 'SETTINGS'; payload: { endpoint: string; protocol: string; model: string; token_count: number; providers?: Array<{ name: string; endpoint: string; protocol: string; model_count: number }> } }
  | { type: 'SETTINGS_SAVE_RESULT'; payload: { ok: true; settings: { endpoint: string; model: string; token_count: number } } | { ok: false; message: string } }
  | { type: 'STORAGE_SETTINGS'; payload: { ok: true; saved: boolean } & ReturnType<typeof instanceStorageSettings> | { ok: false; message: string } }
  | { type: 'SCHEDULES'; payload: { ok: true; tasks: ScheduledTask[] } | { ok: false; message: string; tasks: ScheduledTask[] } }
  | { type: 'MCP_CONFIG'; payload: { servers: McpServerEntry[]; statuses: McpServerStatus[]; path: string } }
  | { type: 'MCP_CONFIG_SAVE_RESULT'; payload: { ok: true; servers: McpServerEntry[]; statuses: McpServerStatus[]; path: string } | { ok: false; message: string } }
  | { type: 'HOT_PLUG_RESULT'; payload: { ok: true; servers: McpServerEntry[]; statuses: McpServerStatus[]; retrying?: string[]; skills: { name: string; enabled: boolean }[]; tools: { name: string; enabled: boolean }[] } | { ok: false; message: string } }
  | { type: 'WORKSPACE_RESULT'; payload: Record<string, unknown> & { request_id: string; kind: string } }
  | { type: 'BROWSER_AGENT_STATE'; payload: { paused: boolean } }
  | { type: 'APPROVAL_REQUIRED'; payload: ApprovalRequest }
  | { type: 'APPROVAL_PENDING'; payload: { requests: ApprovalRequest[] } }
  | { type: 'APPROVAL_SETTLED'; payload: { approval_id: string } }
  | { type: 'ASK_USER_REQUIRED'; payload: AskUserRequest }
  | { type: 'ASK_USER_PENDING'; payload: { requests: AskUserRequest[] } }
  | { type: 'ASK_USER_SETTLED'; payload: { ask_id: string } }
  | { type: 'ROLLBACK_RESULT'; payload: { ok: true; restored: string[]; skipped: string[]; warning?: unknown } | { ok: false; message: string } };

/** Sent once on connect. Lets a (re)connected panel rebuild its state node instead of waiting for the next transition. */
export type RuntimeSnapshotEvent = { type: 'SNAPSHOT'; payload: { seq: number; node: AgentState } };

/** Client request sent on reconnect with the last seq it saw, asking the server to replay what it missed. */
function parseResumeSince(data: unknown): number | undefined {
  try {
    const message = JSON.parse(String(data)) as { type?: unknown; payload?: { since?: unknown } };
    return message.type === 'RESUME' && typeof message.payload?.since === 'number' ? message.payload.since : undefined;
  } catch {
    return undefined;
  }
}

/** Client request, sent after it detects a seq gap, to resync without a reconnect. */
function isSnapshotRequestData(data: unknown): boolean {
  try {
    const message: unknown = JSON.parse(String(data));
    return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'SNAPSHOT_REQUEST';
  } catch {
    return false;
  }
}

/** Read-only access to sub-task records for the HTTP API. */
export interface SubtaskReader {
  list(): unknown[];
  get(subtaskId: string): unknown | undefined;
}

export class RuntimeWebSocketServer {
  private readonly server: WebSocketServer;
  private readonly httpServer: HttpServer;
  private readonly clients = new Set<WebSocket>();
  private seq = 0;
  /** Recent broadcast messages keyed by seq, so a reconnecting client can replay what it missed. */
  private readonly replayBuffer: { seq: number; message: string }[] = [];
  private readonly statsSampler = new SystemStatsSampler();
  private statsTimer: NodeJS.Timeout | undefined;
  private knowledgeStore: KnowledgeStore | undefined;

  public instanceKnowledge(): KnowledgeStore {
    return this.knowledgeStore ??= new KnowledgeStore();
  }

  public constructor(
    private readonly machine: AgentStateMachine,
    port = 8080,
    private readonly replayCapacity = 500,
    private readonly health: () => Record<string, unknown> = () => ({}),
    private readonly subtasks: SubtaskReader = { list: () => [], get: () => undefined },
  ) {
    this.httpServer = createServer((req, res) => {
      const url = req.url ?? '';
      const isSubtaskRoute = req.method === 'GET' && (url === '/subtasks' || url.startsWith('/subtasks/'));
      if ((url !== '/health' && !isSubtaskRoute) || (url === '/health' && req.method !== 'GET')) {
        res.writeHead(404).end('Not found');
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const json = { 'Content-Type': 'application/json; charset=utf-8' };
      if (url === '/health') {
        res.writeHead(200, json).end(JSON.stringify({ status: 'ok', ...this.health() }));
        return;
      }
      if (url === '/subtasks') {
        res.writeHead(200, json).end(JSON.stringify({ subtasks: this.subtasks.list() }));
        return;
      }
      const record = this.subtasks.get(decodeURIComponent(url.slice('/subtasks/'.length)));
      if (!record) {
        res.writeHead(404, json).end(JSON.stringify({ error: 'Unknown subtask' }));
        return;
      }
      res.writeHead(200, json).end(JSON.stringify({ subtask: record }));
    });
    this.httpServer.listen(port, '127.0.0.1');
    this.server = new WebSocketServer({
      server: this.httpServer,
      verifyClient: ({ origin, req }, done) => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) return done(false, 403, 'Forbidden: loopback clients only');
        if (!isAllowedOrigin(origin)) return done(false, 403, 'Forbidden: origin not allowed');
        done(true);
      },
    });
    this.server.on('connection', (client) => {
      this.clients.add(client);
      client.on('close', () => this.clients.delete(client));
      client.on('error', () => this.clients.delete(client));
      this.sendRaw({ type: 'SNAPSHOT', payload: { seq: this.seq, node: this.machine.state } }, client);
      client.on('message', (data) => {
        if (isSnapshotRequestData(data)) {
          this.sendRaw({ type: 'SNAPSHOT', payload: { seq: this.seq, node: this.machine.state } }, client);
          return;
        }
        const since = parseResumeSince(data);
        if (since !== undefined) this.resume(since, client);
      });
      this.ensureStatsTimer();
    });
  }

  public async listeningPort(): Promise<number> {
    if (!this.httpServer.listening) await once(this.server, 'listening');
    const address = this.httpServer.address();
    if (!address || typeof address === 'string') throw new Error('Runtime has no TCP listening address');
    return address.port;
  }

  /** Samples system stats only while at least one client is connected. */
  private ensureStatsTimer(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      if (this.clients.size === 0) {
        clearInterval(this.statsTimer);
        this.statsTimer = undefined;
        return;
      }
      void this.statsSampler.sample().then((stats) => {
        this.broadcast({ type: 'SYSTEM_STATS', payload: { ...stats, timestamp: new Date().toISOString() } });
      });
    }, 2000);
  }

  public onMessage(handler: (message: unknown, client: WebSocket) => void | Promise<void>): void {
    this.server.on('connection', (client) => {
      client.on('message', (data) => {
        try {
          const message: unknown = JSON.parse(data.toString());
          if (message && typeof message === 'object' && 'type' in message && message.type === 'knowledge') {
            this.send({ type: 'KNOWLEDGE_RESULT', payload: handleKnowledgeRequest(message, () => this.instanceKnowledge()) }, client);
            return;
          }
          if (message && typeof message === 'object' && 'type' in message && message.type === 'organization_check') {
            void this.handleOrganizationCheck(message, client);
            return;
          }
          void handler(message, client);
        } catch {
          this.reportError(new Error('Invalid WebSocket message JSON.'));
        }
      });
    });
  }

  private async handleOrganizationCheck(message: object, client: WebSocket): Promise<void> {
    const request_id = 'request_id' in message && typeof message.request_id === 'string' && message.request_id.length <= 80 ? message.request_id : '';
    let payload: OrganizationCheckReply;
    try {
      if (!request_id || !('action' in message) || (message.action !== 'validate' && message.action !== 'run') ||
          !('json' in message) || typeof message.json !== 'string') {
        throw new Error('组织验收请求参数无效。');
      }
      if (Buffer.byteLength(message.json, 'utf8') > MAX_ORGANIZATION_JSON_BYTES) throw new Error('组织配置超过 16 KiB。');
      const input: unknown = JSON.parse(message.json.replace(/^\uFEFF/, ''));
      payload = message.action === 'validate'
        ? { request_id, action: 'validate', seat_count: validateOrganization(input).seats.length }
        : { request_id, action: 'run', result: await checkOrganization(input) };
    } catch (cause) {
      payload = { request_id, error: cause instanceof Error ? cause.message : String(cause) };
    }
    this.send({ type: 'ORGANIZATION_CHECK_RESULT', payload }, client);
  }

  public get currentSeq(): number {
    return this.seq;
  }

  public broadcast(event: RuntimeEvent): void {
    this.seq += 1;
    const message = JSON.stringify({ ...event, seq: this.seq });
    this.replayBuffer.push({ seq: this.seq, message });
    if (this.replayBuffer.length > this.replayCapacity) this.replayBuffer.shift();
    for (const client of this.clients) this.sendMessage(message, client);
  }

  /** Sends events after `since`. Falls back to a SNAPSHOT when the buffer no longer covers the gap. */
  private resume(since: number, client: WebSocket): void {
    const oldest = this.replayBuffer[0]?.seq ?? this.seq + 1;
    if (since < oldest - 1) {
      this.sendRaw({ type: 'SNAPSHOT', payload: { seq: this.seq, node: this.machine.state } }, client);
      return;
    }
    for (const entry of this.replayBuffer) {
      if (entry.seq > since) this.sendMessage(entry.message, client);
    }
  }

  public send(event: RuntimeEvent, client?: WebSocket): void {
    const message = JSON.stringify(event);
    const targets = client ? [client] : this.clients;
    for (const target of targets) this.sendMessage(message, target);
  }

  /** Sends an already-serialized message to one client. Used to replay buffered chat events. */
  public sendRawMessage(message: string, client: WebSocket): void {
    this.sendMessage(message, client);
  }

  private sendRaw(event: RuntimeSnapshotEvent, client: WebSocket): void {
    this.sendMessage(JSON.stringify(event), client);
  }

  private sendMessage(message: string, target: WebSocket): void {
    if (target.readyState === WebSocket.OPEN) target.send(message);
  }

  public transition(to: AgentState, verified = false): StateTransition {
    const transition = this.machine.transition(to, verified);
    this.onTransition?.(transition);
    this.broadcast({ type: 'STATE_CHANGE', payload: { node: transition.to, status: 'running' } });
    return transition;
  }

  /** Hook for persisting each state change. */
  public onTransition?: (transition: StateTransition) => void;

  public completeState(node: AgentState): void {
    this.broadcast({ type: 'STATE_CHANGE', payload: { node, status: 'completed' } });
  }

  public reportError(exception: unknown): ErrorRecord {
    const record = this.machine.toErrorRecord(exception);
    this.broadcast({ type: 'ERROR', payload: record });
    return record;
  }

  public async close(): Promise<void> {
    clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    for (const client of this.clients) client.close();
    await new Promise<void>((resolve, reject) => this.server.close((cause) => cause ? reject(cause) : resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
    this.knowledgeStore?.close();
  }
}

