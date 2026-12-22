import { randomUUID } from 'node:crypto';
import { error, HieroError, type TaskContract } from './contracts.js';
import type { ModelParams } from './config.js';
import type { ModelProtocol } from './model-endpoint.js';

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: readonly string[];
  tool_call_id?: string;
  name?: string;
  tool_calls?: readonly ModelToolCall[];
}

export interface ModelToolDefinition {
  type: 'function';
  function: { name: string; description?: string; parameters: unknown };
}

export interface ModelToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ModelRequest {
  prompt: string;
  model?: string;
  messages?: readonly ModelMessage[];
  tools?: readonly ModelToolDefinition[];
  onDelta?: (text: string) => void;
  /** Aborts the in-flight request when the caller cancels (for example, the user pressed Stop). */
  signal?: AbortSignal;
}

export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface ModelResponse {
  model: string;
  token_id: string;
  content: string;
  tool_calls?: readonly ModelToolCall[];
  usage?: ModelUsage;
}

/** Reads OpenAI-style `usage` counts. Returns undefined when the provider omits them. */
function parseUsage(raw: unknown): ModelUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as { prompt_tokens?: unknown; completion_tokens?: unknown };
  if (typeof value.prompt_tokens !== 'number' || typeof value.completion_tokens !== 'number') return undefined;
  return { input_tokens: value.prompt_tokens, output_tokens: value.completion_tokens };
}

export interface ModelTransport {
  complete(request: ModelRequest, token: string): Promise<ModelResponse>;
}

interface TokenState {
  token: string;
  cooldownUntil: number;
  retired: boolean;
}

export class ModelGateway {
  private readonly tokens: TokenState[];
  private cursor = 0;

  public constructor(
    private readonly transport: ModelTransport,
    tokens: readonly string[],
    private readonly now: () => number = Date.now,
    private readonly cooldownMs = 60_000,
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void> = delay,
    private readonly onCall?: (event: { model: string; ok: boolean; inputTokens?: number; outputTokens?: number }) => void,
  ) {
    this.tokens = tokens.map((token) => ({ token, cooldownUntil: 0, retired: false }));
  }

  public async complete(task: TaskContract, request: Omit<ModelRequest, 'model'>): Promise<ModelResponse> {
    if (request.signal?.aborted) throw error('MOD-007', 'degradation', 'Model request was cancelled by the user.', 'Send a new message to continue.');
    const model = task.model_config.preferred_model;
    const models = [model, ...task.model_config.fallback_chain.filter((candidate) => candidate !== model)];
      const localModel = models[0];
      if (this.tokens.length === 0 && localModel) {
        return await this.transport.complete({ prompt: request.prompt, model: localModel, ...(request.messages ? { messages: request.messages } : {}), ...(request.tools ? { tools: request.tools } : {}), ...(request.onDelta ? { onDelta: request.onDelta } : {}), ...(request.signal ? { signal: request.signal } : {}) }, '');
      }
    if (this.tokens.length === 0) throw error('MOD-003', 'blocker', 'Token pool is empty.', 'Configure a model token or use a local OpenAI-compatible model that does not require authentication.');

    let attempted = 0;
    let lastRetryable = false;
    let cooldownWaits = 0;
    let lastStatus: number | undefined;
    let lastFailure: unknown;
    const maxAttempts = this.tokens.length * models.length * (1 + MAX_COOLDOWN_WAITS);
    while (attempted < maxAttempts) {
      let tokenState = this.nextAvailableToken();
      if (!tokenState && cooldownWaits < MAX_COOLDOWN_WAITS) {
        const waitMs = this.shortestCooldownWait();
        if (waitMs === undefined) break;
        cooldownWaits += 1;
        await this.sleep(waitMs, request.signal);
        if (request.signal?.aborted) throw error('MOD-007', 'degradation', 'Model request was cancelled by the user.', 'Send a new message to continue.');
        tokenState = this.nextAvailableToken();
      }
      if (!tokenState) break;
      const selectedModel = models[attempted % models.length];
      if (!selectedModel) throw error('MOD-001', 'blocker', 'No model is available for this request.', 'Configure a preferred model or fallback chain.');
      attempted += 1;
      try {
        const modelRequest: ModelRequest = { prompt: request.prompt, model: selectedModel, ...(request.messages ? { messages: request.messages } : {}), ...(request.tools ? { tools: request.tools } : {}), ...(request.onDelta ? { onDelta: request.onDelta } : {}), ...(request.signal ? { signal: request.signal } : {}) };
        const response = await this.transport.complete(modelRequest, tokenState.token);
        this.onCall?.({ model: selectedModel, ok: true, ...(response.usage?.input_tokens !== undefined ? { inputTokens: response.usage.input_tokens } : {}), ...(response.usage?.output_tokens !== undefined ? { outputTokens: response.usage.output_tokens } : {}) });
        return response;
      } catch (cause) {
        this.onCall?.({ model: selectedModel, ok: false });
        if (request.signal?.aborted) throw error('MOD-007', 'degradation', 'Model request was cancelled by the user.', 'Send a new message to continue.');
        if (cause instanceof HieroError && cause.record.code === 'MOD-007') throw cause;
        const status = statusCode(cause);
        lastStatus = status;
        lastFailure = cause;
        if (status === 429) {
          tokenState.cooldownUntil = this.now() + this.cooldownMs;
          lastRetryable = true;
          continue;
        }
        if (status === 401) {
          tokenState.retired = true;
          lastRetryable = true;
          continue;
        }
        if (isRetryableFailure(cause)) {
          lastRetryable = true;
          continue;
        }
        if (cause instanceof HieroError) throw cause;
        // Keep the transport's own message so the operator can see the real cause, not only the generic code.
        const detail = cause instanceof Error && cause.message ? `：${cause.message}` : '';
        throw error('MOD-002', 'blocker', `Model channel failed without a recoverable fallback${detail}`, 'Inspect the model transport and fallback configuration.');
      }
    }
    if (this.tokens.every((candidate) => candidate.retired)) {
      throw error('MOD-003', 'blocker', 'All model tokens were rejected (401).', 'Replace the invalid tokens in HIERO_LLM_TOKENS.');
    }
    if (lastRetryable) {
      const reason = failureReason(lastFailure, lastStatus);
      throw error('MOD-003', 'degradation', `No model token is currently available. 最后一次失败：${reason}，已等待冷却 ${cooldownWaits} 次。`, 'Wait for cooldown, check the endpoint, or configure another token.');
    }
    throw error('MOD-001', 'blocker', 'No model is available for this request.', 'Check model configuration, token health, and fallback channels.');
  }

  public tokenStatuses(): readonly { token: string; cooldownUntil: number; retired: boolean }[] {
    return this.tokens.map(({ token, cooldownUntil, retired }) => ({ token, cooldownUntil, retired }));
  }

  /** Milliseconds until the soonest non-retired token leaves cooldown; undefined when no token will recover. */
  private shortestCooldownWait(): number | undefined {
    const now = this.now();
    const waits = this.tokens
      .filter((candidate) => !candidate.retired && candidate.cooldownUntil > now)
      .map((candidate) => candidate.cooldownUntil - now);
    if (waits.length === 0) return undefined;
    return Math.min(...waits);
  }

  private nextAvailableToken(): TokenState | undefined {
    for (let offset = 0; offset < this.tokens.length; offset += 1) {
      const index = (this.cursor + offset) % this.tokens.length;
      const candidate = this.tokens[index];
      if (candidate && !candidate.retired && candidate.cooldownUntil <= this.now()) {
        this.cursor = (index + 1) % this.tokens.length;
        return candidate;
      }
    }
    return undefined;
  }
}

const MAX_COOLDOWN_WAITS = 3;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function statusCode(cause: unknown): number | undefined {
  if (cause instanceof HieroError) return undefined;
  if (typeof cause === 'object' && cause !== null && 'status' in cause && typeof cause.status === 'number') return cause.status;
  return undefined;
}

function isRetryableFailure(cause: unknown): boolean {
  const status = statusCode(cause);
  if (status !== undefined) return status >= 500;
  if (cause instanceof HieroError) return false;
  return cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError' || cause.name === 'TypeError');
}

function failureReason(cause: unknown, status: number | undefined): string {
  if (status === 429) return '上游限流（429）';
  if (status !== undefined) return `上游返回 ${status}`;
  if (cause instanceof Error && cause.name === 'TimeoutError') return '上游长时间无数据（连接停滞）';
  return '网络或上游异常';
}

export function parseTokenList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[,\n;]/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** One OpenAI-compatible provider with its own endpoint and keys, used for the models listed in `models`. */
export type { ModelProtocol } from './model-endpoint.js';

export const MODEL_PROTOCOLS: readonly ModelProtocol[] = ['openai', 'openai-responses', 'anthropic', 'gemini'];

/** Returns the protocol for a raw env/form value, falling back to 'openai' when unset or unknown. */
export function parseModelProtocol(raw: string | undefined): ModelProtocol {
  const value = (raw ?? '').trim();
  return (MODEL_PROTOCOLS as readonly string[]).includes(value) ? (value as ModelProtocol) : 'openai';
}

export interface ModelProviderConfig {
  name: string;
  endpoint: string;
  tokens: string[];
  models: string[];
  /** Wire protocol the endpoint speaks. Defaults to 'openai' (Chat Completions). */
  protocol: ModelProtocol;
}

/**
 * Parses HIERO_LLM_PROVIDERS, a JSON array such as
 * [{"name":"openai","endpoint":"https://api.openai.com/v1","tokens":["sk-a","sk-b"],"models":["gpt-4o"]}].
 * Empty or unset input means no extra providers.
 */
export function parseProviderList(raw: string | undefined): ModelProviderConfig[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('HIERO_LLM_PROVIDERS 不是合法的 JSON 数组。');
  }
  if (!Array.isArray(parsed)) throw new Error('HIERO_LLM_PROVIDERS 必须是 JSON 数组。');
  return parsed.map((item, index) => {
    const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `provider-${index + 1}`;
    const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
    const tokens = Array.isArray(entry.tokens) ? entry.tokens.filter((token): token is string => typeof token === 'string' && token.trim() !== '').map((token) => token.trim()) : [];
    const models = Array.isArray(entry.models) ? entry.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '').map((model) => model.trim()) : [];
    if (!endpoint) throw new Error(`HIERO_LLM_PROVIDERS 中的供应商 ${name} 缺少 endpoint。`);
    if (models.length === 0) throw new Error(`HIERO_LLM_PROVIDERS 中的供应商 ${name} 缺少 models。`);
    const protocol = entry.protocol ?? 'openai';
    if (typeof protocol !== 'string' || !(MODEL_PROTOCOLS as readonly string[]).includes(protocol)) {
      throw new Error(`HIERO_LLM_PROVIDERS 中的供应商 ${name} 的 protocol 必须是 ${MODEL_PROTOCOLS.join(' / ')} 之一。`);
    }
    return { name, endpoint, tokens, models, protocol: protocol as ModelProtocol };
  });
}

/**
 * Routes each request to the gateway whose provider lists the requested model.
 * Models not listed by any provider go to the default gateway (the HIERO_LLM_ENDPOINT / HIERO_LLM_TOKENS pool).
 */
/** Anything that can complete a task; implemented by ModelGateway and RoutedModelGateway. */
export interface CompletionGateway {
  complete(task: TaskContract, request: Omit<ModelRequest, 'model'>): Promise<ModelResponse>;
}

export class RoutedModelGateway implements CompletionGateway {
  private readonly routes = new Map<string, ModelGateway>();

  public constructor(
    private readonly fallback: ModelGateway,
    providers: readonly { config: ModelProviderConfig; gateway: ModelGateway }[] = [],
  ) {
    for (const { config, gateway } of providers) {
      for (const model of config.models) this.routes.set(model, gateway);
    }
  }

  public async complete(task: TaskContract, request: Omit<ModelRequest, 'model'>): Promise<ModelResponse> {
    const model = task.model_config.preferred_model;
    const target = this.routes.get(model) ?? this.fallback;
    return target.complete(task, request);
  }
}

function toWireMessage(message: ModelMessage): Record<string, unknown> {
  const { images, ...rest } = message;
  if (!images || images.length === 0) return rest;
  return { ...rest, content: [{ type: 'text', text: message.content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] };
}

export class OpenAICompatibleTransport implements ModelTransport {
  public constructor(
    private readonly endpoint: string,
    private readonly timeoutMs = 120_000,
    private readonly maxTokens?: number,
    private readonly paramsFor: (model: string | undefined) => ModelParams = () => ({}),
    private readonly redirect: RequestRedirect = 'follow',
  ) {}

  /** Per-model params from config win over the env-level max token default. */
  private requestParams(model: string | undefined): ModelParams {
    const configured = this.paramsFor(model);
    const maxTokens = configured.max_tokens ?? this.maxTokens;
    return {
      ...(configured.temperature !== undefined ? { temperature: configured.temperature } : {}),
      ...(configured.top_p !== undefined ? { top_p: configured.top_p } : {}),
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    };
  }

  public async complete(request: ModelRequest, token: string): Promise<ModelResponse> {
    const controller = new AbortController();
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const armTimer = () => {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
    };
    armTimer();
    const onCancel = () => controller.abort();
    if (request.signal?.aborted) controller.abort();
    request.signal?.addEventListener('abort', onCancel, { once: true });
    try {
      const endpoint = this.endpoint;
      if (!endpoint) throw error('MOD-002', 'blocker', 'Model endpoint is not configured.', 'Set HIERO_LLM_ENDPOINT before starting the runtime.');
      const streaming = request.onDelta !== undefined;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (token) headers.authorization = 'Bearer ' + token;
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: this.redirect,
        headers,
        body: JSON.stringify({
          model: request.model,
          messages: (request.messages ?? [{ role: 'user', content: request.prompt }]).map(toWireMessage),
          ...this.requestParams(request.model),
          ...(request.tools ? { tools: request.tools } : {}),
          ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300).trim();
        const failure = new Error(`Model request failed with status ${response.status}${detail ? `: ${detail}` : ''}`) as Error & { status: number };
        failure.status = response.status;
        throw failure;
      }
      const isEventStream = (response.headers.get('content-type') ?? '').includes('text/event-stream');
      if (streaming && isEventStream && response.body) {
        return await readStream(response.body, request.model ?? 'unknown', token, request.onDelta!, armTimer);
      }
      const payload: unknown = await response.json();
      return parseModelResponse(payload, request.model ?? 'unknown', token);
    } catch (cause) {
      if (request.signal?.aborted) throw error('MOD-007', 'degradation', 'Model request was cancelled by the user.', 'Send a new message to continue.');
      if (timedOut) throw Object.assign(new Error(`Model request stalled: no data received for ${this.timeoutMs}ms.`, { cause }), { name: 'TimeoutError' });
      throw cause;
    } finally {
      if (timeout) clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onCancel);
    }
  }
}

async function readStream(body: ReadableStream<Uint8Array>, model: string, token: string, onDelta: (text: string) => void, onChunk: () => void): Promise<ModelResponse> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  let content = '';
  let usage: ModelUsage | undefined;
  const toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: unknown;
    try { chunk = JSON.parse(data); } catch { return; }
    usage = parseUsage((chunk as { usage?: unknown }).usage) ?? usage;
    const delta = (chunk as { choices?: { delta?: { content?: unknown; tool_calls?: unknown } }[] }).choices?.[0]?.delta;
    const text = delta?.content;
    if (typeof text === 'string' && text.length > 0) {
      content += text;
      onDelta(text);
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const part of delta.tool_calls as { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]) {
        const index = typeof part.index === 'number' ? part.index : toolCalls.length;
        const current = toolCalls[index] ?? (toolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (typeof part.id === 'string' && part.id) current.id = part.id;
        if (typeof part.function?.name === 'string') current.function.name += part.function.name;
        if (typeof part.function?.arguments === 'string') current.function.arguments += part.function.arguments;
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk();
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  handleLine(buffer);
  const completed = toolCalls.filter((call) => call.function.name.length > 0);
  return { model, token_id: token, content, ...(completed.length > 0 ? { tool_calls: completed } : {}), ...(usage ? { usage } : {}) };
}

function parseModelResponse(payload: unknown, model: string, token: string): ModelResponse {
  if (typeof payload !== 'object' || payload === null) throw error('MOD-004', 'blocker', 'Model response format is invalid.', 'Check the provider response schema.');
  const choice = (payload as { choices?: unknown[] }).choices?.[0];
  const message = choice && typeof choice === 'object' ? (choice as { message?: unknown }).message : undefined;
  if (typeof message !== 'object' || message === null) throw error('MOD-004', 'blocker', 'Model response is missing a valid message.', 'Check the provider response schema.');
  const content = (message as { content?: unknown }).content;
  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (content !== undefined && content !== null && typeof content !== 'string') throw error('MOD-004', 'blocker', 'Model response content is invalid.', 'Check the provider response schema.');
  if (toolCalls !== undefined && toolCalls !== null && !Array.isArray(toolCalls)) throw error('MOD-004', 'blocker', 'Model tool calls are invalid.', 'Check the provider response schema.');
  const parsedCalls = Array.isArray(toolCalls) ? toolCalls.map(parseToolCall) : undefined;
  const usage = parseUsage((payload as { usage?: unknown }).usage);
  return { model, token_id: token, content: typeof content === 'string' ? content : '', ...(parsedCalls && parsedCalls.length > 0 ? { tool_calls: parsedCalls } : {}), ...(usage ? { usage } : {}) };
}

function parseToolCall(raw: unknown): ModelToolCall {
  if (typeof raw !== 'object' || raw === null) throw error('MOD-004', 'blocker', 'Model tool call format is invalid.', 'Check the provider response schema.');
  const value = raw as { id?: unknown; type?: unknown; function?: unknown };
  const fn = value.function;
  if (typeof value.id !== 'string' || value.type !== 'function' || typeof fn !== 'object' || fn === null || typeof (fn as { name?: unknown }).name !== 'string' || typeof (fn as { arguments?: unknown }).arguments !== 'string') {
    throw error('MOD-004', 'blocker', 'Model tool call format is invalid.', 'Check the provider response schema.');
  }
  return { id: value.id, type: 'function', function: { name: (fn as { name: string }).name, arguments: (fn as { arguments: string }).arguments } };
}

export const mockModelTransport = (responses: readonly ModelResponse[]): ModelTransport => {
  let index = 0;
  return { complete: async () => responses[index++] ?? { model: 'mock', token_id: randomUUID(), content: 'mock response' } };
};
