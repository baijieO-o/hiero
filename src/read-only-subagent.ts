import type { TaskContract } from './contracts.js';
import type { CompletionGateway, ModelMessage, ModelResponse, ModelToolDefinition } from './model-gateway.js';
import type { ToolGateway } from './tool-gateway.js';

export const SUBAGENT_MAX_TURNS = 4;
export const SUBAGENT_RESULT_LIMIT = 4_000;

export const SUBAGENT_LIMITS = {
  maxTurns: { min: 1, max: 10, default: SUBAGENT_MAX_TURNS },
  resultLimit: { min: 500, max: 20_000, default: SUBAGENT_RESULT_LIMIT },
  maxConcurrent: { min: 1, max: 4, default: -1 },
  maxPerChat: { min: 1, max: 20, default: -1 },
} as const;

export interface SubagentSettings {
  enabled: boolean;
  maxTurns: number;
  resultLimit: number;
  maxConcurrent: number;
  maxPerChat: number;
}

/** Normalises user-provided sub-agent settings. Non-numeric values fall back to defaults and numbers are clamped. */
export function normalizeSubagentSettings(raw: unknown): SubagentSettings {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const clamp = (value: unknown, limit: { min: number; max: number; default: number }): number => {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric === limit.default) return limit.default;
    return Math.min(limit.max, Math.max(limit.min, Math.round(numeric)));
  };
  return {
    enabled: record.enabled !== false,
    maxTurns: clamp(record.maxTurns ?? record.max_turns, SUBAGENT_LIMITS.maxTurns),
    resultLimit: clamp(record.resultLimit ?? record.result_limit, SUBAGENT_LIMITS.resultLimit),
    maxConcurrent: clamp(record.maxConcurrent ?? record.max_concurrent, SUBAGENT_LIMITS.maxConcurrent),
    maxPerChat: clamp(record.maxPerChat ?? record.max_per_chat, SUBAGENT_LIMITS.maxPerChat),
  };
}

/**
 * Decides whether one more sub-agent call may run. `concurrent` counts active background calls and this turn's accepted calls,
 * `delegatedChatTotal` counts calls made across the whole chat request.
 */
export function canDelegate(limits: Pick<SubagentSettings, 'maxConcurrent' | 'maxPerChat'>, concurrent: number, delegatedChatTotal: number): boolean {
  return (limits.maxConcurrent === -1 || concurrent < limits.maxConcurrent)
    && (limits.maxPerChat === -1 || delegatedChatTotal < limits.maxPerChat);
}

/** Optional structured fields a parent can attach to a delegation so the sub-agent knows what "done" means. */
export const DELEGATE_BRIEF_PROPERTIES = {
  goal: { type: 'string', description: 'Optional one-sentence goal. Appears at the top of the sub-agent brief.' },
  paths: { type: 'array', items: { type: 'string' }, description: 'Relevant workspace paths to inspect or, in a write task, edit. This list is brief context, not a permission grant.' },
  constraints: { type: 'array', items: { type: 'string' }, description: 'Optional rules the sub-agent must respect, such as what not to change.' },
  acceptance: { type: 'array', items: { type: 'string' }, description: 'Optional checks that define completion, such as a test command or an observable result.' },
};

export interface DelegateBrief {
  task: string;
  goal?: string;
  paths?: string[];
  constraints?: string[];
  acceptance?: string[];
}

/** Combines the free-form task with any structured brief fields into the text the sub-agent receives. */
export function composeDelegateTask(brief: DelegateBrief): string {
  const sections: string[] = [];
  if (brief.goal) sections.push(`Goal: ${brief.goal}`);
  sections.push(`Task: ${brief.task}`);
  if (brief.paths?.length) sections.push(`Paths:\n${brief.paths.map((item) => `- ${item}`).join('\n')}`);
  if (brief.constraints?.length) sections.push(`Constraints:\n${brief.constraints.map((item) => `- ${item}`).join('\n')}`);
  if (brief.acceptance?.length) sections.push(`Acceptance criteria (report whether each is met):\n${brief.acceptance.map((item) => `- ${item}`).join('\n')}`);
  return sections.join('\n\n');
}

export const DELEGATE_READ_TOOL_DEFINITION: ModelToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_read',
    description: 'Hand a self-contained research question to a read-only sub-agent. It can use read_file, list_dir, find_files, search_files and memory_recall, and returns a short summary. Use it for broad exploration that would otherwise fill your context.',
    parameters: { type: 'object', additionalProperties: false, properties: { task: { type: 'string', description: 'Self-contained question with the context and evidence needed in the summary. Do not ask for edits or further delegation.' }, ...DELEGATE_BRIEF_PROPERTIES }, required: ['task'] },
  },
};

export const DELEGATE_WRITE_TOOL_DEFINITION: ModelToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_write',
    description: 'Delegate a bounded workspace edit and its checks. File edits and shell checks remain subject to the current approval policy. Returns a summary; it cannot change memory or delegate further.',
    parameters: { type: 'object', additionalProperties: false, properties: { task: { type: 'string', description: 'Self-contained editing goal: target paths, intended changes, and what to preserve.' }, ...DELEGATE_BRIEF_PROPERTIES }, required: ['task'] },
  },
};

export const DELEGATE_TASK_TOOL_DEFINITION: ModelToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_task',
    description: 'Hand a self-contained task to a general sub-agent. It can use workspace file tools plus external tools found by a capability query (for example "github issue" or "search web"). It returns a short summary and cannot delegate further.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: 'The goal, self-contained, including any paths or identifiers it needs.' },
        tools: { type: 'string', description: 'Optional short capability query to discover matching external tools, not a tool list or a permission grant. Omit if built-in sub-agent tools suffice.' },
        ...DELEGATE_BRIEF_PROPERTIES,
      },
      required: ['task'],
    },
  },
};

export interface ReadOnlySubagentOptions {
  modelGateway: CompletionGateway;
  toolGateway: ToolGateway;
  /** Tool names the sub-agent may call. Must be read-effect tools; the caller enforces this. */
  allowedTools: readonly ModelToolDefinition[];
  /** Full system prompt for the sub-agent. Defaults to the read-only prompt. */
  systemPrompt?: string;
  task: TaskContract;
  /** Model for this sub-agent's calls. Undefined keeps the task's own model configuration. */
  model?: string;
  goal: string;
  /** Full text the sub-agent receives, from composeDelegateTask. Falls back to goal. */
  brief?: string;
  signal?: AbortSignal;
  maxTurns?: number;
  resultLimit?: number;
  /** Cumulative token budget (input + output). Undefined or non-positive means unlimited. */
  tokenBudget?: number;
  /** Wall-clock budget in milliseconds. Undefined or non-positive means unlimited. */
  timeBudgetMs?: number;
  /** Called after every model turn and at every exit so the caller can persist progress. */
  onCheckpoint?: (state: SubagentCheckpoint) => void;
  /** Hashes a workspace file after a successful write, so an interrupted write can be verified later. */
  hashFile?: (path: string) => Promise<string | undefined>;
}

export type SubagentStatus = 'completed' | 'turn_limit' | 'budget_exceeded' | 'cancelled';

/** Snapshot passed to `onCheckpoint`. `messages` is a copy, safe to store. */
export interface SubagentCheckpoint {
  status: SubagentStatus | 'running';
  messages: ModelMessage[];
  calls: SubagentRunReport['calls'];
  modifiedFiles: string[];
  /** Content hash of each modified file at the moment its write succeeded, keyed by path. */
  fileHashes: Record<string, string>;
  tokensUsed: number;
}

/** Maximum characters of one tool result kept in the sub-agent's own history. Longer results are cut with a marker. */
export const SUBAGENT_TOOL_RESULT_LIMIT = 8_000;

export interface SubagentRunReport {
  status: SubagentStatus;
  summary: string;
  calls: Array<{ tool: string; ok: boolean; detail: string }>;
  modifiedFiles: string[];
  unfinished: string[];
  tokensUsed: number;
}

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'create_file', 'apply_patch']);

/**
 * Runs a bounded read-only ReAct loop with its own message history and returns a structured report,
 * so the parent can see what changed even when the loop ends without a final reply.
 * The parent sees only the report, never the sub-agent transcript.
 */
export async function runReadOnlySubagentDetailed(options: ReadOnlySubagentOptions): Promise<SubagentRunReport> {
  const { modelGateway, toolGateway, allowedTools, goal, signal } = options;
  const brief = options.brief ?? goal;
  const task: TaskContract = options.model
    ? { ...options.task, model_config: { preferred_model: options.model, fallback_chain: [] } }
    : options.task;
  const maxTurns = options.maxTurns ?? SUBAGENT_MAX_TURNS;
  const resultLimit = options.resultLimit ?? SUBAGENT_RESULT_LIMIT;
  const allowed = new Set(allowedTools.map((tool) => tool.function.name));
  const messages: ModelMessage[] = [
    { role: 'system', content: options.systemPrompt ?? 'You are a read-only research sub-agent. Use the tools to investigate, then reply with a concise final answer (under 300 words). You cannot modify files.' },
    { role: 'user', content: brief },
  ];

  const calls: SubagentRunReport['calls'] = [];
  const modifiedFiles = new Set<string>();
  const fileHashes: Record<string, string> = {};
  let tokensUsed = 0;
  const startedAt = Date.now();
  const tokenBudget = positiveOrUndefined(options.tokenBudget);
  const timeBudgetMs = positiveOrUndefined(options.timeBudgetMs);

  const report = (status: SubagentStatus, summary: string, unfinished: string[]): SubagentRunReport => ({
    status, summary, calls, modifiedFiles: [...modifiedFiles], unfinished, tokensUsed,
  });
  const checkpoint = (status: SubagentCheckpoint['status']): void => {
    options.onCheckpoint?.({ status, messages: messages.map((message) => ({ ...message })), calls: [...calls], modifiedFiles: [...modifiedFiles], fileHashes: { ...fileHashes }, tokensUsed });
  };
  const overBudget = (): string | undefined => {
    if (tokenBudget !== undefined && tokensUsed >= tokenBudget) return `token 预算 ${tokenBudget} 已用尽（已用 ${tokensUsed}）`;
    if (timeBudgetMs !== undefined && Date.now() - startedAt >= timeBudgetMs) return `时间预算 ${timeBudgetMs}ms 已用尽`;
    return undefined;
  };
  const cancelled = (): SubagentRunReport => {
    checkpoint('cancelled');
    return report('cancelled', '子代理已取消。', ['子代理被取消，之后的调用未执行。']);
  };

  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (signal?.aborted) return cancelled();
    const exceeded = overBudget();
    if (exceeded) {
      checkpoint('budget_exceeded');
      return report('budget_exceeded', `子代理因${exceeded}而停止，任务未完成。`, ['预算耗尽；请核对已修改的文件后决定是否继续。']);
    }
    const response: ModelResponse = await modelGateway.complete(task, { prompt: brief, messages, tools: allowedTools, ...(signal ? { signal } : {}) });
    tokensUsed += (response.usage?.input_tokens ?? 0) + (response.usage?.output_tokens ?? 0);
    if (!response.tool_calls || response.tool_calls.length === 0) {
      checkpoint('completed');
      return report('completed', truncate(response.content, resultLimit), []);
    }
    messages.push({ role: 'assistant', content: response.content, tool_calls: response.tool_calls });
    for (const call of response.tool_calls) {
      let result: string;
      if (!allowed.has(call.function.name)) {
        result = JSON.stringify({ error: `Tool '${call.function.name}' is not available to this sub-agent.` });
        calls.push({ tool: call.function.name, ok: false, detail: '工具不可用' });
      } else {
        if (signal?.aborted) return cancelled();
        try {
          const args = JSON.parse(call.function.arguments) as unknown;
          const record = await toolGateway.execute(call.function.name, args, call.id || call.function.name, task.permission_mode, () => signal?.aborted === true);
          result = capToolResult(JSON.stringify(record.result));
          const detail = summarizeArgs(args);
          calls.push({ tool: call.function.name, ok: true, detail });
          if (WRITE_TOOLS.has(call.function.name) && detail) {
            modifiedFiles.add(detail);
            const hash = await options.hashFile?.(detail);
            if (hash) fileHashes[detail] = hash;
          }
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          result = JSON.stringify({ error: message });
          calls.push({ tool: call.function.name, ok: false, detail: message });
        }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: result });
    }
    checkpoint('running');
  }
  checkpoint('turn_limit');
  return report('turn_limit', `子代理在 ${maxTurns} 轮内未给出最终回复，任务未完成。请勿当作已完成。`, ['子代理未给出最终回复；请核对已修改的文件后再决定下一步。']);
}

/** Text wrapper kept for callers that only need a readable summary. */
export async function runReadOnlySubagent(options: ReadOnlySubagentOptions): Promise<string> {
  const report = await runReadOnlySubagentDetailed(options);
  if (report.status === 'cancelled') throw new Error('Sub-agent was cancelled.');
  if (report.status === 'completed') return report.summary;
  const log = report.calls.map((call) => `- ${call.tool}: ${call.ok ? '成功' : '失败'}${call.detail ? `（${call.detail}）` : ''}`);
  const done = log.length > 0 ? `\n已执行的调用（按顺序）：\n${log.join('\n')}` : '\n尚未执行任何工具调用。';
  return `${report.summary}${done}\n验证状态：未验证。`;
}

function positiveOrUndefined(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Caps one tool result so a single large file read cannot fill the sub-agent's context. */
function capToolResult(text: string): string {
  if (text.length <= SUBAGENT_TOOL_RESULT_LIMIT) return text;
  return `${text.slice(0, SUBAGENT_TOOL_RESULT_LIMIT)}…[结果已截断，原长 ${text.length} 字符]`;
}

/** Path argument of a tool call, or empty string when none. Used in progress logs and modified-file tracking. */
function summarizeArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return '';
  const path = (args as { path?: unknown }).path;
  return typeof path === 'string' ? path : '';
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
