import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type FormEvent as ReactFormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewHeaderActionsProps } from 'dockview-react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useShallow } from 'zustand/react/shallow';
import type { ReactElement, SetStateAction } from 'react';
import { usePreferences, useSubagentPreferences, useWorkspacePreferences, applyPreferenceTheme } from './settings';
import { clearConsoleEntries, evaluateInPage, getDevtoolsSnapshot, subscribeDevtools } from './devtools';
import { handleCodeCopy, highlightCode, renderMarkdown, renderPartialMarkdown, splitStreamingBlocks } from './markdown';
import { renderMarkmaps, renderMermaidBlocks } from './diagram-render';
import { PermissionModePicker, isPermissionLabel, readStoredPermission } from './permission-mode';
import { ApprovalDialog, type ApprovalDialogRequest } from './approval-dialog';
import { batchRisk } from './approval-model';
import { AskUserDialog, type AskUserRequest } from './ask-user-dialog';
import { DocsCenter } from './docs-center';
import { DiffPanel, requestWorktreeAction } from './diff-panel';
import { ProcessPanel } from './process-panel';
import { GitPanel } from './git-panel';
import { UsagePanel } from './usage-panel';
import { chatModelOptions, readStoredDefaultModel, readStoredModelCatalog } from './model-catalog-store';
import { RUNTIME_WS_URL } from './runtime-url';
import { SystemStatus } from './system-status';
import { runtimeSocketFor, type RuntimeSocketMessage } from './runtime-socket';
import { estimateCostUsd, formatCost } from './token-cost';
import { SettingsBuffer } from './settings-buffer';
import { requestWorkspace, setDefaultWorkspaceProvider } from './workspace-request';
import { MemoryBuffer } from './memory-panel';
import { SkillsBuffer } from './skills-panel';
import { FileManagerBuffer, requestOpenFile, setOpenPanelHandler } from './file-manager-panel';
import { TerminalBuffer } from './terminal-panel';
import { TaskList } from './task-list';
import { HieroLogo } from './hiero-logo';
import { OrganizationRunReview } from './organization-run-review';

import { MAX_TEXT_PREVIEW_BYTES, classifyFile, folderNameFromEntry } from './dropped-files';
import { FileRefChip, FilePreviewDialog, type DroppedFileRef } from './file-ref';
import { compactionBoundary, insertDivider, sendableMessages } from './compaction';
import { shortcutFromEvent, type ShortcutAction } from './shortcut-model';


type RuntimeMessage = RuntimeSocketMessage;

type PanelKind = 'chat' | 'debug' | 'settings' | 'schedules' | 'task-history' | 'knowledge' | 'organization-check' | 'browser' | 'terminal' | 'files' | 'skills' | 'memory' | 'docs' | 'diff' | 'git' | 'usage' | 'process';

const PANEL_TITLES: Record<PanelKind, string> = {
  chat: '对话',
  debug: '调试控制台',
  settings: '设置',
  schedules: '定时任务',
  'task-history': '任务历史',
  knowledge: '知识库',
  'organization-check': '组织验收',
  browser: '浏览器',
  terminal: '终端',
  files: '文件管理器',
  skills: '技能管理',
  memory: '记忆',
  docs: '文档',
  diff: '变更审阅',
  git: '源代码管理',
  usage: '成本 / 用量',
  process: '后台进程',
};

const PANEL_KINDS = Object.keys(PANEL_TITLES) as PanelKind[];

// 单例面板：同一工作区只保留一个，重复打开时切换到已有面板
const SINGLETON_PANEL_KINDS = new Set<PanelKind>(['memory', 'skills', 'usage', 'schedules', 'task-history', 'knowledge', 'organization-check', 'process', 'debug', 'settings', 'diff', 'git']);
// 顶部菜单分组：工作（日常交互）、资源（技能与记忆）、系统（用量与调试设置）；文档与布局单独放在布局组
const MENU_GROUPS: { title: string; kinds: PanelKind[] }[] = [
 { title: '工作', kinds: ['chat', 'terminal', 'files', 'browser', 'diff', 'git'] },
 { title: '资源', kinds: ['skills', 'memory', 'knowledge', 'schedules', 'task-history', 'organization-check', 'process'] },
 { title: '系统', kinds: ['usage', 'debug', 'settings'] },
];
const MENU_GROUPED_KINDS = new Set<PanelKind>(MENU_GROUPS.flatMap((group) => group.kinds));
const MENU_GROUPS_RESOLVED = [
 ...MENU_GROUPS.map((group) => ({ title: group.title, kinds: group.kinds.filter((kind) => PANEL_KINDS.includes(kind)) })),
 { title: '其他', kinds: PANEL_KINDS.filter((kind) => !MENU_GROUPED_KINDS.has(kind) && kind !== 'docs') },
].filter((group) => group.kinds.length > 0);

const DEFAULT_SCREEN = '默认';

interface BufferEntry {
  id: string;
  kind: PanelKind;
  workspaceId: string;
}

interface WorkspaceState {
  screens: Record<string, unknown | null>;
  activeScreen: string;
  buffers: BufferEntry[];
  roots: Record<string, string>;
  setSerializedLayout: (layout: unknown) => void;
  setActiveScreen: (name: string) => void;
  addScreen: (name: string, root?: string) => void;
  removeScreen: (name: string) => void;
  resetLayout: () => void;
  addBuffer: (kind: PanelKind, workspaceId: string) => string;
  removeBuffer: (id: string) => void;
  clearBuffers: (workspaceId: string) => void;
  browserUrls: Record<string, string>;
  setBrowserUrl: (id: string, url: string) => void;
}

const useWorkspaceStore = create<WorkspaceState>()(persist((set) => ({
  screens: { [DEFAULT_SCREEN]: null },
  activeScreen: DEFAULT_SCREEN,
  buffers: [],
  roots: {},
  browserUrls: {},
  setSerializedLayout: (layout) => set((state) => ({ screens: { ...state.screens, [state.activeScreen]: layout } })),
  setActiveScreen: (name) => set({ activeScreen: name }),
  addScreen: (name, root) => set((state) => ({
    screens: { ...state.screens, [name]: null },
    roots: root ? { ...state.roots, [name]: root } : state.roots,
    activeScreen: name,
  })),
  removeScreen: (name) => set((state) => {
    if (name === DEFAULT_SCREEN) return {};
    const { [name]: _layout, ...screens } = state.screens;
    const { [name]: _root, ...roots } = state.roots;
    const owned = new Set(state.buffers.filter((buffer) => buffer.workspaceId === name).map((buffer) => buffer.id));
    const browserUrls = Object.fromEntries(Object.entries(state.browserUrls).filter(([id]) => !owned.has(id)));
    return {
      screens,
      roots,
      buffers: state.buffers.filter((buffer) => !owned.has(buffer.id)),
      browserUrls,
      activeScreen: state.activeScreen === name ? DEFAULT_SCREEN : state.activeScreen,
    };
  }),
  resetLayout: () => set((state) => ({ screens: { ...state.screens, [state.activeScreen]: null } })),
  addBuffer: (kind, workspaceId) => {
    const id = `buffer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((state) => ({ buffers: [...state.buffers, { id, kind, workspaceId }] }));
    return id;
  },
  removeBuffer: (id) => set((state) => {
    const { [id]: _removed, ...browserUrls } = state.browserUrls;
    return { buffers: state.buffers.filter((buffer) => buffer.id !== id), browserUrls };
  }),
  clearBuffers: (workspaceId) => set((state) => {
    const owned = new Set(state.buffers.filter((buffer) => buffer.workspaceId === workspaceId).map((buffer) => buffer.id));
    const browserUrls = Object.fromEntries(Object.entries(state.browserUrls).filter(([id]) => !owned.has(id)));
    return { buffers: state.buffers.filter((buffer) => !owned.has(buffer.id)), browserUrls };
  }),
  setBrowserUrl: (id, url) => set((state) => ({ browserUrls: { ...state.browserUrls, [id]: url } })),
}), {
  name: 'hiero-workspace',
  version: 2,
  migrate: (persisted, version) => {
    const state = persisted as Partial<WorkspaceState>;
    if (version < 2 && state.buffers) {
      const buffers = state.buffers.filter((buffer) => Object.hasOwn(PANEL_TITLES, buffer.kind));
      return { ...state, buffers: version < 1 ? buffers.map((buffer) => ({ ...buffer, workspaceId: DEFAULT_SCREEN })) : buffers };
    }
    return state;
  },
}));

// Root directory of the active workspace; undefined falls back to the backend default.
function activeWorkspaceRoot(): string | undefined {
  const state = useWorkspaceStore.getState();
  return state.roots[state.activeScreen] || undefined;
}

interface ToolStep {
  name: string;
  arguments: string;
  result: string;
}

interface TraceEvent {
  seq: number;
  kind: 'model_call' | 'tool_call' | 'subagent_call' | 'reply' | 'error';
  label: string;
  startedAt: number;
  durationMs?: number;
  ok?: boolean;
  detail?: string;
}

/** One ordered piece of an assistant turn: narration text or a tool call, in the order they happened. */
type ChatSegment = { kind: 'text'; text: string } | { kind: 'tool'; step: ToolStep } | { kind: 'agent-result'; id: string; result: unknown };

/** Appends a text delta, extending the last text segment when there is one. Returns a new array. */
function appendTextSegment(segments: ChatSegment[], text: string): ChatSegment[] {
  if (!text) return segments;
  const last = segments[segments.length - 1];
  if (last?.kind === 'text') return [...segments.slice(0, -1), { kind: 'text', text: last.text + text }];
  return [...segments, { kind: 'text', text }];
}

type PlanStepStatus = 'pending' | 'in_progress' | 'done';
/** `id` is assigned by the backend and stays stable across model revisions and user edits. */
interface PlanStep { id: string; title: string; status: PlanStepStatus }

const PLAN_STATUS_LABEL: Record<PlanStepStatus, string> = { pending: '待办', in_progress: '进行中', done: '完成' };

/**
 * The plan zone of the run board. It shows the plan read-only; while the run is pending, 编辑 opens a draft
 * where steps can be retitled, re-statused, removed, or added. 保存 sends the whole draft as one edit.
 */
function PlanEditor({ plan, pending, onSave }: { plan: PlanStep[]; pending: boolean; onSave: (steps: Array<{ title: string; status: PlanStepStatus }>) => void }) {
  const [draft, setDraft] = useState<Array<{ title: string; status: PlanStepStatus }> | null>(null);
  const done = plan.filter((step) => step.status === 'done').length;
  const canSave = draft !== null && draft.length > 0 && draft.every((step) => step.title.trim().length > 0);
  return <div className="chat-run-region">
    <header className="chat-run-board-head">
      <span>计划</span>
      <span className="chat-run-board-progress">{done}/{plan.length}</span>
      {pending && draft === null && <button type="button" className="chat-plan-edit" onClick={() => setDraft(plan.map(({ title, status }) => ({ title, status })))}>编辑</button>}
    </header>
    {draft === null && <ol className="chat-plan-steps">
      {plan.map((step) => <li key={step.id} className={`chat-plan-step chat-plan-${step.status}`}>
        <span className="chat-plan-mark" aria-hidden="true">{step.status === 'done' ? '✓' : step.status === 'in_progress' ? '›' : '·'}</span>
        <span className="chat-plan-title">{step.title}</span>
        <span className="chat-plan-status">{PLAN_STATUS_LABEL[step.status]}</span>
      </li>)}
    </ol>}
    {draft !== null && <div className="chat-plan-draft">
      {draft.map((step, index) => <div key={index} className="chat-plan-draft-row">
        <input aria-label={`第 ${index + 1} 步标题`} value={step.title} maxLength={200} onChange={(event) => setDraft(draft.map((item, i) => i === index ? { ...item, title: event.target.value } : item))} />
        <select aria-label={`第 ${index + 1} 步状态`} value={step.status} onChange={(event) => setDraft(draft.map((item, i) => i === index ? { ...item, status: event.target.value as PlanStepStatus } : item))}>
          {(Object.keys(PLAN_STATUS_LABEL) as PlanStepStatus[]).map((status) => <option key={status} value={status}>{PLAN_STATUS_LABEL[status]}</option>)}
        </select>
        <button type="button" aria-label={`删除第 ${index + 1} 步`} onClick={() => setDraft(draft.filter((_, i) => i !== index))}>×</button>
      </div>)}
      <div className="chat-plan-draft-actions">
        <button type="button" disabled={draft.length >= 20} onClick={() => setDraft([...draft, { title: '', status: 'pending' }])}>添加步骤</button>
        <button type="button" onClick={() => setDraft(null)}>取消</button>
        <button type="button" disabled={!canSave} onClick={() => { onSave(draft.map((step) => ({ title: step.title.trim(), status: step.status }))); setDraft(null); }}>保存</button>
      </div>
    </div>}
  </div>;
}

/** Keeps only well-formed plan steps from a CHAT_PLAN payload. */
function parsePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): PlanStep[] => {
    const id = typeof item?.id === 'string' ? item.id : '';
    const title = typeof item?.title === 'string' ? item.title : '';
    const status = item?.status;
    if (!id || !title || (status !== 'pending' && status !== 'in_progress' && status !== 'done')) return [];
    return [{ id, title, status }];
  });
}

/** Builds the text-only content and tool list that older message rendering and persistence still use. */
function summarizeSegments(segments: ChatSegment[]): { content: string; steps: ToolStep[] } {
  let content = '';
  const steps: ToolStep[] = [];
  for (const segment of segments) {
    if (segment.kind === 'text') content += segment.text;
    else if (segment.kind === 'tool') steps.push(segment.step);
  }
  return { content, steps };
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: string[];
  files?: string[];
  steps?: ToolStep[];
  /** Interleaved text and tool steps in arrival order; absent on messages saved before this layout. */
  segments?: ChatSegment[];
  usage?: ChatUsage;
  model?: string;
  /** Execution and verification status reported by the backend; kept separate so "finished" is never shown as "verified". */
  status?: ReplyStatus;
  trace?: TraceEvent[];
  requestId?: string;
  completedAt?: number;
  /** Marks a divider inserted where a manual compaction happened. */
  compactedMarker?: boolean;
}

interface ChatUsage { input_tokens: number; output_tokens: number; calls: number; duration_ms: number }

const EXECUTION_LABELS: Record<string, string> = { completed: '已完成', incomplete: '未完成', failed: '失败', cancelled: '已取消' };
const VERIFICATION_LABELS: Record<string, string> = { not_run: '未验证', passed: '通过', failed: '未通过' };

interface ReplyStatus { execution: string; verification: string; summary: string[] }

/** Reads the backend status; ignores malformed payloads so an older server never breaks the chat. */
function parseReplyStatus(value: unknown): ReplyStatus | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const status = value as Partial<ReplyStatus>;
  if (typeof status.execution !== 'string' || typeof status.verification !== 'string' || !Array.isArray(status.summary)) return undefined;
  return { execution: status.execution, verification: status.verification, summary: status.summary.filter((line): line is string => typeof line === 'string') };
}

const MAX_CHAT_IMAGES = 4;
const MAX_IMAGE_EDGE = 1600;

function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      const context = canvas.getContext('2d');
      if (!context) { URL.revokeObjectURL(url); reject(new Error('无法处理图片')); return; }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.9));
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`无法读取图片 ${file.name}`)); };
    image.src = url;
  });
}

interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  updatedAt: number;
  /** Summary of messages[0..compactedUpTo); later requests send the summary plus the messages after it. */
  compactedSummary?: string;
  compactedUpTo?: number;
  /** 'auto' titles come from the first message or the title model; 'manual' ones come from a rename and are never replaced. */
  titleSource?: 'auto' | 'manual';
  /** Pinned conversations list first, in the order they were pinned. */
  pinnedAt?: number;
}

interface ContextUsageView { window: number; total: number; system: number; tools: number; tool_results: number; messages: number }

function parseContextUsage(raw: unknown): ContextUsageView | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return { window: num(item.window), total: num(item.total), system: num(item.system), tools: num(item.tools), tool_results: num(item.tool_results), messages: num(item.messages) };
}

export interface ChatOptions {
  model: string;
  permission: string;
  workspace: string;
}

// 顶部菜单：鼠标距窗口顶边多少像素内触发展开；离开菜单后延迟收起，避免抖动。
const HOT_EDGE_PX = 6;
const HOT_EDGE_HIDE_DELAY_MS = 400;
const TIMESTAMP_IDLE_HIDE_MS = 1500;

interface ChatRunState {
  requestId: string;
  conversationId: string;
  status: 'running' | 'waiting_approval' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
  pending: boolean;
  /** Ordered text and tool segments for the reply in progress. Only the streaming bubble subscribes to this. */
  streamingSegments: ChatSegment[];
  /** Supplements sent while a run is in progress, shown until the backend applies or rejects them. */
  steers: ChatSteer[];
  /** The step plan the model published with update_plan for the latest run. Empty when the run did not plan. */
  plan: PlanStep[];
  error: string | null;
  lastEventSeq: number;
}

const EMPTY_SEGMENTS: ChatSegment[] = [];
const EMPTY_STEERS: ChatSteer[] = [];
const EMPTY_PLAN: PlanStep[] = [];

function viewedRun(state: ChatState): ChatRunState | undefined {
  const id = state.activeRunByConversationId[state.activeId];
  return id ? state.runsByRequestId[id] : Object.values(state.runsByRequestId).findLast((run) => run.conversationId === state.activeId);
}

interface ChatState {
  conversations: Conversation[];
  activeId: string;
  runsByRequestId: Record<string, ChatRunState>;
  activeRunByConversationId: Record<string, string>;
  compactingByConversationId: Record<string, boolean>;
  errorsByConversationId: Record<string, string | null>;
  /** Latest context usage per conversation id, requested when the session info panel opens. */
  contextUsage: Record<string, ContextUsageView>;
  requestContextUsage: (conversationId: string) => void;
  compactConversation: (conversationId: string) => void;
  browserPageToShare: string | null;
  shareBrowserPage: (url: string) => void;
  takeBrowserPageShare: () => string | null;
  options: ChatOptions;
  setOption: <K extends keyof ChatOptions>(key: K, value: ChatOptions[K]) => void;
  newConversation: () => void;
  selectConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  deleteConversation: (id: string) => void;
  deleteConversations: (ids: string[]) => void;
  togglePin: (id: string) => void;
  rewindConversation: (messageIndex: number) => void;
  forkConversation: (messageIndex: number) => void;
  /** Rewinds to a user message and sends its edited text in its place. */
  editAndResend: (messageIndex: number, text: string) => void;
  send:  (text: string, images?: string[], sharedUrls?: string[], taskCard?: { acceptance_criteria: string[]; budget_envelope: { max_tokens: number; max_time_ms: number } }) => void;
  retry: () => void;
  cancel: (requestId: string) => void;
  /** Adds a supplement to the run in progress; it takes effect at the next model call. */
  steer: (requestId: string, text: string) => void;
  /** Replaces the whole plan of the run in progress; the edit takes effect at the next model call. */
  steerPlan: (requestId: string, steps: Array<{ title: string; status: PlanStepStatus }>) => void;
}

/** A user supplement sent during a run. `queued` waits for the backend; `applied` is in the model context; `rejected` was not used. */
interface ChatSteer {
  id: string;
  text: string;
  status: 'queued' | 'applied' | 'rejected';
  reason?: string;
}

function readPathArgument(rawArguments: string): string {
  try {
    const parsed = JSON.parse(rawArguments) as { path?: unknown };
    return typeof parsed.path === 'string' ? parsed.path : '';
  } catch {
    return '';
  }
}

const COMPOSER_INTENTS = [
  { label: '只分析', instruction: '【只分析】只收集必要的只读证据，说明发现、依据和不确定项；不修改文件、不执行会改变状态的操作。' },
  { label: '先出计划', instruction: '【先出计划】先说明目标、步骤、风险和验收标准，列出需要我确认的决定；等我确认后再执行，不修改文件。' },
  { label: '执行并验收', instruction: '【执行并验收】按当前权限和审批要求执行；完成后运行与任务直接相关的检查，报告改动、检查结果和未验证项。没有证据时不要宣称验收通过。' },
];
/** Messages to send to the backend: the summary covers the older part, so only the messages after it are sent. Divider rows are never sent. */
function sendableHistory(conversation: Conversation, extra: ChatMessage[] = []): ChatMessage[] {
  return sendableMessages(conversation, extra);
}

function createConversation(): Conversation {
  return { id: `conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, title: '新对话', messages: [], updatedAt: Date.now() };
}

/** Last serialized value written per storage key, so unchanged state skips the localStorage write. */
const lastPersisted = new Map<string, string>();
/** Remembers the in-flight chat request so a page reload can re-attach to it. */
const ACTIVE_REQUEST_KEY = 'hiero-active-request';
const ACTIVE_REQUESTS_KEY = 'hiero-active-requests';
const RECONNECT_RETRY_MS = 1500;

function readActiveRequests(): Array<{ conversationId: string; requestId: string; cancelRequested: boolean }> {
  try {
    const raw = localStorage.getItem(ACTIVE_REQUESTS_KEY) ?? localStorage.getItem(ACTIVE_REQUEST_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((item: unknown) => {
      if (!item || typeof item !== 'object' || !('conversationId' in item) || !('requestId' in item) || typeof item.conversationId !== 'string' || typeof item.requestId !== 'string') throw new Error('运行恢复记录格式无效');
      return [{ conversationId: item.conversationId, requestId: item.requestId, cancelRequested: 'cancelRequested' in item && item.cancelRequested === true }];
    });
  } catch (cause) {
    console.error('无法读取运行恢复记录', cause);
    return [];
  }
}

function writeActiveRequests(requests: Iterable<{ conversationId: string; requestId: string; cancelRequested?: boolean }>): void {
  localStorage.setItem(ACTIVE_REQUESTS_KEY, JSON.stringify(Array.from(requests, ({ conversationId, requestId, cancelRequested }) => ({ conversationId, requestId, cancelRequested }))));
  localStorage.removeItem(ACTIVE_REQUEST_KEY);
}

const useChatStore = create<ChatState>()(persist((set, get) => {
  let socket: WebSocket | null = null;
  const requests = new Map<string, { conversationId: string; requestId: string; cancelRequested?: boolean; pendingFiles: string[]; pendingTrace?: TraceEvent[]; deltaBuffer: string; deltaFrame?: number; textBreak: boolean }>();
  const updateRun = (requestId: string, change: Partial<ChatRunState> | ((run: ChatRunState) => Partial<ChatRunState>)) => set((state) => {
    const run = state.runsByRequestId[requestId];
    if (!run) return state;
    const updated = { ...run, ...(typeof change === 'function' ? change(run) : change) };
    if (!updated.pending) sentOnSocket.delete(requestId);
    const active = { ...state.activeRunByConversationId };
    if (!updated.pending && active[run.conversationId] === requestId) delete active[run.conversationId];
    return { runsByRequestId: { ...state.runsByRequestId, [requestId]: updated }, activeRunByConversationId: active };
  });
  const setError = (conversationId: string, error: string | null) => set((state) => ({ errorsByConversationId: { ...state.errorsByConversationId, [conversationId]: error } }));
  const currentRunning = () => !!get().activeRunByConversationId[get().activeId];
  // The request whose chat message was queued on the socket; onopen must not re-attach it.
  const sentOnSocket = new Set<string>();
  const failedSends = new Map<string, { text: string; images: string[]; sharedUrls: string[]; taskCard?: { acceptance_criteria: string[]; budget_envelope: { max_tokens: number; max_time_ms: number } } }>();
  /** Deltas arrive per token; they are merged and written to the store at most once per animation frame. */
  /** Set after a tool call or reset so the next delta opens a new text segment instead of extending the previous one. */
  const flushDeltas = (requestId: string) => {
    const request = requests.get(requestId);
    if (!request) return;
    if (request.deltaFrame !== undefined) {
      cancelAnimationFrame(request.deltaFrame);
      request.deltaFrame = undefined;
    }
    if (!request.deltaBuffer) return;
    const text = request.deltaBuffer;
    request.deltaBuffer = '';
    const startNew = request.textBreak;
    request.textBreak = false;
    updateRun(requestId, (state) => ({
      streamingSegments: startNew
        ? [...state.streamingSegments, { kind: 'text', text }]
        : appendTextSegment(state.streamingSegments, text),
    }));
  };
  const queueDelta = (requestId: string, text: string) => {
    const request = requests.get(requestId);
    if (!request) return;
    request.deltaBuffer += text;
    if (request.deltaFrame === undefined) request.deltaFrame = requestAnimationFrame(() => { request.deltaFrame = undefined; flushDeltas(requestId); });
  };
  const discardDeltas = (requestId: string) => {
    const request = requests.get(requestId);
    if (!request) return;
    request.deltaBuffer = '';
    if (request.deltaFrame !== undefined) cancelAnimationFrame(request.deltaFrame);
    request.deltaFrame = undefined;
  };
  /** Turns the in-flight stream into a finished assistant message and clears the stream state. */
  const finishStream = (requestId: string, extra: Partial<ChatMessage>): ChatMessage => {
    flushDeltas(requestId);
    const request = requests.get(requestId)!;
    const segments = get().runsByRequestId[requestId]!.streamingSegments;
    const summary = summarizeSegments(segments);
    const files = request.pendingFiles.length > 0 ? [...new Set(request.pendingFiles)] : undefined;
    const message: ChatMessage = {
      role: 'assistant',
      content: summary.content,
      segments: segments.length > 0 ? segments : undefined,
      steps: summary.steps.length > 0 ? summary.steps : undefined,
      files,
      completedAt: Date.now(),
      ...extra,
    };
    request.pendingFiles = [];
    request.pendingTrace = undefined;
    return message;
  };
  /** Usage and compaction requests are independent of chat turns, so they are matched by request id here. */
  const sideRequests = new Map<string, { kind: 'usage' | 'compact' | 'title'; conversationId: string }>();
  const updateConversation = (id: string, change: (conv: Conversation) => Conversation) =>
    set((state) => ({ conversations: state.conversations.map((conv) => (conv.id === id ? change(conv) : conv)) }));
  /** AI titles are requested at most once per conversation, after its first exchange, and only while the title is not manual. */
  const titleRequested = new Set<string>();
  const requestConversationTitle = (conversationId: string, assistantText: string) => {
    if (titleRequested.has(conversationId)) return;
    const state = get();
    const conversation = state.conversations.find((conv) => conv.id === conversationId);
    if (!conversation || conversation.titleSource === 'manual') return;
    const userText = conversation.messages.find((message) => message.role === 'user')?.content ?? '';
    if (!userText.trim() || !assistantText.trim()) return;
    titleRequested.add(conversationId);
    const requestId = `title-${Date.now()}`;
    sideRequests.set(requestId, { kind: 'title', conversationId });
    const payload = JSON.stringify({ type: 'chat_title', request_id: requestId, user_text: userText, assistant_text: assistantText, workspace: state.options.workspace });
    const target = ensureSocket();
    if (target.readyState === WebSocket.OPEN) target.send(payload);
    else target.addEventListener('open', () => target.send(payload), { once: true });
  };
  const handleSideChannel = (message: RuntimeMessage) => {
    const requestId = typeof message.payload?.request_id === 'string' ? message.payload.request_id : '';
    const pending = sideRequests.get(requestId);
    if (!pending) return;
    sideRequests.delete(requestId);
    if (message.type === 'CHAT_USAGE') {
      const usage = parseContextUsage(message.payload?.usage);
      if (usage) set((state) => ({ contextUsage: { ...state.contextUsage, [pending.conversationId]: usage } }));
      return;
    }
    if (message.type === 'CHAT_TITLED') {
      const title = typeof message.payload?.title === 'string' ? message.payload.title.trim() : '';
      // The conversation may have been renamed while the request was in flight; a manual title always wins.
      if (title) updateConversation(pending.conversationId, (conv) => (conv.titleSource === 'manual' ? conv : { ...conv, title, titleSource: 'auto' }));
      return;
    }
    set((state) => ({ compactingByConversationId: { ...state.compactingByConversationId, [pending.conversationId]: false } }));
    if (message.payload?.ok === false) {
      setError(pending.conversationId, typeof message.payload?.message === 'string' ? message.payload.message : '压缩失败');
      return;
    }
    const summary = typeof message.payload?.summary === 'string' ? message.payload.summary : '';
    if (!summary) return;
    updateConversation(pending.conversationId, (conv) => {
      // The summary replaces everything up to the current end of the visible history; the divider marks where it happened.
      // The backend keeps the last KEEP_RECENT_MESSAGES messages verbatim; the summary covers the rest.
      const upTo = compactionBoundary(conv.messages);
      const divider: ChatMessage = { role: 'assistant', content: '', compactedMarker: true, completedAt: Date.now() };
      return { ...conv, compactedSummary: summary, compactedUpTo: upTo, messages: insertDivider(conv.messages, upTo, divider), updatedAt: Date.now() };
    });
    setError(pending.conversationId, null);
  };
  const ensureSocket = (): WebSocket => {
    if (socket && socket.readyState <= WebSocket.OPEN) return socket;
    const next = new WebSocket(RUNTIME_WS_URL);
    next.onmessage = (event) => {
      let message: RuntimeMessage;
      try { message = JSON.parse(String(event.data)) as RuntimeMessage; } catch { return; }
      if (message.type === 'CHAT_USAGE' || message.type === 'CHAT_COMPACTED' || message.type === 'CHAT_TITLED') {
        handleSideChannel(message);
        return;
      }
      const requestId = typeof message.payload?.request_id === 'string' ? message.payload.request_id : '';
      const request = requests.get(requestId);
      if (!request || !get().runsByRequestId[requestId]?.pending) return;
      const conversationId = request.conversationId;
      const eventConversation = message.payload?.conversation_id;
      if (typeof eventConversation === 'string' && eventConversation !== conversationId) {
        updateRun(requestId, { error: '运行事件的会话标识不匹配，已拒绝应用。' });
        return;
      }
      const seq = message.payload?.seq;
      if (typeof seq === 'number') {
        const lastSeq = get().runsByRequestId[requestId]!.lastEventSeq;
        if (seq <= lastSeq) return;
        if (!Number.isSafeInteger(seq) || seq !== lastSeq + 1) {
          updateRun(requestId, { error: '运行事件不连续，正在重新附着…' });
          next.send(JSON.stringify({ type: 'chat_attach', request_id: requestId, last_event_seq: lastSeq }));
          return;
        }
        updateRun(requestId, { lastEventSeq: seq, error: null });
      }
      if (message.type === 'CHAT_RUN_STATUS') {
        if (get().runsByRequestId[requestId]?.status !== 'cancelling' && (message.payload?.status === 'running' || message.payload?.status === 'waiting_approval')) updateRun(requestId, { status: message.payload.status });
      } else if (message.type === 'CHAT_DELTA') {
        const text = typeof message.payload?.text === 'string' ? message.payload.text : '';
        queueDelta(requestId, text);
      } else if (message.type === 'CHAT_RESET') {
        // A reset ends the current text run; the next delta starts a new text segment.
        flushDeltas(requestId);
        request.textBreak = true;
      } else if (message.type === 'CHAT_TOOL') {
        flushDeltas(requestId);
        request.textBreak = true;
        const name = typeof message.payload?.name === 'string' ? message.payload.name : '';
        const args = typeof message.payload?.arguments === 'string' ? message.payload.arguments : '{}';
        const result = typeof message.payload?.result === 'string' ? message.payload.result : '';
        updateRun(requestId, (state) => ({ streamingSegments: [...state.streamingSegments, { kind: 'tool', step: { name, arguments: args, result } }] }));
        if (name === 'read_file') {
          const path = readPathArgument(args);
          if (path) request.pendingFiles.push(path);
        }
      } else if (message.type === 'CHAT_AGENT_RESULT' && typeof message.payload?.id === 'string') {
        const { id, result } = message.payload;
        updateRun(requestId, (state) => ({ streamingSegments: [...state.streamingSegments, { kind: 'agent-result', id, result }] }));
      } else if (message.type === 'CHAT_TRACE') {
        request.pendingTrace = parseTraceEvents(message.payload?.events);
      } else if (message.type === 'CHAT_REPLY') {
        const replied = typeof message.payload?.content === 'string' ? message.payload.content : undefined;
        const usage = parseChatUsage(message.payload?.usage);
        const model = typeof message.payload?.model === 'string' ? message.payload.model : undefined;
        const trace = request.pendingTrace;
        const savedPath = typeof message.payload?.saved_path === 'string' ? message.payload.saved_path : undefined;
        const status = parseReplyStatus(message.payload?.status);
        if (savedPath) request.pendingFiles.push(savedPath);
        const finished = finishStream(requestId, { usage, model, trace, requestId });
        if (status) finished.status = status;
        // The final reply text is authoritative; replace the last text segment when the server sends it.
        if (replied !== undefined) finished.content = replied;
        updateConversation(conversationId, (conv) => ({ ...conv, messages: conv.messages.some((item) => item.requestId === requestId) ? conv.messages : [...conv.messages, finished], updatedAt: Date.now() }));
        requests.delete(requestId);
        writeActiveRequests(requests.values());
        updateRun(requestId, { pending: false, status: 'completed', streamingSegments: [], steers: [], plan: [], error: null });
        failedSends.delete(conversationId);
        requestConversationTitle(conversationId, replied ?? finished.content);
      } else if (message.type === 'CHAT_PLAN') {
        updateRun(requestId, { plan: parsePlanSteps(message.payload?.steps) });
      } else if (message.type === 'CHAT_STEER_APPLIED' || message.type === 'CHAT_STEER_REJECTED') {
        const steerId = typeof message.payload?.steer_id === 'string' ? message.payload.steer_id : '';
        const applied = message.type === 'CHAT_STEER_APPLIED';
        const reason = typeof message.payload?.reason === 'string' ? message.payload.reason : undefined;
        updateRun(requestId, (state) => ({
          steers: state.steers.map((steer) => steer.id === steerId ? { ...steer, status: applied ? 'applied' : 'rejected', ...(reason ? { reason } : {}) } : steer),
        }));
      } else if (message.type === 'CHAT_CANCELLED') {
        const finished = finishStream(requestId, { requestId });
        const partial = finished.content.trim();
        if (partial || finished.steps) {
          updateConversation(conversationId, (conv) => ({ ...conv, messages: conv.messages.some((item) => item.requestId === requestId) ? conv.messages : [...conv.messages, finished], updatedAt: Date.now() }));
        }
        failedSends.delete(conversationId);
        requests.delete(requestId);
        writeActiveRequests(requests.values());
        updateRun(requestId, { pending: false, status: 'cancelled', streamingSegments: [], steers: [], plan: [], error: null });
      } else if (message.type === 'CHAT_UNKNOWN') {
        // The backend no longer has this run (it restarted or the record expired), so nothing can be recovered.
        discardDeltas(requestId);
        requests.delete(requestId);
        writeActiveRequests(requests.values());
        updateRun(requestId, { pending: false, status: 'failed', streamingSegments: [], steers: [], plan: [], error: '未找到该请求的记录，可能后端已重启，请重试。' });
      } else if (message.type === 'CHAT_ERROR') {
        const rawDetail = typeof message.payload?.message === 'string' ? message.payload.message : '请求失败';
        const errorCode = typeof message.payload?.code === 'string' ? message.payload.code : '';
        const detail = errorCode ? `[${errorCode}] ${rawDetail}` : rawDetail;
        if (errorCode === 'CHAT_RECOVERY') {
          discardDeltas(requestId);
          request.pendingFiles = [];
          request.pendingTrace = undefined;
          request.textBreak = false;
          updateRun(requestId, { lastEventSeq: 0, streamingSegments: [], plan: [], steers: [], error: detail });
          next.send(JSON.stringify({ type: 'chat_attach', request_id: requestId, last_event_seq: 0 }));
          return;
        }
        if (errorCode === 'CHAT_DUPLICATE') {
          updateRun(requestId, { error: detail });
          next.send(JSON.stringify({ type: 'chat_attach', request_id: requestId, last_event_seq: get().runsByRequestId[requestId]?.lastEventSeq ?? 0 }));
          return;
        }
        discardDeltas(requestId);
        requests.delete(requestId);
        writeActiveRequests(requests.values());
        updateRun(requestId, { pending: false, status: 'failed', streamingSegments: [], steers: [], plan: [], error: detail });
      }
    };
    // The backend keeps a chat run alive when the socket drops. On reconnect the pending request is re-attached
    // and its buffered events replay, so a page reload does not lose the in-flight reply.
    const handleDisconnect = () => {
      if (socket !== next) return;
      socket = null;
      sentOnSocket.clear();
      if (requests.size === 0) return;
      for (const requestId of requests.keys()) updateRun(requestId, { error: '与后端的连接已断开，正在重连…' });
      window.setTimeout(() => {
        if (requests.size > 0 && (!socket || socket.readyState > WebSocket.OPEN)) ensureSocket();
      }, RECONNECT_RETRY_MS);
    };
    next.onopen = () => {
      if (socket !== next) return;
      // A request sent on this socket already starts its run; attaching it would race ahead of the chat message.
      for (const request of requests.values()) {
        if (sentOnSocket.has(request.requestId)) continue;
        next.send(JSON.stringify({ type: 'chat_attach', request_id: request.requestId, last_event_seq: get().runsByRequestId[request.requestId]?.lastEventSeq ?? 0 }));
        if (get().runsByRequestId[request.requestId]?.status === 'cancelling') next.send(JSON.stringify({ type: 'chat_cancel', request_id: request.requestId }));
      }
    };
    next.onclose = handleDisconnect;
    next.onerror = handleDisconnect;
    socket = next;
    return next;
  };
  const initial = createConversation();
  // A reload during a reply: restore the in-flight marker so the socket re-attaches and replays the run.
  const restored = readActiveRequests();
  for (const request of restored) requests.set(request.requestId, { ...request, pendingFiles: [], deltaBuffer: '', textBreak: false });
  if (restored.length > 0) {
    window.setTimeout(() => ensureSocket(), 0);
  }
  return {
    conversations: [initial],
    activeId: initial.id,
    runsByRequestId: Object.fromEntries(restored.map((request) => [request.requestId, { ...request, pending: true, status: request.cancelRequested ? 'cancelling' : 'running', streamingSegments: [], steers: [], plan: [], error: null, lastEventSeq: 0 }])),
    activeRunByConversationId: Object.fromEntries(restored.map((request) => [request.conversationId, request.requestId])),
    compactingByConversationId: {},
    errorsByConversationId: {},
    contextUsage: {},
    browserPageToShare: null,
    shareBrowserPage: (url) => set({ browserPageToShare: url }),
    takeBrowserPageShare: () => {
      const url = get().browserPageToShare;
      if (url) set({ browserPageToShare: null });
      return url;
    },
    requestContextUsage: (conversationId) => {
      const conversation = get().conversations.find((conv) => conv.id === conversationId);
      if (!conversation) return;
      const requestId = `usage-${Date.now()}`;
      sideRequests.set(requestId, { kind: 'usage', conversationId });
      const { workspace } = get().options;
      const subagent = useSubagentPreferences.getState().values;
      const payload = JSON.stringify({ type: 'chat_usage', request_id: requestId, messages: sendableHistory(conversation), workspace, subagent, compacted_summary: conversation.compactedSummary });
      const target = ensureSocket();
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
    compactConversation: (conversationId) => {
      const state = get();
      if (state.activeRunByConversationId[conversationId] || state.compactingByConversationId[conversationId]) return;
      const conversation = state.conversations.find((conv) => conv.id === conversationId);
      if (!conversation) return;
      const requestId = `compact-${Date.now()}`;
      sideRequests.set(requestId, { kind: 'compact', conversationId });
      set((current) => ({ compactingByConversationId: { ...current.compactingByConversationId, [conversationId]: true } }));
      setError(conversationId, null);
      const { model, workspace } = state.options;
      const payload = JSON.stringify({ type: 'chat_compact', request_id: requestId, messages: sendableHistory(conversation), workspace, model, compacted_summary: conversation.compactedSummary });
      const target = ensureSocket();
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
    options: { model: readStoredDefaultModel(), permission: readStoredPermission(), workspace: '' },
    setOption: (key, value) => set((state) => ({ options: { ...state.options, [key]: value } })),
    newConversation: () => {
      const conv = createConversation();
      set((state) => ({ conversations: [conv, ...state.conversations], activeId: conv.id }));
    },
    selectConversation: (id) => { if (get().conversations.some((conv) => conv.id === id)) set({ activeId: id }); },
    renameConversation: (id, title) => {
      const trimmed = title.trim();
      if (trimmed) updateConversation(id, (conv) => ({ ...conv, title: trimmed, titleSource: 'manual' }));
    },
    deleteConversation: (id) => get().deleteConversations([id]),
    deleteConversations: (ids) => {
      // The conversation with an in-flight request cannot be removed, otherwise its reply would have nowhere to land.
      const targets = new Set(ids.filter((id) => !get().activeRunByConversationId[id] && !get().compactingByConversationId[id]));
      if (targets.size === 0) return;
      set((state) => {
        const remaining = state.conversations.filter((conv) => !targets.has(conv.id));
        if (remaining.length === 0) {
          const fresh = createConversation();
          return { conversations: [fresh], activeId: fresh.id };
        }
        const activeId = targets.has(state.activeId) ? remaining[0]!.id : state.activeId;
        return { conversations: remaining, activeId };
      });
    },
    togglePin: (id) => {
      updateConversation(id, (conv) => ({ ...conv, pinnedAt: conv.pinnedAt === undefined ? Date.now() : undefined }));
    },
    rewindConversation: (messageIndex) => {
      if (get().activeRunByConversationId[get().activeId] || get().compactingByConversationId[get().activeId]) return;
      const state = get();
      const conversation = state.conversations.find((conv) => conv.id === state.activeId);
      if (!conversation || messageIndex < 0 || messageIndex >= conversation.messages.length) return;
      updateConversation(conversation.id, (conv) => {
        // Rewinding into the summarized range invalidates the summary, because it describes messages that no longer exist.
        const keepSummary = conv.compactedUpTo !== undefined && messageIndex >= conv.compactedUpTo;
        return {
          ...conv,
          messages: conv.messages.slice(0, messageIndex),
          updatedAt: Date.now(),
          ...(keepSummary ? {} : { compactedSummary: undefined, compactedUpTo: undefined }),
        };
      });
      setError(conversation.id, null);
    },
    editAndResend: (messageIndex, text) => {
      if (currentRunning()) {
        setError(get().activeId, '仍有任务正在运行，暂不能编辑并重新发送。');
        return;
      }
      const trimmed = text.trim();
      const conversation = get().conversations.find((conv) => conv.id === get().activeId);
      const original = conversation?.messages[messageIndex];
      if (!conversation || !original || original.role !== 'user' || !trimmed) return;
      // Images and files on the original message are kept; only the text changes.
      const images = original.images;
      // Resend in a fork so the original conversation and its later replies stay intact.
      get().forkConversation(messageIndex);
      get().send(trimmed, images ?? []);
    },
    forkConversation: (messageIndex) => {
      if (get().activeRunByConversationId[get().activeId]) return;
      const state = get();
      const source = state.conversations.find((conv) => conv.id === state.activeId);
      if (!source || messageIndex < 0 || messageIndex >= source.messages.length) return;
      // The fork is a separate timeline: the original keeps every message, and the new conversation starts from the messages before the chosen one.
      const keepSummary = source.compactedUpTo !== undefined && messageIndex >= source.compactedUpTo;
      const fork: Conversation = {
        ...createConversation(),
        title: `${source.title}（分支）`.slice(0, 40),
        messages: source.messages.slice(0, messageIndex),
        ...(keepSummary ? { compactedSummary: source.compactedSummary, compactedUpTo: source.compactedUpTo } : {}),
      };
      set((current) => ({ conversations: [fork, ...current.conversations], activeId: fork.id }));
    },
    send: (text, images = [], sharedUrls = [], taskCard) => {
      const trimmed = text.trim();
      const state = get();
      if (!trimmed && images.length === 0 && sharedUrls.length === 0) return;
      if (currentRunning() || state.compactingByConversationId[state.activeId]) {
        setError(state.activeId, '当前会话正在运行或压缩，不能重复启动。');
        return;
      }
      const conversation = state.conversations.find((conv) => conv.id === state.activeId);
      if (!conversation) return;
      failedSends.set(conversation.id, { text: trimmed, images: [...images], sharedUrls: [...sharedUrls], taskCard });
      const message: ChatMessage = { role: 'user', content: trimmed, ...(images.length > 0 ? { images } : {}) };
      const requestId = `chat-${crypto.randomUUID()}`;
      const request = { conversationId: conversation.id, requestId, pendingFiles: [], deltaBuffer: '', textBreak: false };
      requests.set(requestId, request);
      sentOnSocket.add(requestId);
      writeActiveRequests(requests.values());
      updateConversation(conversation.id, (conv) => ({
        ...conv,
        messages: [...conv.messages, message],
        title: conv.messages.length === 0 ? (conv.title && conv.title !== '新对话' ? conv.title : (Array.from(trimmed).slice(0, 16).join('') || '新对话')) : conv.title,
        titleSource: conv.titleSource ?? 'auto',
        updatedAt: Date.now(),
      }));
      set((current) => ({ runsByRequestId: { ...current.runsByRequestId, [requestId]: { requestId, conversationId: conversation.id, pending: true, status: 'running', streamingSegments: [], steers: [], plan: [], error: null, lastEventSeq: 0 } }, activeRunByConversationId: { ...current.activeRunByConversationId, [conversation.id]: requestId } }));
      setError(conversation.id, null);
      const target = ensureSocket();
      const { model, permission, workspace } = state.options;
      const subagent = useSubagentPreferences.getState().values;
      const contractFields = taskCard ?? undefined;
      const nonGitPolicy = useWorkspacePreferences.getState().nonGitPolicy;
      const categoryRules = useWorkspacePreferences.getState().categoryRules;
      const payload = JSON.stringify({ type: 'chat', request_id: requestId, messages: sendableHistory(conversation, [message]), compacted_summary: conversation.compactedSummary, model, permission, workspace, subagent, conversation_id: conversation.id, non_git_policy: nonGitPolicy, category_rules: categoryRules, ...(contractFields ? { ...contractFields } : {}), ...(sharedUrls.length > 0 ? { shared_urls: sharedUrls } : {}) });
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
    retry: () => {
      const failed = failedSends.get(get().activeId);
      if (!failed || currentRunning()) return;
      const conversation = get().conversations.find((conv) => conv.id === get().activeId);
      if (conversation?.messages.at(-1)?.role === 'user') updateConversation(conversation.id, (conv) => ({ ...conv, messages: conv.messages.slice(0, -1) }));
      get().send(failed.text, failed.images, failed.sharedUrls, failed.taskCard);
    },
    cancel: (requestId) => {
      const request = requests.get(requestId);
      if (!request || !get().runsByRequestId[requestId]?.pending || get().runsByRequestId[requestId]?.status === 'cancelling') return;
      request.cancelRequested = true;
      writeActiveRequests(requests.values());
      updateRun(requestId, { status: 'cancelling' });
      const target = ensureSocket();
      const payload = JSON.stringify({ type: 'chat_cancel', request_id: request.requestId });
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
    steer: (requestId, text) => {
      const trimmed = text.trim();
      const request = requests.get(requestId);
      if (!trimmed || !request || !get().runsByRequestId[requestId]?.pending || get().runsByRequestId[requestId]?.status === 'cancelling') return;
      const steerId = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      updateRun(requestId, (state) => ({ steers: [...state.steers, { id: steerId, text: trimmed, status: 'queued' }] }));
      const target = ensureSocket();
      const payload = JSON.stringify({ type: 'chat_steer', request_id: request.requestId, steer_id: steerId, text: trimmed });
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
    steerPlan: (requestId, steps) => {
      const request = requests.get(requestId);
      if (!request || !get().runsByRequestId[requestId]?.pending || get().runsByRequestId[requestId]?.status === 'cancelling' || steps.length === 0) return;
      const steerId = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const text = '用户修改了计划';
      updateRun(requestId, (state) => ({ steers: [...state.steers, { id: steerId, text, status: 'queued' }] }));
      const target = ensureSocket();
      const payload = JSON.stringify({ type: 'chat_steer', request_id: request.requestId, steer_id: steerId, text, plan: steps });
      if (target.readyState === WebSocket.OPEN) target.send(payload);
      else target.addEventListener('open', () => target.send(payload), { once: true });
    },
  };
}, {
  name: 'hiero-chat',
  version: 2,
  migrate: (persisted, version) => {
    const state = persisted as Partial<ChatState>;
    const options = state?.options;
    return version < 2 && options && (options.permission === '自动' || options.permission === 'auto')
      ? { ...state, options: { ...options, permission: '标准' } }
      : state;
  },
  partialize: (state) => ({ conversations: state.conversations, activeId: state.activeId, options: state.options }),
  storage: {
    getItem: (name) => {
      const raw = localStorage.getItem(name);
      return raw === null ? null : JSON.parse(raw);
    },
    setItem: (name, value) => {
      const serialized = JSON.stringify(value);
      if (lastPersisted.get(name) === serialized) return;
      lastPersisted.set(name, serialized);
      localStorage.setItem(name, serialized);
    },
    removeItem: (name) => {
      lastPersisted.delete(name);
      localStorage.removeItem(name);
    },
  },
}));
setDefaultWorkspaceProvider(() => useChatStore.getState().options.workspace);

/** Fills in traces that exist only on the backend (for example after browser storage was cleared). */
function restoreServerTraces(): void {
  const socket = new WebSocket(RUNTIME_WS_URL);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'chat_trace_history' }));
  socket.onmessage = (event) => {
    let message: RuntimeMessage;
    try { message = JSON.parse(String(event.data)) as RuntimeMessage; } catch { return; }
    if (message.type !== 'CHAT_TRACE_HISTORY') return;
    socket.close();
    const stored = new Map<string, TraceEvent[]>();
    const traces = Array.isArray(message.payload?.traces) ? message.payload.traces as Array<{ request_id?: unknown; events?: unknown }> : [];
    for (const item of traces) {
      if (typeof item.request_id !== 'string') continue;
      const events = parseTraceEvents(item.events);
      if (events) stored.set(item.request_id, events);
    }
    if (stored.size === 0) return;
    useChatStore.setState((state) => ({
      conversations: state.conversations.map((conv) => ({
        ...conv,
        messages: conv.messages.map((msg) => {
          if (msg.role !== 'assistant' || msg.trace || !msg.requestId) return msg;
          const trace = stored.get(msg.requestId);
          return trace ? { ...msg, trace } : msg;
        }),
      })),
    }));
  };
}
restoreServerTraces();

function PencilIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>;
}

function CopyIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>;
}

function CheckIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>;
}

function GitForkIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="3" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="6" cy="21" r="2" /><path d="M6 5v14" /><path d="M18 8a6 6 0 0 1-6 6H6" /></svg>;
}

function TrashIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M6 6l1 14h10l1-14" /></svg>;
}

function SelectIcon(): ReactElement {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11" /><path d="M3 6l1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2" /></svg>;
}

function PinIcon(): ReactElement {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 17v5" /><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z" /></svg>;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

type ToolStepView = { title: string; detail: string; path: string; body: string; failed: boolean; group?: 'read' | 'find' | 'search' | 'edit' | undefined };

function describeStep(step: ToolStep): ToolStepView {
  const args = parseJsonObject(step.arguments) ?? {};
  const result = parseJsonObject(step.result);
  const path = typeof result?.path === 'string' ? result.path : typeof args.path === 'string' ? args.path : '';
  const displayPath = typeof args.path === 'string' ? args.path : path;
  const errorText = result && typeof result.error === 'string' ? result.error : '';
  const failures = result?.failures;
  const partial = step.name === 'search_files' && !!failures && typeof failures === 'object' &&
    'count' in failures && typeof failures.count === 'number' && failures.count > 0;
  const base = { detail: displayPath, path, body: errorText || step.result, failed: Boolean(errorText) || partial };
  if (errorText) return { ...base, title: step.name, detail: [displayPath, `失败：${errorText}`].filter(Boolean).join(' · ') };
  if (step.name === 'read_file') {
    return { ...base, title: '读取', body: typeof result?.content === 'string' && result.content ? result.content : base.body,
      group: path && typeof result?.content === 'string' ? 'read' : undefined };
  }
  if (step.name === 'find_files' || step.name === 'search_files') {
    const find = step.name === 'find_files';
    const term = find ? args.name : args.query;
    const matches = find ? result?.files : result?.matches;
    return { ...base, title: find ? '查找' : '搜索', detail: [typeof term === 'string' ? term : displayPath,
      Array.isArray(matches) ? `${matches.length} 项结果` : '', partial ? '部分路径读取失败' : '', result?.truncated === true ? '结果已截断' : ''].filter(Boolean).join(' · '),
      group: Array.isArray(matches) && !partial ? (find ? 'find' : 'search') : undefined };
  }
  if (step.name === 'edit_file' || step.name === 'write_file') {
    const edit = step.name === 'edit_file';
    const succeeded = edit ? typeof result?.replacements === 'number' && result.replacements > 0 : typeof result?.bytes === 'number';
    return { ...base, title: edit ? (succeeded ? '已编辑' : '编辑') : (succeeded ? '已写入' : '写入'), group: path && succeeded ? 'edit' : undefined };
  }
  return { ...base, title: step.name };
}

function formatToolRecord(step: ToolStep): string {
  const { title, failed } = describeStep(step);
  const name = title === step.name ? step.name : `${title}（${step.name}）`;
  return `工具：${name}${failed ? ' · 失败' : ''}\n参数：\n${step.arguments}\n结果：\n${step.result}`;
}

function parseChatUsage(raw: unknown): ChatUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return { input_tokens: num(item.input_tokens), output_tokens: num(item.output_tokens), calls: num(item.calls), duration_ms: num(item.duration_ms) };
}

function summarizeSessionUsage(messages: ChatMessage[]): { calls: number; input_tokens: number; output_tokens: number; costUsd: number | undefined } {
  const total = { calls: 0, input_tokens: 0, output_tokens: 0, costUsd: 0 as number | undefined };
  for (const message of messages) {
    if (!message.usage || message.usage.calls === 0) continue;
    total.calls += message.usage.calls;
    total.input_tokens += message.usage.input_tokens;
    total.output_tokens += message.usage.output_tokens;
    const cost = estimateCostUsd(message.usage, message.model);
    // Any message without a known price makes the session total unknown rather than underestimated.
    if (cost === undefined) total.costUsd = undefined;
    else if (total.costUsd !== undefined) total.costUsd += cost;
  }
  return total;
}

function MarkdownBody({ content }: { content: string }): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMarkdown(content), [content]);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    root.querySelectorAll('img').forEach((img) => {
      if (!img.complete) return;
      if (img.naturalWidth > 0) img.dataset.loaded = '';
      else img.dataset.failed = '';
    });
    let cancelled = false;
    const instancesPromise = renderMarkmaps(root);
    void renderMermaidBlocks(root);
    return () => {
      cancelled = true;
      void instancesPromise.then((instances) => {
        if (cancelled) instances.forEach((instance) => instance.destroy?.());
      });
    };
  }, [html]);
  return <div ref={ref} className="chat-markdown" onClick={(event) => { handleCodeCopy(event.target); }}   onLoadCapture={(event) => { markImageLoaded(event.target); }} onErrorCapture={(event) => { markImageFailed(event.target); }} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Marks an image as loaded so its skeleton fades out. Stable images from history get the same mark. */
function markImageLoaded(target: EventTarget | null): void {
  if (target instanceof HTMLImageElement) target.dataset.loaded = '';
}

/** Ends the skeleton for a broken image so it doesn't shimmer forever. */
function markImageFailed(target: EventTarget | null): void {
  if (target instanceof HTMLImageElement) target.dataset.failed = '';
}

/** Renders narration text and tool rows in the order they happened, like Copilot's chat. */
function SegmentList({ segments, streaming }: { segments: ChatSegment[]; streaming?: boolean }): ReactElement {
  const rows: ReactElement[] = [];
  const terminals = collectTerminalRecords(segments);
  let batch: ToolStepView[] = [];
  let batchStart = 0;
  const flush = () => {
    const first = batch[0];
    if (!first) return;
    const children = batch.map((view, index) => <ToolRow key={index} view={view} />);
    if (first.group) {
      const paths = (group: 'read' | 'edit') => new Set(batch.filter((view) => view.group === group).map((view) => view.path)).size;
      const reads = paths('read');
      const edits = paths('edit');
      const finds = batch.filter((view) => view.group === 'find').length;
      const searches = batch.filter((view) => view.group === 'search').length;
      const title = [reads && `已读取 ${reads} 个路径`, finds && `已查找 ${finds} 次`, searches && `已搜索 ${searches} 次`, edits && `已更改 ${edits} 个文件`].filter(Boolean).join('，');
      rows.push(<details key={batchStart} className="chat-step chat-step-group">
        <summary><span className="chat-step-icon" aria-hidden="true">{edits ? <PencilIcon /> : <SelectIcon />}</span>{title}</summary>
        <div className="chat-step-children">{children}</div>
      </details>);
    } else {
      rows.push(<ToolRow key={batchStart} view={first} />);
    }
    batch = [];
  };
  segments.forEach((segment, index) => {
    if (segment.kind === 'agent-result') return;
    if (segment.kind === 'text') {
      if (!segment.text) return;
      flush();
      rows.push(<FadingStreamingText key={index} text={segment.text} streaming={!!streaming} />);
      return;
    }
    if (terminals.has(index)) {
      flush();
      const terminal = terminals.get(index);
      if (terminal) rows.push(<TerminalRow key={index} record={terminal} />);
      return;
    }
    const view = describeStep(segment.step);
    if (!view.group || !batch[0]?.group || (batch[0].group === 'edit') !== (view.group === 'edit')) flush();
    if (!batch.length) batchStart = index;
    batch.push(view);
    if (!view.group) flush();
  });
  flush();
  return <div className="chat-segments">{rows}</div>;
}

type TerminalRecord = {
  language: string;
  commands: string[];
  status: string;
  exitCode?: number;
  lines?: { stream: 'stdout' | 'stderr'; text: string }[];
  truncated?: boolean;
  spawnFailed?: boolean;
  stopRequested?: boolean;
  errors: string[];
};

function collectTerminalRecords(segments: ChatSegment[]): Map<number, TerminalRecord | null> {
  const cards = new Map<number, TerminalRecord | null>();
  const byId = new Map<string, TerminalRecord>();
  segments.forEach((segment, index) => {
    if (segment.kind !== 'tool') return;
    const { name, arguments: raw, result: output } = segment.step;
    if (!['start_process', 'open_shell', 'read_process', 'write_process', 'stop_process'].includes(name)) return;
    const args = parseJsonObject(raw);
    const result = parseJsonObject(output);
    if (name === 'start_process' || name === 'open_shell') {
      const id = typeof result?.id === 'string' ? result.id : '';
      const record: TerminalRecord = { language: args?.shell === 'bash' ? 'bash' : 'powershell',
        commands: typeof args?.command === 'string' ? [args.command] : [], status: typeof result?.status === 'string' ? result.status : '',
        errors: typeof result?.error === 'string' ? [result.error] : [] };
      if (!record.status && !record.errors.length) return;
      cards.set(index, record);
      if (id) byId.set(id, record);
      return;
    }
    const record = typeof args?.id === 'string' ? byId.get(args.id) : undefined;
    if (!record || !result) return;
    if (typeof result.error === 'string') record.errors.push(`${name}: ${result.error}`);
    else if (name === 'read_process' && typeof result.status === 'string') {
      record.status = result.status;
      if (typeof result.exitCode === 'number') record.exitCode = result.exitCode;
      else delete record.exitCode;
      record.spawnFailed = result.spawnFailed === true;
      record.truncated = result.truncated === true;
      if (Array.isArray(result.lines)) record.lines = result.lines.filter((line: unknown): line is NonNullable<TerminalRecord['lines']>[number] =>
        !!line && typeof line === 'object' && 'stream' in line && (line.stream === 'stdout' || line.stream === 'stderr') && 'text' in line && typeof line.text === 'string');
    } else if (name === 'write_process' && result.input_sent === true && typeof args?.input === 'string') record.commands.push(args.input);
    else if (name === 'stop_process' && result.stop_requested === true) record.stopRequested = true;
    else return;
    cards.set(index, null);
  });
  return cards;
}

function TerminalRow({ record }: { record: TerminalRecord }): ReactElement {
  const command = record.commands.join('\n');
  const highlighted = useMemo(() => highlightCode(command, record.language), [command, record.language]);
  const failed = record.spawnFailed || (record.exitCode !== undefined && record.exitCode !== 0) || record.errors.length > 0;
  const status = record.spawnFailed ? '启动失败'
    : record.exitCode !== undefined ? `退出码 ${record.exitCode}`
    : record.status === 'stopped' ? '已停止'
    : record.stopRequested ? '已请求停止'
    : record.status === 'running' ? '最后状态：运行中'
    : record.status === 'exited' ? '已退出（无退出码）'
    : record.errors.length ? '执行失败' : '状态未确认';
  const summary = record.commands[0] ?? (record.language === 'powershell' ? 'PowerShell' : 'Bash');
  const lines = record.lines;
  return <details className="chat-step chat-terminal">
    <summary>
      <svg className="chat-step-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="m4 5 2.5 2.5L4 10m4 0h3.5" /></svg>
      <span className="chat-step-name">终端</span>
      <code className="chat-step-arg" title={summary}>{summary}</code>
      <span className={`chat-terminal-status${failed ? ' is-error' : ''}`}>{status}</span>
    </summary>
    <div className="chat-terminal-body">
      {command && <pre className="chat-terminal-command" aria-label="命令" tabIndex={0}><code dangerouslySetInnerHTML={{ __html: highlighted }} /></pre>}
      <div className="chat-terminal-output">
        {lines?.length ? <pre aria-label="输出" tabIndex={0}>{lines.map(({ stream, text }, i) => <span key={i} className={stream === 'stderr' ? 'is-error' : undefined}>{text}{i < lines.length - 1 ? '\n' : ''}</span>)}</pre>
          : <span>{lines ? '本次读取没有输出' : '尚未读取输出'}</span>}
        {record.truncated && <div>输出已截断</div>}
        {record.errors.map((error, i) => <div key={i} className="is-error">{error}</div>)}
      </div>
    </div>
  </details>;
}

function ToolRow({ view }: { view: ToolStepView }): ReactElement {
  return <details className={`chat-step${view.failed ? ' chat-step-failed' : ''}`}>
    <summary>
      <span className="chat-step-icon" aria-hidden="true">{view.failed ? '✕' : view.group === 'edit' ? <PencilIcon /> : <CheckIcon />}</span>
      <span className="chat-step-name">{view.title}</span>
      {view.detail && <span className="chat-step-arg" title={view.detail}>{view.detail}</span>}
    </summary>
    <div className="chat-step-body">
      <pre>{view.body}</pre>
    </div>
  </details>;
}

/**
 * Renders a streaming text segment block by block. Finished blocks are rendered as markdown and
 * memoized, so each new token only re-parses the unfinished tail.
 */
function StreamingText({ text, fading = false }: { text: string; fading?: boolean }): ReactElement {
  const { done, tail } = useMemo(() => splitStreamingBlocks(text), [text]);
  const tailHtml = useMemo(() => (tail.trim() ? renderPartialMarkdown(tail) : ''), [tail]);
  return <div className="chat-segment-text chat-streaming-text">
    {done.map((block, index) => <div key={index} className="chat-block-enter"><MarkdownBody content={block} /></div>)}
    {tailHtml && <div className={`chat-markdown chat-streaming-tail${fading ? ' chat-cursor-out' : ''}`} dangerouslySetInnerHTML={{ __html: tailHtml }} />}
  </div>;
}

/** Keeps the streaming cursor visible briefly after a stream ends so it can fade out instead of vanishing. */
const CURSOR_FADE_MS = 400;

function FadingStreamingText({ text, streaming }: { text: string; streaming: boolean }): ReactElement {
  const wasStreaming = useRef(streaming);
  const [fading, setFading] = useState(false);
  useEffect(() => {
    if (streaming) { wasStreaming.current = true; setFading(false); return undefined; }
    if (!wasStreaming.current) return undefined;
    setFading(true);
    const timer = window.setTimeout(() => setFading(false), CURSOR_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [streaming]);
  if (streaming) return <StreamingText text={text} />;
  if (fading) return <StreamingText text={text} fading />;
  return <div className="chat-segment-text"><MarkdownBody content={text} /></div>;
}

/** Shows execution and verification as two separate labels, then the fixed four-line summary. */
function ReplyStatusCard({ status }: { status: ReplyStatus }): ReactElement {
  return <div className="reply-status" aria-label="任务状态">
    <div className="reply-status-badges">
      <span className={`reply-status-badge reply-exec-${status.execution}`}>执行：{EXECUTION_LABELS[status.execution] ?? status.execution}</span>
      <span className={`reply-status-badge reply-verify-${status.verification}`}>验证：{VERIFICATION_LABELS[status.verification] ?? status.verification}</span>
    </div>
    <ul className="reply-status-summary">
      {status.summary.map((line) => <li key={line}>{line}</li>)}
    </ul>
  </div>;
}

function ChatMessageView({ role, content, images, files, steps, segments, usage, model, status, trace, completedAt, onRewind, onFork, onEditResend, rewindDisabled, anchorIndex }: { role: ChatMessage['role']; content: string; images?: string[]; files?: string[]; steps?: ToolStep[]; segments?: ChatSegment[]; usage?: ChatUsage; model?: string; status?: ReplyStatus; trace?: TraceEvent[]; completedAt?: number; onRewind?: () => void; onFork?: () => void; onEditResend?: (text: string) => void; rewindDisabled?: boolean; anchorIndex?: number }): ReactElement {
  const [copyFeedback, setCopyFeedback] = useState<{ mode: 'text' | 'process'; ok: boolean }>();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);
  const [timeVisible, setTimeVisible] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(idleTimer.current);
    window.clearTimeout(copyTimer.current);
  }, []);
  const hasSegments = segments !== undefined && segments.length > 0;
  const hasToolRecords = hasSegments ? segments.some((segment) => segment.kind === 'tool') : !!steps?.length;
  const copy = async (mode: 'text' | 'process') => {
    const blocks = mode === 'process'
      ? hasSegments
        ? segments.map((segment) => segment.kind === 'text' ? segment.text : segment.kind === 'tool' ? formatToolRecord(segment.step) : '')
        : [...(steps ?? []).map(formatToolRecord), content]
      : [content];
    try {
      await navigator.clipboard.writeText(blocks.filter(Boolean).join('\n\n'));
      window.clearTimeout(copyTimer.current);
      setCopyFeedback({ mode, ok: true });
      copyTimer.current = window.setTimeout(() => setCopyFeedback(undefined), 1200);
    } catch (error) {
      window.clearTimeout(copyTimer.current);
      console.error('无法复制聊天消息', error);
      setCopyFeedback({ mode, ok: false });
    }
  };
  const copiedText = copyFeedback?.mode === 'text' && copyFeedback.ok;
  const copiedProcess = copyFeedback?.mode === 'process' && copyFeedback.ok;
  const showTimeUntilIdle = () => {
    setTimeVisible(true);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setTimeVisible(false), TIMESTAMP_IDLE_HIDE_MS);
  };
  const hideTime = () => {
    window.clearTimeout(idleTimer.current);
    setTimeVisible(false);
  };
  const bubble = <div className={`chat-message chat-${role}`} data-message-index={anchorIndex}>
    <div className="chat-message-head">
      <span className="chat-role">{role === 'user' ? '你' : 'Hiero'}</span>
    </div>
    {images && images.length > 0 && <div className="chat-images">
      {images.map((src, index) => <img key={index} src={src} alt={`上传的图片 ${index + 1}`} />)}
    </div>}
    {editing && onEditResend
      ? <div className="chat-edit">
        <textarea
          className="chat-edit-input"
          value={draft}
          autoFocus
          rows={Math.min(8, Math.max(2, draft.split('\n').length))}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { setEditing(false); setDraft(content); }
            else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (draft.trim()) { setEditing(false); onEditResend(draft); }
            }
          }}
        />
        <div className="chat-edit-actions">
          <button type="button" onClick={() => { setEditing(false); setDraft(content); }}>取消</button>
          <button type="button" className="chat-edit-submit" disabled={!draft.trim()} onClick={() => { setEditing(false); onEditResend(draft); }}>重新发送</button>
        </div>
      </div>
      : hasSegments
      ? <SegmentList segments={segments} />
      : <>
        {steps && steps.length > 0 && <SegmentList segments={steps.map((step) => ({ kind: 'tool', step }))} />}
        {content && (onEditResend && !rewindDisabled
          ? <div className="chat-editable" role="button" tabIndex={0} title="单击可编辑" onClick={() => { setDraft(content); setEditing(true); }} onKeyDown={(event) => { if (event.key === 'Enter') { setDraft(content); setEditing(true); } }}>
            <MarkdownBody content={content} />
          </div>
          : <MarkdownBody content={content} />)}
      </>}
    {files && files.length > 0 && <div className="chat-files">
      {files.map((file) => <button type="button" key={file} className="chat-file" onClick={() => requestOpenFile(file)} title={`在文件管理器中打开 ${file}`}>📄 {file}</button>)}
    </div>}
    {status && <ReplyStatusCard status={status} />}
    {usage && usage.calls > 0 && <div className="chat-usage" title="模型调用轨迹">
      {model && <>模型 {model} · </>}模型调用 {usage.calls} 次 · 输入 {usage.input_tokens} / 输出 {usage.output_tokens} tokens · 耗时 {(usage.duration_ms / 1000).toFixed(1)}s · 成本 {formatCost(estimateCostUsd(usage, model))}
    </div>}
    {trace && trace.length > 0 && <TraceTimeline events={trace} />}
  </div>;
  const checkpoint = onRewind && <div className="chat-checkpoint-row">
    <button type="button" className="chat-checkpoint" onClick={onRewind} disabled={rewindDisabled} title="还原到此消息之前，删除此消息及之后的内容">
      <span>还原检查点</span>
    </button>
    {onFork && <button type="button" className="chat-checkpoint" onClick={onFork} disabled={rewindDisabled} title="从此消息之前派生一个新分支对话，原对话保留">
      <span>派生对话</span><GitForkIcon />
    </button>}
  </div>;
  const timestamp = role === 'assistant' ? completedAt : undefined;
  return <>
    {checkpoint}
    <div className={`chat-message-wrap chat-${role}`} onPointerEnter={timestamp !== undefined ? showTimeUntilIdle : undefined} onPointerMove={timestamp !== undefined ? showTimeUntilIdle : undefined} onPointerLeave={timestamp !== undefined ? hideTime : undefined}>
      {bubble}
      <div className="chat-message-actions">
        <button type="button" className="chat-copy" onClick={() => void copy('text')} aria-label={copiedText ? '已复制' : '复制消息'} title={copiedText ? '已复制' : '复制消息'}>{copiedText ? <CheckIcon /> : <CopyIcon />}</button>
        {role === 'assistant' && hasToolRecords && <button type="button" className="chat-copy" onClick={() => void copy('process')} title="按顺序复制回复和工具调用记录">{copiedProcess ? '过程已复制' : '复制过程'}</button>}
        {copyFeedback?.ok === false && <span className="chat-copy-error" role="alert">复制失败</span>}
        {timestamp !== undefined && <div className={`chat-timestamp${timeVisible ? ' is-visible' : ''}`}>{formatMessageTime(timestamp)}</div>}
      </div>
    </div>
  </>;
}

function formatMessageTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const TRACE_KINDS: TraceEvent['kind'][] = ['model_call', 'tool_call', 'subagent_call', 'reply', 'error'];
const TRACE_KIND_LABELS: Record<TraceEvent['kind'], string> = { model_call: '模型', tool_call: '工具', subagent_call: '子代理', reply: '回复', error: '错误' };

function parseTraceEvents(raw: unknown): TraceEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const events: TraceEvent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (!TRACE_KINDS.includes(record.kind as TraceEvent['kind'])) continue;
    if (typeof record.label !== 'string' || typeof record.startedAt !== 'number') continue;
    events.push({
      seq: typeof record.seq === 'number' ? record.seq : events.length + 1,
      kind: record.kind as TraceEvent['kind'],
      label: record.label,
      startedAt: record.startedAt,
      ...(typeof record.durationMs === 'number' ? { durationMs: record.durationMs } : {}),
      ...(typeof record.ok === 'boolean' ? { ok: record.ok } : {}),
      ...(typeof record.detail === 'string' ? { detail: record.detail } : {}),
    });
  }
  return events.length > 0 ? events : undefined;
}

function TraceTimeline({ events }: { events: TraceEvent[] }): ReactElement {
  const origin = events[0].startedAt;
  return <details className="chat-trace">
    <summary>执行时间线（{events.length} 步）</summary>
    <ol className="chat-trace-list">
      {events.map((event) => <li key={event.seq} className={`chat-trace-item chat-trace-${event.kind}${event.ok === false ? ' chat-trace-failed' : ''}`}>
        <span className="chat-trace-seq">{event.seq}</span>
        <span className="chat-trace-kind">{TRACE_KIND_LABELS[event.kind]}</span>
        <span className="chat-trace-label">{event.label}</span>
        <span className="chat-trace-time">+{((event.startedAt - origin) / 1000).toFixed(2)}s{event.durationMs !== undefined ? ` · ${(event.durationMs / 1000).toFixed(2)}s` : ''}</span>
        {event.ok === false && <span className="chat-trace-status">失败</span>}
        {event.detail && <div className="chat-trace-detail">{event.detail}</div>}
      </li>)}
    </ol>
  </details>;
}

/** Owns the streaming subscription so token updates re-render only this bubble, not the whole chat panel. */
const StreamingBubble = memo(function StreamingBubble(): ReactElement {
  const segments = useChatStore((state) => viewedRun(state)?.streamingSegments ?? EMPTY_SEGMENTS);
  const autoScroll = usePreferences((state) => state.values.autoScroll);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoScroll) return;
    const log = anchor.current?.closest<HTMLElement>('.chat-log');
    if (!log) return;
    if (log.dataset.userScrolledUp === 'true') return;
    log.scrollTop = log.scrollHeight;
  }, [autoScroll, segments]);
  const hasOutput = segments.some((segment) => segment.kind === 'tool' || (segment.kind === 'text' && segment.text.length > 0));
  return <div ref={anchor}>
    {hasOutput
      ? <div className="chat-message chat-assistant chat-streaming">
        <div className="chat-message-head"><span className="chat-role">Hiero</span></div>
        <SegmentList segments={segments} streaming />
      </div>
      : <div className="chat-loader" role="status" aria-label="思考中"><span /><span /><span /></div>}
  </div>;
});

function useConversationInput<T>(conversationId: string, initial: T): [T, (change: SetStateAction<T>) => void] {
  const [values, setValues] = useState<Record<string, T>>({});
  return [values[conversationId] ?? initial, (change) => setValues((current) => ({
    ...current,
    [conversationId]: typeof change === 'function' ? (change as (value: T) => T)(current[conversationId] ?? initial) : change,
  }))];
}

interface CollaborationEntry {
  id: string;
  title: string;
  mode: string;
  brief: string;
  status: string;
  dependencies: string[];
  report: Record<string, unknown> | null;
  takeover?: string;
}

function collectCollaborationEntries(segments: ChatSegment[]): CollaborationEntry[] {
  const entries = new Map<string, CollaborationEntry>();
  const applyReport = (entry: CollaborationEntry, report: Record<string, unknown>) => {
    entry.status = typeof report.status === 'string' ? report.status : report.error ? 'failed' : 'unknown';
    entry.report = report;
  };
  for (const segment of segments) {
    if (segment.kind === 'agent-result') {
      const entry = entries.get(segment.id);
      const report = segment.result;
      if (entry && report && typeof report === 'object' && !Array.isArray(report)) applyReport(entry, report as Record<string, unknown>);
      continue;
    }
    if (segment.kind !== 'tool') continue;
    const { step } = segment;
    if (!['task', 'delegate_read', 'delegate_write', 'delegate_task', 'read_agent', 'list_agents', 'take_over_agent'].includes(step.name)) continue;
    const output = parseJsonObject(step.result);
    if (!output) continue;
    if (step.name === 'take_over_agent') {
      const entry = typeof output.id === 'string' ? entries.get(output.id) : undefined;
      if (entry && output.status === 'takeover_recorded' && typeof output.reason === 'string') entry.takeover = output.reason;
      continue;
    }
    if (step.name === 'list_agents') {
      if (!Array.isArray(output.agents)) continue;
      for (const agent of output.agents) {
        const entry = typeof agent?.id === 'string' ? entries.get(agent.id) : undefined;
        if (entry && !entry.report && typeof agent.status === 'string') entry.status = agent.status;
      }
      continue;
    }
    if (step.name === 'read_agent') {
      const entry = typeof output.id === 'string' ? entries.get(output.id) : undefined;
      if (entry && output.result && typeof output.result === 'object' && !Array.isArray(output.result)) applyReport(entry, output.result as Record<string, unknown>);
      else if (entry && !entry.report && typeof output.status === 'string') entry.status = output.status;
      continue;
    }
    const id = step.name === 'task' ? output.id : output.subtask_id;
    if (typeof id !== 'string' || !id) continue;
    const args = parseJsonObject(step.arguments);
    const task = typeof args?.task === 'string' ? args.task : '';
    const title = typeof args?.goal === 'string' && args.goal.trim() ? args.goal : task.split('\n', 1)[0] || '子任务';
    const mode = step.name === 'task' ? (args?.mode ?? 'read') : step.name === 'delegate_read' ? 'read' : step.name === 'delegate_write' ? 'write' : 'general';
    const dependencies = step.name === 'task' && Array.isArray(args?.depends_on)
      ? [...new Set(args.depends_on.filter((value): value is string => typeof value === 'string' && value !== id))] : [];
    const entry: CollaborationEntry = { id, title, mode: mode === 'read' ? '只读委派' : mode === 'write' ? '写入委派' : '通用委派', brief: JSON.stringify(args ?? step.arguments, null, 2), status: typeof output.status === 'string' ? output.status : 'started', dependencies, report: null };
    if (step.name !== 'task') applyReport(entry, output);
    entries.set(id, entry);
  }
  return [...entries.values()].reverse();
}

const COLLABORATION_STATUS: Record<string, string> = {
  started: '已提交', running: '记录为运行中', completed: '已完成', failed: '失败', cancelled: '已取消',
  queued: '排队中', waiting_dependencies: '等待前置任务', blocked: '前置任务未完成', turn_limit: '轮数已耗尽',
  budget_exceeded: '预算已耗尽', budget_exhausted: '预算已耗尽', needs_review: '待复核', interrupted: '已中断', unknown: '状态未知',
};

function CollaborationHall({ entries }: { entries: CollaborationEntry[] }): ReactElement {
  const [selectedId, setSelectedId] = useState<string>();
  const [view, setView] = useState<'conversation' | 'organization'>('conversation');
  const hallRef = useRef<HTMLElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState('');
  useEffect(() => {
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === hallRef.current);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  async function toggleFullscreen(): Promise<void> {
    const hall = hallRef.current;
    if (!hall) return;
    setFullscreenError('');
    if (!document.fullscreenEnabled) {
      setFullscreenError('当前浏览器窗口不支持全屏。');
      return;
    }
    const exiting = document.fullscreenElement === hall;
    try {
      if (exiting) await document.exitFullscreen();
      else await hall.requestFullscreen();
    } catch (error) {
      console.warn('协作大厅切换全屏失败', error);
      setFullscreenError(exiting ? '无法退出全屏，请按 Esc。' : '无法进入全屏，浏览器可能限制了此操作。');
    }
  }

  const selected = entries.find((entry) => entry.id === selectedId);
  const byId = new Map(entries.map((entry, index) => [entry.id, { entry, index }]));
  const rowY = (index: number) => 42 + 76 * index;
  const rootY = (rowY(0) + rowY(entries.length - 1)) / 2;
  return <section ref={hallRef} id="chat-collaboration-hall" className="chat-collaboration" aria-label="协作大厅">
    <header><strong>协作大厅</strong><span>当前对话 · {entries.length} 个子任务</span>
      <button type="button" className="chat-collaboration-fullscreen" onClick={() => void toggleFullscreen()}>
        {fullscreen ? '退出全屏' : '全屏'}
      </button>
    </header>
    {fullscreenError && <p className="chat-error" role="alert">{fullscreenError}</p>}
    <div className="chat-collaboration-views" role="group" aria-label="大厅视图">
      <button type="button" className="ghost-button" aria-pressed={view === 'conversation'} onClick={() => setView('conversation')}>对话委派</button>
      <button type="button" className="ghost-button" aria-pressed={view === 'organization'} onClick={() => setView('organization')}>组织运行</button>
    </div>
    <div hidden={view !== 'organization'}><OrganizationRunReview wsUrl={RUNTIME_WS_URL} /></div>
    <div hidden={view !== 'conversation'}>
    {entries.length === 0 ? <p>当前对话还没有可查看的子任务记录。</p> : <div className="chat-collaboration-grid">
      <div className="chat-collaboration-map">
        <div className="chat-collaboration-legend"><span>实线：主 Agent 委派</span><span>虚线箭头：指向前置任务</span></div>
        <div className="chat-collaboration-scroll" role="region" aria-label="Agent 关系图" tabIndex={0}>
          <div className="chat-collaboration-diagram" style={{ height: rowY(entries.length - 1) + 42 }}>
            <svg width="100%" height="100%" aria-hidden="true" focusable="false">
              {entries.map((entry, index) => <path key={entry.id} className="chat-collaboration-branch" data-connected={entry.id === selected?.id}
                d={`M 104 ${rootY} H 119 V ${rowY(index)} H 142`} />)}
              {entries.flatMap((entry, index) => entry.dependencies.map((dependency, edge) => {
                const prerequisite = byId.get(dependency);
                if (!prerequisite) return null;
                const from = rowY(index), to = rowY(prerequisite.index);
                const lane = 360 + 9 * ((index + edge) % 4);
                return <g key={`${entry.id}:${dependency}`} className="chat-collaboration-dependency" data-connected={entry.id === selected?.id || dependency === selected?.id}>
                  <path d={`M 344 ${from} C ${lane} ${from}, ${lane} ${from}, ${lane} ${(from + to) / 2} S ${lane} ${to}, 348 ${to}`} />
                  <path className="chat-collaboration-arrow" d={`M 351 ${to - 4} L 345 ${to} L 351 ${to + 4}`} />
                </g>;
              }))}
            </svg>
            <strong className="chat-collaboration-root" style={{ top: rootY }}>主 Agent</strong>
            <ul aria-label="子 Agent 节点">
              {entries.map((entry, index) => <li key={entry.id} style={{ top: rowY(index) }}><button type="button" title={entry.title}
                aria-pressed={entry.id === selected?.id} onClick={() => setSelectedId(entry.id)}>
                <strong>{entry.title}</strong><span>{entry.mode} · {COLLABORATION_STATUS[entry.status] ?? entry.status}</span>
                {entry.takeover && <span>主 Agent 接管</span>}
              </button></li>)}
            </ul>
          </div>
        </div>
      </div>
      <div className="chat-collaboration-detail">
        {selected ? <>
          <h3>{selected.title}</h3>
          <p>{selected.mode} · {COLLABORATION_STATUS[selected.status] ?? selected.status} · 只读记录</p>
          {selected.dependencies.length > 0 && <div className="chat-collaboration-prerequisites">前置任务：{selected.dependencies.map((id) => {
            const prerequisite = byId.get(id)?.entry;
            return prerequisite ? <button type="button" key={id} onClick={() => setSelectedId(id)}>{prerequisite.title}</button>
              : <span key={id} title={id}>记录缺失（{id}）</span>;
          })}</div>}
          {selected.takeover && <p>主 Agent 接管：{selected.takeover}</p>}
          {typeof selected.report?.summary === 'string' && <div className="chat-collaboration-summary">{selected.report.summary}</div>}
          {typeof selected.report?.error === 'string' && <p className="chat-error">{selected.report.error}</p>}
          {!selected.report && <p>当前对话尚无这项委派的结果记录。</p>}
          <details><summary>委派参数</summary><pre>{selected.brief}</pre></details>
          {selected.report && <details><summary>原始结果与工具记录</summary><pre>{JSON.stringify(selected.report, null, 2)}</pre></details>}
        </> : <p>选择一个子 Agent 查看委派与结果。</p>}
      </div>
    </div>}
    </div>
  </section>;
}

function ChatPanel(): ReactElement {
  const runs = useChatStore((state) => state.runsByRequestId);
  const runLabel = (conversationId: string): string => {
    const latest = Object.values(runs).filter((item) => item.conversationId === conversationId).at(-1);
    if (!latest) return '';
    return ` · ${{ running: '运行中', waiting_approval: '待审批', cancelling: '取消中', completed: '已完成', failed: '失败', cancelled: '已取消' }[latest.status]}`;
  };
  const { conversations, activeId, run, activeRuns, compacting, sideError, contextUsage, requestContextUsage, compactConversation, browserPageToShare, takeBrowserPageShare, options, setOption, newConversation, selectConversation, renameConversation, deleteConversation, deleteConversations, togglePin, rewindConversation, forkConversation, editAndResend, send, retry, cancel, steer, steerPlan } = useChatStore(useShallow((state) => ({ conversations: state.conversations, activeId: state.activeId, run: viewedRun(state), activeRuns: state.activeRunByConversationId, compacting: state.compactingByConversationId[state.activeId] ?? false, sideError: state.errorsByConversationId[state.activeId], contextUsage: state.contextUsage, requestContextUsage: state.requestContextUsage, compactConversation: state.compactConversation, browserPageToShare: state.browserPageToShare, takeBrowserPageShare: state.takeBrowserPageShare, options: state.options, setOption: state.setOption, newConversation: state.newConversation, selectConversation: state.selectConversation, renameConversation: state.renameConversation, deleteConversation: state.deleteConversation, deleteConversations: state.deleteConversations, togglePin: state.togglePin, rewindConversation: state.rewindConversation, forkConversation: state.forkConversation, editAndResend: state.editAndResend, send: state.send, retry: state.retry, cancel: state.cancel, steer: state.steer, steerPlan: state.steerPlan })));
  const pending = run?.pending ?? false;
  const error = sideError ?? run?.error;
  const steers = run?.steers ?? EMPTY_STEERS;
  const plan = run?.plan ?? EMPTY_PLAN;
  const streamingSegments = run?.streamingSegments ?? EMPTY_SEGMENTS;
  const backgroundConversation = conversations.find((conv) => conv.id !== activeId && activeRuns[conv.id]);
  const sendBlocked = compacting;
  const [draft, setDraft] = useConversationInput(activeId, '');
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const draftIntent = COMPOSER_INTENTS.find(({ instruction }) => draft.endsWith(`\n\n${instruction}`));
  const changeDraftIntent = (label: string): void => {
    const next = COMPOSER_INTENTS.find((intent) => intent.label === label);
    const goal = draftIntent ? draft.slice(0, -draftIntent.instruction.length - 2) : draft;
    setDraft(next ? `${goal}\n\n${next.instruction}` : goal);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(goal.length, goal.length);
    });
  };
  const [sharedPageUrls, setSharedPageUrls] = useConversationInput<string[]>(activeId, []);
  const [sessionInfoOpen, setSessionInfoOpen] = useState(false);
  const [collaborationOpen, setCollaborationOpen] = useState(false);
  const [runBoardCollapsed, setRunBoardCollapsed] = useState<boolean>(() => localStorage.getItem('hiero-run-board-collapsed') === '1');
  const toggleRunBoard = () => setRunBoardCollapsed((value) => {
    localStorage.setItem('hiero-run-board-collapsed', value ? '0' : '1');
    return !value;
  });
  const [folderPicking, setFolderPicking] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const permissionDetailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOnOutside = (event: PointerEvent): void => {
      const details = permissionDetailsRef.current;
      if (details?.open && !details.contains(event.target as Node)) details.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      const details = permissionDetailsRef.current;
      if (event.key === 'Escape' && details?.open) details.open = false;
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);
  const pickWorkspaceFolder = async (): Promise<void> => {
    setFolderPicking(true);
    setFolderError(null);
    try {
      const result = await requestWorkspace({ type: 'folder_pick', initialPath: options.workspace });
      const picked = typeof result.path === 'string' ? result.path : '';
      if (picked) setOption('workspace', picked);
    } catch (caught) {
      setFolderError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setFolderPicking(false);
    }
  };
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const menuElementRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menuElementRef.current;
    if (!element || !menu) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(0, Math.min(menu.x, window.innerWidth - width - 4))}px`;
    element.style.top = `${Math.max(0, Math.min(menu.y, window.innerHeight - height - 4))}px`;
  }, [menu]);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('hiero-chat-sidebar-width'));
    return Number.isFinite(saved) && saved >= 120 ? saved : 200;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem('hiero-chat-sidebar-collapsed') === '1');
  const toggleSidebarCollapsed = (): void => {
    setSidebarCollapsed((value) => {
      localStorage.setItem('hiero-chat-sidebar-collapsed', value ? '0' : '1');
      return !value;
    });
  };
  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let latest = startWidth;
    const onMove = (moveEvent: PointerEvent): void => {
      latest = Math.max(120, Math.min(480, startWidth + moveEvent.clientX - startX));
      setSidebarWidth(latest);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      localStorage.setItem('hiero-chat-sidebar-width', String(latest));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('click', close); window.removeEventListener('keydown', onKey); };
  }, [menu]);
  const sendKey = usePreferences((state) => state.values.sendKey);
  const autoScroll = usePreferences((state) => state.values.autoScroll);
  const logRef = useRef<HTMLDivElement>(null);
  const active = conversations.find((conv) => conv.id === activeId) ?? conversations[0];
  const messages = active?.messages ?? [];
  const collaborationEntries = collaborationOpen ? collectCollaborationEntries([
    ...messages.flatMap((message) => message.segments ?? message.steps?.map((step): ChatSegment => ({ kind: 'tool', step })) ?? []),
    ...streamingSegments,
  ]) : [];
  const isEmptyChat = messages.length === 0 && !pending;
  useEffect(() => {
    const sharedUrl = takeBrowserPageShare();
    if (!sharedUrl) return;
    setSharedPageUrls((current) => current.includes(sharedUrl) ? current : [...current, sharedUrl]);
    window.requestAnimationFrame(() => composerRef.current?.focus());
  }, [browserPageToShare, takeBrowserPageShare]);
  const [scrolledUp, setScrolledUp] = useState(false);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const onScroll = (): void => {
      const up = log.scrollHeight - log.scrollTop - log.clientHeight > 120;
      log.dataset.userScrolledUp = up ? 'true' : 'false';
      setScrolledUp((prev) => (prev === up ? prev : up));
    };
    log.addEventListener('scroll', onScroll, { passive: true });
    return () => log.removeEventListener('scroll', onScroll);
  }, []);
  const scrollToBottom = (): void => {
    const log = logRef.current;
    if (!log) return;
    log.dataset.userScrolledUp = 'false';
    setScrolledUp(false);
    log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
  };
  const lastMessageLength = messages.length > 0 ? messages[messages.length - 1].content.length : 0;
  useEffect(() => {
    if (autoScroll && logRef.current && logRef.current.dataset.userScrolledUp !== 'true') logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [autoScroll, messages.length, lastMessageLength]);
  const [jumpOpen, setJumpOpen] = useState(false);
  useEffect(() => { setJumpOpen(false); }, [activeId]);
  useEffect(() => { if (sessionInfoOpen && active && !pending) requestContextUsage(active.id); }, [sessionInfoOpen, activeId, messages.length, pending]);
  useEffect(() => {
    if (!jumpOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setJumpOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [jumpOpen]);
  const jumpToMessage = (index: number) => {
    setJumpOpen(false);
    const target = logRef.current?.querySelector<HTMLElement>(`[data-message-index="${index}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    target.classList.remove('chat-message-flash');
    void target.offsetWidth;
    target.classList.add('chat-message-flash');
  };
  const [images, setImages] = useConversationInput<string[]>(activeId, []);
  const [imageError, setImageError] = useConversationInput<string | null>(activeId, null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addImageFiles = (files: File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith('image/'));
    if (imageFiles.length === 0) return;
    const room = MAX_CHAT_IMAGES - images.length;
    if (room <= 0) { setImageError(`最多上传 ${MAX_CHAT_IMAGES} 张图片`); return; }
    Promise.all(imageFiles.slice(0, room).map(readImageAsDataUrl))
      .then((urls) => { setImages((current) => [...current, ...urls].slice(0, MAX_CHAT_IMAGES)); setImageError(imageFiles.length > room ? `最多上传 ${MAX_CHAT_IMAGES} 张图片` : null); })
      .catch((cause: unknown) => setImageError(cause instanceof Error ? cause.message : '图片处理失败'));
  };
  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.some((file) => file.type.startsWith('image/'))) {
      event.preventDefault();
      addImageFiles(files);
    }
  };
  const [fileRefs, setFileRefs] = useConversationInput<DroppedFileRef[]>(activeId, []);
  const [previewRef, setPreviewRef] = useConversationInput<DroppedFileRef | null>(activeId, null);
  const addFileRefs = (files: File[]) => {
    const refs = files.map((file): DroppedFileRef => {
      const kind = classifyFile(file);
      return { id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`, name: file.name, size: file.size, kind, file, url: null };
    });
    if (refs.length > 0) setFileRefs((current) => [...current, ...refs]);
  };
  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    const folders = Array.from(event.dataTransfer.items ?? [])
      .map((item) => item.webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemEntry => !!entry && entry.isDirectory);
    if (folders.length > 0) {
      setFolderError(`检测到拖入的文件夹「${folderNameFromEntry(folders[0])}」。浏览器无法读取拖入文件夹的真实路径，请在工作区栏点「+」选择该文件夹；同一目录已存在工作区时会直接切换。`);
    }
    const imageFiles = files.filter((file) => classifyFile(file) === 'image');
    const otherFiles = files.filter((file) => classifyFile(file) !== 'image' && !(file.size === 0 && file.type === ''));
    addImageFiles(imageFiles);
    addFileRefs(otherFiles);
  };
  const submit = async () => {
    if (sendBlocked || run?.status === 'cancelling') return;
    const submittedConversationId = activeId;
    if (pending) {
      // While a run is in progress, a plain-text draft becomes a supplement instead of a new turn.
      if (!draft.trim() || images.length > 0 || fileRefs.length > 0 || sharedPageUrls.length > 0) return;
      if (run) steer(run.requestId, draft);
      setDraft('');
      return;
    }
    if (!draft.trim() && images.length === 0 && fileRefs.length === 0 && sharedPageUrls.length === 0) return;
    if (images.length === 0 && fileRefs.length === 0 && sharedPageUrls.length === 0 && draft.trim() === '/compact') {
      setDraft('');
      if (activeId) compactConversation(activeId);
      return;
    }
    const refBlocks = await Promise.all(fileRefs.map(async (ref) => {
      if (ref.kind !== 'text') return `[附件: ${ref.name}（${ref.size} 字节）]`;
      const content = await ref.file.slice(0, MAX_TEXT_PREVIEW_BYTES).text();
      return `[附件: ${ref.name}]\n\`\`\`\n${content}\n\`\`\``;
    }));
    const text = [draft, ...refBlocks].filter((part) => part.trim()).join('\n\n');
    if (useChatStore.getState().activeId !== submittedConversationId || useChatStore.getState().activeRunByConversationId[submittedConversationId]) {
      setImageError('发送准备期间会话或运行状态已变化，内容未发送，请检查后重试。');
      return;
    }
    send(text, images, sharedPageUrls);
    setSharedPageUrls([]);
    setDraft('');
    setImages([]);
    setImageError(null);
    setFileRefs([]);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    const submitKey = sendKey === 'mod-enter' ? event.ctrlKey || event.metaKey : !event.shiftKey;
    if (submitKey) { event.preventDefault(); submit(); }
  };
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const rename = (id: string) => {
    const conv = conversations.find((item) => item.id === id);
    if (!conv) return;
    setConfirmDeleteId(null);
    renameSkipRef.current = false;
    setEditing({ id, title: conv.title });
  };
  const renameSkipRef = useRef(false);
  const commitRename = () => {
    if (!editing) return;
    if (renameSkipRef.current) { renameSkipRef.current = false; setEditing(null); return; }
    const title = editing.title.trim();
    if (title) renameConversation(editing.id, title);
    setEditing(null);
  };
  const remove = (id: string) => {
    setEditing(null);
    setConfirmDeleteId(id);
  };
  const confirmRemove = (id: string, removeWorktree: boolean) => {
    if (useChatStore.getState().activeRunByConversationId[id]) return;
    setConfirmDeleteId(null);
    if (removeWorktree) void removeConversationWorktreeRequest(id);
    deleteConversation(id);
  };
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatch, setConfirmBatch] = useState(false);
  const toggleSelected = (id: string) => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const exitSelectMode = () => { setSelectMode(false); setSelectedIds(new Set()); setConfirmBatch(false); };
  const confirmBatchRemove = () => {
    deleteConversations([...selectedIds]);
    setConfirmBatch(false);
    exitSelectMode();
  };
  // Pinned first (in pin order), then the rest in their existing order.
  const sortedConversations = [...conversations].sort((a, b) => {
    const pa = a.pinnedAt, pb = b.pinnedAt;
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return 0;
  });
  const renameInput = (id: string) => editing?.id === id
    ? <input className="chat-rename-input" autoFocus value={editing.title} onChange={(event) => setEditing({ id, title: event.target.value })} onBlur={commitRename} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commitRename(); } if (event.key === 'Escape') { renameSkipRef.current = true; setEditing(null); } }} />
    : null;
  const deleteConfirm = confirmDeleteId
    ? <DeleteConversationConfirm
      title={conversations.find((item) => item.id === confirmDeleteId)?.title ?? '这段对话'}
      onConfirm={(removeWorktree) => confirmRemove(confirmDeleteId, removeWorktree)}
      onCancel={() => setConfirmDeleteId(null)}
    />
    : null;
  const openMenu = (event: ReactMouseEvent, id: string) => {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, id });
  };
  const sessionUsage = summarizeSessionUsage(messages);
  return <section className="panel-content chat-panel">
    <div className={sidebarCollapsed ? 'chat-layout chat-layout-collapsed' : 'chat-layout'} style={{ gridTemplateColumns: sidebarCollapsed ? '0 0 minmax(0, 1fr)' : `clamp(0px, 100% - 166px, ${sidebarWidth}px) 6px minmax(0, 1fr)` }}>
      <aside className="chat-sidebar" aria-hidden={sidebarCollapsed || undefined} inert={sidebarCollapsed}>
        {selectMode
          ? <div className="chat-select-header"><strong>选择对话</strong><button type="button" className="chat-icon-button" aria-label="退出多选" title="退出多选" onClick={exitSelectMode}>✕</button></div>
          : <div className="chat-sidebar-top">
            <button className="primary-button" type="button" onClick={newConversation}>+ 新对话</button>
            <button className="chat-icon-button" type="button" aria-label="多选" title="多选" onClick={() => setSelectMode(true)}><SelectIcon /></button>
          </div>}
        <ul className="chat-history">
          {sortedConversations.filter((conv) => conv.pinnedAt !== undefined).length > 0 && <li className="chat-history-group-label" aria-hidden="true">已置顶</li>}
          {sortedConversations.map((conv, index) => {
            const pinned = conv.pinnedAt !== undefined;
            const firstUnpinned = !pinned && (index === 0 || sortedConversations[index - 1].pinnedAt !== undefined) && sortedConversations.some((item) => item.pinnedAt !== undefined);
            return <Fragment key={conv.id}>
              {firstUnpinned && <li className="chat-history-group-label" aria-hidden="true">其他对话</li>}
              <li className={[pinned ? 'chat-history-row pinned' : 'chat-history-row', selectMode && selectedIds.has(conv.id) ? 'selected' : ''].join(' ').trim()} onContextMenu={(event) => { if (!selectMode) openMenu(event, conv.id); }}>
                {selectMode
                  ? <label className="chat-history-select">
                    <input type="checkbox" checked={selectedIds.has(conv.id)} disabled={!!activeRuns[conv.id]} onChange={() => toggleSelected(conv.id)} />
                    <span className="chat-history-item-text" title={conv.title}>{conv.title}</span>
                  </label>
                  : renameInput(conv.id) ?? <button type="button" className={conv.id === active?.id ? 'chat-history-item active' : 'chat-history-item'} title={conv.title} onClick={() => selectConversation(conv.id)}>{conv.title}{runLabel(conv.id)}</button>}
                {!selectMode && editing?.id !== conv.id && <div className="chat-history-actions">
                  <button type="button" className="chat-icon-button" title="重命名" aria-label="重命名" onClick={() => rename(conv.id)}><PencilIcon /></button>
                  <button type="button" className="chat-icon-button" title="删除" aria-label="删除" onClick={() => remove(conv.id)} disabled={!!activeRuns[conv.id]}><TrashIcon /></button>
                </div>}
              </li>
            </Fragment>;
          })}
        </ul>
        {selectMode && <div className="chat-batch-bar">
          <button type="button" className="chat-batch-action" disabled={selectedIds.size === 0} onClick={() => selectedIds.forEach((id) => togglePin(id))}><PinIcon /><span>置顶</span></button>
          <button type="button" className="chat-batch-action chat-delete-danger" disabled={selectedIds.size === 0 || [...selectedIds].some((id) => !!activeRuns[id])} onClick={() => setConfirmBatch(true)}><TrashIcon /><span>删除</span></button>
        </div>}
        {confirmBatch && <div className="chat-delete-confirm" role="alertdialog" aria-labelledby="chat-batch-title">
          <div className="chat-delete-confirm-text">
            <strong id="chat-batch-title">删除 {selectedIds.size} 段对话？</strong>
            <span>对话记录会被永久删除，无法恢复。</span>
          </div>
          <div className="chat-delete-confirm-actions">
            <button type="button" className="chat-delete-cancel" autoFocus onClick={() => setConfirmBatch(false)}>保留</button>
            <button type="button" className="chat-delete-danger" onClick={confirmBatchRemove}>删除对话</button>
          </div>
        </div>}
      </aside>
      <div className="chat-splitter" role="separator" aria-orientation="vertical" aria-label="调整对话侧栏宽度" hidden={sidebarCollapsed} onPointerDown={startSidebarResize} />
      <div className={`chat-main${isEmptyChat ? ' is-empty' : ''}`}>
        <div className="chat-title-row" onContextMenu={(event) => { if (active) openMenu(event, active.id); }}>
          {!sidebarCollapsed && <button className="chat-icon-button" type="button" aria-label="收起对话侧栏" title="收起对话侧栏" onClick={toggleSidebarCollapsed}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
          </button>}
          {sidebarCollapsed && <button className="chat-icon-button" type="button" aria-label="展开对话侧栏" title="展开对话侧栏" onClick={toggleSidebarCollapsed}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
          </button>}
          <header className="panel-header"><span className="eyebrow">对话</span><h2>{active?.title ?? '新对话'}</h2></header>
          <button type="button" className="chat-batch-action chat-collaboration-toggle" aria-expanded={collaborationOpen} aria-controls="chat-collaboration-hall" onClick={() => setCollaborationOpen((open) => !open)}>协作大厅</button>
          {active && <div className="chat-title-actions">
            <button className="chat-icon-button" type="button" title="跳转到消息" aria-label="跳转到消息" aria-expanded={jumpOpen} onClick={() => setJumpOpen((open) => !open)} disabled={!messages.some((m) => m.role === 'user')}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h13" /></svg>
            </button>
            <button className="chat-icon-button" type="button" title="重命名" aria-label="重命名" onClick={() => rename(active.id)} disabled={pending}><PencilIcon /></button>
            <button className="chat-icon-button" type="button" title="删除" aria-label="删除" onClick={() => remove(active.id)} disabled={pending}><TrashIcon /></button>
          </div>}
        </div>
        {deleteConfirm}
        {collaborationOpen && <CollaborationHall key={active?.id} entries={collaborationEntries} />}
        {menu && <div className="chat-context-menu" ref={menuElementRef} style={{ left: menu.x, top: menu.y }}>
          <button type="button" onClick={() => { setMenu(null); togglePin(menu.id); }}>{conversations.find((conv) => conv.id === menu.id)?.pinnedAt !== undefined ? '取消置顶' : '置顶'}</button>
          <button type="button" onClick={() => { setMenu(null); rename(menu.id); }}>重命名</button>
          <button type="button" disabled={!!activeRuns[menu.id]} onClick={() => { setMenu(null); remove(menu.id); }}>删除</button>
        </div>}
        {jumpOpen && <div className="chat-jump-panel" role="listbox" aria-label="消息跳转">
          {messages.map((message, index) => message.role === 'user' ? <button type="button" role="option" aria-selected={false} key={index} className="chat-jump-item" onClick={() => jumpToMessage(index)}>
            <span className="chat-jump-index">{index + 1}</span>
            <span className="chat-jump-text">{message.content.replace(/\s+/g, ' ').trim() || '（图片或文件）'}</span>
          </button> : null)}
        </div>}
        {sessionUsage.calls > 0 && <div className="chat-session-usage" title="本会话所有助手回复的模型调用合计（成本为估算）">
          会话合计：模型调用 {sessionUsage.calls} 次 · 输入 {sessionUsage.input_tokens} / 输出 {sessionUsage.output_tokens} tokens · 成本 {formatCost(sessionUsage.costUsd)}
        </div>}
        <div className="chat-log-wrap">
        <div className="chat-log" ref={logRef}>
          {messages.map((message, index) => message.compactedMarker
            ? <div key={index} className="chat-compacted-divider" role="separator">已压缩之前的对话</div>
            : <ChatMessageView key={index} anchorIndex={index} role={message.role} content={message.content} images={message.images} files={message.files} steps={message.steps} segments={message.segments} usage={message.usage} model={message.model} status={message.status} trace={message.trace} completedAt={message.completedAt} onRewind={message.role === 'user' ? () => rewindConversation(index) : undefined} onFork={message.role === 'user' ? () => forkConversation(index) : undefined} onEditResend={message.role === 'user' ? (text) => editAndResend(index, text) : undefined} rewindDisabled={pending} />)}
          {pending && <StreamingBubble />}
        </div>
        {scrolledUp && <button type="button" className="chat-scroll-bottom" onClick={scrollToBottom} title="回到底部" aria-label="回到底部">↓</button>}
        </div>
        {error && <div className="chat-error" role="alert"><span>{error}</span><span className="chat-failure-actions"><button type="button" onClick={retry}>重试</button><button type="button" onClick={() => { setDraft((current) => current ? `${current}\n\n请换一种方案继续处理，先只给出计划并说明风险，不要重复刚才失败的操作。` : '请换一种方案继续处理，先只给出计划并说明风险，不要重复刚才失败的操作。'); composerRef.current?.focus(); }}>换方案</button><button type="button" onClick={() => { setOption('permission', 'strict'); setDraft((current) => current ? `${current}\n\n请在每次文件写入前等待我的审批，并先说明修改方案。` : '请在每次文件写入前等待我的审批，并先说明修改方案。'); composerRef.current?.focus(); }}>转人工审批</button></span></div>}
        {folderError && <p className="chat-error">{folderError}</p>}
        {backgroundConversation && <p role="status">会话「{backgroundConversation.title}」正在后台运行；当前会话可独立启动任务。</p>}
        {run?.status === 'cancelling' && <p role="status">正在停止，等待后端确认…</p>}
        {isEmptyChat && <div className="chat-welcome">
          <HieroLogo />
          <h3>今天想做点什么？</h3>
        </div>}
        {sessionInfoOpen && active && <SessionInfoPanel
          usage={contextUsage[active.id]}
          compacting={compacting}
          hasCompacted={active.compactedSummary !== undefined}
          canCompact={messages.filter((m) => !m.compactedMarker).length > 2 && !pending}
          onCompact={() => compactConversation(active.id)}
          onClose={() => setSessionInfoOpen(false)}
        />}
        {(pending || plan.length > 0) && (() => {
          const lastUser = [...messages].reverse().find((m) => m.role === 'user');
          const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
          const runningTools = streamingSegments.filter((seg): seg is Extract<ChatSegment, { kind: 'tool' }> => seg.kind === 'tool');
          const artifacts = pending ? [] : (lastAssistant?.files ?? []);
          return <section className={`chat-run-board${runBoardCollapsed ? ' is-collapsed' : ''}`} aria-label="运行面板">
            <header className="chat-run-board-bar">
              <span className="chat-run-summary">{pending ? `执行中 · ${runningTools.length} 次工具` : '已结束'}</span>
              <span className="chat-run-goal-inline">{lastUser?.content ?? '（无）'}</span>
              <button type="button" className="chat-run-toggle" aria-expanded={!runBoardCollapsed} aria-label={runBoardCollapsed ? '展开运行面板' : '收起运行面板'} title={runBoardCollapsed ? '展开' : '收起'} onClick={toggleRunBoard}>{runBoardCollapsed ? '▴' : '▾'}</button>
            </header>
            {!runBoardCollapsed && <div className="chat-run-region">
              <header className="chat-run-board-head"><span>任务</span></header>
              <p className="chat-run-goal">{lastUser?.content ?? '（无）'}</p>
            </div>}
            {!runBoardCollapsed && plan.length > 0 && <PlanEditor key={run?.requestId} plan={plan} pending={pending && run?.status !== 'cancelling'} onSave={(steps) => { if (run) steerPlan(run.requestId, steps); }} />}
            {!runBoardCollapsed && pending && <div className="chat-run-region">
              <header className="chat-run-board-head"><span>执行</span><span className="chat-run-board-progress">{runningTools.length} 次工具</span></header>
              <ul className="chat-run-exec">
                {runningTools.length === 0 && <li className="chat-run-empty">等待模型响应…</li>}
                {runningTools.map((seg, index) => <li key={`${index}-${seg.step.name}`}>{seg.step.name}</li>)}
              </ul>
            </div>}
            {!runBoardCollapsed && artifacts.length > 0 && <div className="chat-run-region">
              <header className="chat-run-board-head"><span>成果</span><span className="chat-run-board-progress">{artifacts.length} 个文件</span></header>
              <ul className="chat-run-exec">
                {artifacts.map((file) => <li key={file}>{file}</li>)}
              </ul>
            </div>}
          </section>;
        })()}
        {pending && steers.length > 0 && <ul className="chat-steer-list" aria-label="执行中的补充信息">
          {steers.map((item) => <li key={item.id} className={`chat-steer chat-steer-${item.status}`} title={item.reason}>
            <span className="chat-steer-status">{item.status === 'queued' ? '等待应用' : item.status === 'applied' ? '已应用' : '未采用'}</span>
            <span className="chat-steer-text">{item.text}</span>
          </li>)}
        </ul>}
        <div className="chat-composer" onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={onDrop}>
          <div className="chat-input-box">
            {sharedPageUrls.length > 0 && <div className="chat-file-refs">
              {sharedPageUrls.map((url) => <span key={url} className="chat-file-ref" title={url}>
                <span className="chat-file-ref-name">🌐 {url}</span>
                <button type="button" aria-label="移除分享页面" title="移除" onClick={() => setSharedPageUrls((current) => current.filter((item) => item !== url))}>✕</button>
              </span>)}
            </div>}
            {fileRefs.length > 0 && <div className="chat-file-refs">
              {fileRefs.map((item) => <FileRefChip key={item.id} item={item} onPreview={() => setPreviewRef(item)} onRemove={() => setFileRefs((current) => current.filter((ref) => ref.id !== item.id))} />)}
            </div>}
            {previewRef && <FilePreviewDialog item={previewRef} onClose={() => setPreviewRef(null)} />}
            {(images.length > 0 || imageError) && <div className="chat-attachments">
              {images.map((src, index) => <div key={index} className="chat-attachment">
                <img src={src} alt={`待发送图片 ${index + 1}`} />
                <button type="button" aria-label="移除图片" title="移除" onClick={() => { setImages((current) => current.filter((_, i) => i !== index)); setImageError(null); }}>✕</button>
              </div>)}
              {imageError && <span className="chat-attachment-error">{imageError}</span>}
            </div>}
            <div className="chat-draft-zone">
              <span className="chat-draft-caption" aria-hidden="true">{pending ? '补充信息' : '任务草稿'}</span>
              <textarea ref={composerRef} aria-label="聊天草稿" rows={isEmptyChat ? 1 : 2} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} placeholder={pending ? '执行中：输入补充信息，将在下一步生效' : '交给 Hiero 什么任务？'} />
            </div>
            <div className="chat-toolbar">
              <div className="chat-toolbar-controls">
                <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={(event) => { addImageFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
                <button className="chat-attach-button" type="button" onClick={() => fileInputRef.current?.click()} disabled={pending || images.length >= MAX_CHAT_IMAGES} aria-label="添加图片" title="添加图片（也可粘贴或拖入）">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 13 6-6a2.5 2.5 0 0 1 3.5 3.5l-8 8a4 4 0 0 1-5.7-5.7l8-8" /></svg>
                </button>
                {!pending && <ChatOptionSelect label="任务意图" value={draftIntent?.label ?? '不指定'} options={['不指定', ...COMPOSER_INTENTS.map(({ label }) => label)]} disabled={sendBlocked} onChange={changeDraftIntent} idleOption="不指定" />}
                <details className="chat-tool-details" ref={permissionDetailsRef}>
                  <summary className="chat-pill chat-pill-summary" title="发送前选择权限模式"><span className="chat-pill-label">权限</span><span className="chat-pill-value">{options.permission}</span><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg></summary>
                  <div className="chat-tool-panel">
                    <PermissionModePicker value={isPermissionLabel(options.permission) ? options.permission : '标准'} disabled={pending} onChange={(value) => setOption('permission', value)} />
                  </div>
                </details>
                <ChatOptionSelect label="模型" value={options.model} options={chatModelOptions(readStoredModelCatalog(), options.model)} disabled={pending} onChange={(value) => setOption('model', value)} />
              </div>
              <div className="chat-toolbar-actions">
                <ContextUsageRing usage={activeId ? contextUsage[activeId] : undefined} open={sessionInfoOpen} onToggle={() => {
                  if (!sessionInfoOpen && activeId) requestContextUsage(activeId);
                  setSessionInfoOpen((open) => !open);
                }} />
                {pending
                  ? <button className="chat-send-round chat-stop-round" type="button" onClick={() => { if (run) cancel(run.requestId); }} disabled={run?.status === 'cancelling'} title="停止生成" aria-label="停止生成">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
                    </button>
                  : <button className="chat-send-round" type="button" onClick={submit} disabled={sendBlocked || (!draft.trim() && images.length === 0 && fileRefs.length === 0 && sharedPageUrls.length === 0)} title={sendBlocked ? '请等待运行或压缩结束' : !draft.trim() && images.length === 0 && fileRefs.length === 0 && sharedPageUrls.length === 0 ? '请先输入内容或添加图片' : '发送'} aria-label="发送">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
                    </button>}
              </div>
            </div>
          </div>
          <div className="chat-workspace-row">
            <span className="chat-workspace-caption" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M3 7h7l2 2h9v10H3z" /></svg>工作区</span>
            <input aria-label="工作区" value={options.workspace} disabled={pending} placeholder="绝对路径" onChange={(event) => setOption('workspace', event.target.value)} />
            <button type="button" className="chat-folder-button" disabled={pending || folderPicking} onClick={() => { void pickWorkspaceFolder(); }} title="选择文件夹" aria-label="选择文件夹">…</button>
          </div>
        </div>
      </div>
    </div>
  </section>;
}
const USAGE_CATEGORIES: Array<{ key: 'system' | 'tools' | 'tool_results' | 'messages'; label: string; color: string }> = [
  { key: 'system', label: '系统提示词', color: '#8b8fa3' },
  { key: 'tools', label: '工具定义', color: '#6aa9ff' },
  { key: 'tool_results', label: '工具结果', color: '#f5b453' },
  { key: 'messages', label: '消息', color: '#4cc38a' },
];

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function ContextUsageRing({ usage, open, onToggle }: { usage: ContextUsageView | undefined; open: boolean; onToggle: () => void }): ReactElement {
  const percent = usage && usage.window > 0 ? Math.min(100, (usage.total / usage.window) * 100) : 0;
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  return <button type="button" className="chat-usage-ring" onClick={onToggle} aria-expanded={open} aria-label="会话信息" title="会话信息与上下文用量">
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <circle cx="10" cy="10" r={radius} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeDasharray={`${(percent / 100) * circumference} ${circumference}`} transform="rotate(-90 10 10)" />
    </svg>
  </button>;
}

function SessionInfoPanel({ usage, compacting, hasCompacted, canCompact, onCompact, onClose }: { usage: ContextUsageView | undefined; compacting: boolean; hasCompacted: boolean; canCompact: boolean; onCompact: () => void; onClose: () => void }): ReactElement {
  const percent = usage && usage.window > 0 ? (usage.total / usage.window) * 100 : 0;
  return <div className="chat-session-info" role="dialog" aria-label="会话信息">
    <div className="chat-session-info-head">
      <strong>会话信息</strong>
      <button type="button" className="chat-icon-button" aria-label="关闭" onClick={onClose}>✕</button>
    </div>
    <div className="chat-session-info-section">
      <div className="chat-session-info-row"><span>上下文窗口</span><span>{usage ? `${formatTokens(usage.total)} / ${formatTokens(usage.window)} (${percent.toFixed(1)}%)` : '计算中…'}</span></div>
      <div className="chat-usage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
        {usage && USAGE_CATEGORIES.map((item) => <span key={item.key} style={{ width: `${usage.window > 0 ? (usage[item.key] / usage.window) * 100 : 0}%`, background: item.color }} title={item.label} />)}
      </div>
      <ul className="chat-usage-list">
        {USAGE_CATEGORIES.map((item) => <li key={item.key}>
          <span className="chat-usage-dot" style={{ background: item.color }} />
          <span className="chat-usage-label">{item.label}</span>
          <span className="chat-usage-value">{usage ? `${formatTokens(usage[item.key])} tokens` : '—'}</span>
        </li>)}
      </ul>
      <p className="chat-session-info-hint">估算值（约 4 字符 / token），上限按 128K 计算。</p>
    </div>
    <div className="chat-session-info-foot">
      <button type="button" className="chat-compact-button" onClick={onCompact} disabled={!canCompact || compacting} title={canCompact ? '把较早的对话压缩成摘要，之后的请求只发送摘要和新消息' : '历史太短，暂时无法压缩'}>
        {compacting ? '压缩中…' : '压缩对话'}
      </button>
      <span className="chat-session-info-hint">{hasCompacted ? '已压缩：之前的内容以摘要形式参与后续请求。' : '也可以在输入框中发送 /compact。'}</span>
    </div>
  </div>;
}

function ChatOptionSelect({ label, value, options, disabled, onChange, idleOption }: { label: string; value: string; options: string[]; disabled: boolean; onChange: (value: string) => void; idleOption?: string }): ReactElement {
  return <label className={`chat-pill${idleOption === undefined ? ' chat-model-picker' : value === idleOption ? ' chat-intent-picker' : ' chat-intent-picker is-active'}`} title={idleOption === undefined ? value : '任务意图只编辑草稿，不更改权限'}>
    {idleOption === undefined ? <span className="chat-pill-label">{label}</span> : <HieroLogo compact />}
    <span className="chat-pill-value">{value === idleOption ? label : value}</span>
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    <select className="chat-pill-select" aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>{options.map((option) => <option key={option}>{option}</option>)}</select>
  </label>;
}


const DOCKVIEW_MESSAGES = { closeTab: (title: string) => `关闭 ${title}`, closeTabPlain: () => '关闭' };

type DevtoolsTab = 'console' | 'network' | 'runtime';

const DEVTOOLS_TABS: { id: DevtoolsTab; label: string }[] = [
  { id: 'console', label: '控制台' },
  { id: 'network', label: '网络' },
  { id: 'runtime', label: '运行时' },
];

function formatClock(time: number): string {
  return new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
}

function DebugConsole(): ReactElement {
  const devtools = useSyncExternalStore(subscribeDevtools, getDevtoolsSnapshot);
  const [tab, setTab] = useState<DevtoolsTab>('console');
  const [filter, setFilter] = useState('');
  const [prompt, setPrompt] = useState('');
  const outputRef = useRef<HTMLDivElement | null>(null);
  const needle = filter.trim().toLowerCase();
  const matches = (text: string) => !needle || text.toLowerCase().includes(needle);
  const consoleRows = devtools.console.filter((entry) => matches(entry.text));
  const networkRows = devtools.network.filter((entry) => matches(`${entry.method} ${entry.url} ${entry.status ?? ''}`));
  const runtimeRows = devtools.runtime.filter((entry) => matches(`${entry.type} ${entry.detail}`));
  const counts = { error: devtools.console.filter((entry) => entry.level === 'error').length, warn: devtools.console.filter((entry) => entry.level === 'warn').length };
  useEffect(() => { outputRef.current?.scrollTo({ top: outputRef.current.scrollHeight }); }, [devtools, tab]);
  const submit = (event: ReactFormEvent) => {
    event.preventDefault();
    const code = prompt.trim();
    if (!code) return;
    evaluateInPage(code);
    setPrompt('');
  };
  return <section className="panel-content devtools-panel">
    <div className="devtools-tabs" role="tablist">
      {DEVTOOLS_TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}
    </div>
    <div className="devtools-toolbar">
      <button type="button" onClick={clearConsoleEntries} aria-label="清空控制台" title="清空控制台">⊘</button>
      <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="筛选" aria-label="筛选日志" />
      <RollbackButton />
      {tab === 'console' && <span className="devtools-counts"><span className="count-error">✕ {counts.error}</span><span className="count-warn">⚠ {counts.warn}</span></span>}
    </div>
    <div className="devtools-output" ref={outputRef} aria-live="polite">
      {tab === 'console' && consoleRows.map((entry) => <div key={entry.id} className={`devtools-row level-${entry.level}`}><span className="devtools-time">{formatClock(entry.time)}</span><pre>{entry.text}</pre></div>)}
      {tab === 'network' && networkRows.map((entry) => <div key={entry.id} className={`devtools-row net-row ${entry.ok ? '' : 'level-error'}`}><span className="devtools-time">{formatClock(entry.time)}</span><span className="net-method">{entry.method}</span><span className="net-status">{entry.status ?? 'ERR'}</span><span className="net-url">{entry.url}</span><span className="net-time">{entry.durationMs} ms</span></div>)}
      {tab === 'runtime' && runtimeRows.map((entry) => <div key={entry.id} className="devtools-row"><span className="devtools-time">{formatClock(entry.time)}</span><span className="net-method">{entry.type}</span><pre>{entry.detail}</pre></div>)}
      {tab === 'console' && consoleRows.length === 0 && <p className="devtools-empty">控制台为空</p>}
    </div>
    {tab === 'console' && <form className="devtools-prompt" onSubmit={submit}>
      <span>›</span>
      <input value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="在页面上下文中执行 JavaScript" aria-label="控制台输入" />
    </form>}
  </section>;
}



let openBufferFromPanel: ((kind: PanelKind) => void) | null = null;
let openChatFromPanel: (() => void) | null = null;

function normalizeBrowserUrl(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function BrowserBuffer({ api }: { api: { id: string } }): ReactElement {
  const bufferId = api.id;
  const url = useWorkspaceStore((state) => state.browserUrls[bufferId] ?? '');
  const setBrowserUrl = useWorkspaceStore((state) => state.setBrowserUrl);
  const [draft, setDraft] = useState(url);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const navigate = (raw: string) => {
    const next = normalizeBrowserUrl(raw);
    if (!next) {
      setError('请输入有效的 http 或 https 链接');
      return;
    }
    setError(null);
    setDraft(next);
    setBrowserUrl(bufferId, next);
  };
  const submit = (event: ReactFormEvent) => {
    event.preventDefault();
    navigate(draft);
  };
  return <section className="panel-content browser-panel">
    <form className="browser-toolbar" onSubmit={submit}>
      <button type="button" onClick={() => setReloadKey((key) => key + 1)} disabled={!url} aria-label="刷新">↻</button>
      <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="输入链接，例如 example.com" aria-label="浏览器地址" />
      <button type="submit">前往</button>
      <button type="button" onClick={() => { useChatStore.getState().shareBrowserPage(url); if (openChatFromPanel) openChatFromPanel(); else openBufferFromPanel?.('chat'); }} disabled={!url}>分享给智能体</button>
      {url && <a href={url} target="_blank" rel="noreferrer">外部打开</a>}
    </form>
    {error && <p className="browser-error">{error}</p>}
    {url
      ? <iframe key={reloadKey} className="browser-frame" src={url} title={url} sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" />
      : <div className="empty-state">输入链接后在此打开页面<br /><span>部分网站禁止嵌入，可点击"外部打开"</span></div>}
  </section>;
}




type ApprovalRequest = ApprovalDialogRequest;

/** Inline confirmation before deleting a conversation; cancel is the default and Esc cancels. */
/** Removes the conversation's worktree on the backend. Uncommitted work is kept (the backend refuses without force). */
function removeConversationWorktreeRequest(conversationId: string): Promise<{ ok: boolean; message?: string }> {
  return requestWorktreeAction('worktree_remove', useChatStore.getState().options.workspace, conversationId);
}

function DeleteConversationConfirm({ title, onConfirm, onCancel }: { title: string; onConfirm: (removeWorktree: boolean) => void; onCancel: () => void }): ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [removeWorktree, setRemoveWorktree] = useState(true);
  useEffect(() => { cancelRef.current?.focus(); }, []);
  return <div className="chat-delete-confirm" role="alertdialog" aria-labelledby="chat-delete-title" aria-describedby="chat-delete-desc" onKeyDown={(event) => { if (event.key === 'Escape') onCancel(); }}>
    <div className="chat-delete-confirm-text">
      <strong id="chat-delete-title">删除「{title}」？</strong>
      <span id="chat-delete-desc">对话记录会被永久删除，无法恢复。</span>
      <label className="chat-delete-worktree"><input type="checkbox" checked={removeWorktree} onChange={(event) => setRemoveWorktree(event.target.checked)} /> 同时删除隔离工作树（有未提交改动时不会删除）</label>
    </div>
    <div className="chat-delete-confirm-actions">
      <button ref={cancelRef} type="button" className="chat-delete-cancel" onClick={onCancel}>保留</button>
      <button type="button" className="chat-delete-danger" onClick={() => onConfirm(removeWorktree)}>删除对话</button>
    </div>
  </div>;
}

/** Listens for ASK_USER_REQUIRED on a persistent socket and answers with ask_user_response. */
function AskUserModal(): ReactElement | null {
  const [queue, setQueue] = useState<AskUserRequest[]>([]);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (!active) return;
      const socket = new WebSocket(RUNTIME_WS_URL);
      socketRef.current = socket;
      socket.onopen = () => socket.send(JSON.stringify({ type: 'ask_user_pending' }));
      socket.onmessage = (event) => {
        let message: RuntimeMessage;
        try { message = JSON.parse(String(event.data)) as RuntimeMessage; } catch { return; }
        if (!active || !message.payload) return;
        if (message.type === 'ASK_USER_PENDING' && Array.isArray(message.payload.requests)) {
          setQueue(message.payload.requests as AskUserRequest[]);
        } else if (message.type === 'ASK_USER_SETTLED') {
          setQueue((current) => current.filter((item) => item.ask_id !== message.payload?.ask_id));
        } else if (message.type === 'ASK_USER_REQUIRED') {
          const payload = message.payload as unknown as AskUserRequest;
          setQueue((current) => current.some((item) => item.ask_id === payload.ask_id) ? current : [...current, payload]);
        }
      };
      socket.onclose = () => { if (active) timer = setTimeout(connect, RECONNECT_RETRY_MS); };
    };
    connect();
    return () => { active = false; clearTimeout(timer); socketRef.current?.close(); socketRef.current = null; };
  }, []);

  const current = queue[0];
  const askId = current?.ask_id;
  const respond = useCallback((answer: { status: 'submitted'; values: Record<string, unknown> } | { status: 'declined' }) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN && askId) {
      socket.send(JSON.stringify({ type: 'ask_user_response', payload: { ask_id: askId, ...answer } }));
      setQueue((rest) => rest.filter((item) => item.ask_id !== askId));
    }
  }, [askId]);
  if (!current) return null;

  return <AskUserDialog key={current.ask_id} request={current} onRespond={respond} />;
}

/** Listens for APPROVAL_REQUIRED on a persistent socket and answers with approval_response. */
function ApprovalModal(): ReactElement | null {
  const [queue, setQueue] = useState<ApprovalRequest[]>([]);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (!active) return;
      const socket = new WebSocket(RUNTIME_WS_URL);
      socketRef.current = socket;
      socket.onopen = () => socket.send(JSON.stringify({ type: 'approval_pending' }));
      socket.onmessage = (event) => {
        let message: RuntimeMessage;
        try { message = JSON.parse(String(event.data)) as RuntimeMessage; } catch { return; }
        if (!active || !message.payload) return;
        if (message.type === 'APPROVAL_PENDING' && Array.isArray(message.payload.requests)) {
          setQueue(message.payload.requests as ApprovalRequest[]);
        } else if (message.type === 'APPROVAL_SETTLED') {
          setQueue((current) => current.filter((item) => item.approval_id !== message.payload?.approval_id));
        } else if (message.type === 'APPROVAL_REQUIRED') {
          const payload = message.payload as unknown as ApprovalRequest;
          setQueue((current) => current.some((item) => item.approval_id === payload.approval_id) ? current : [...current, payload]);
        }
      };
      socket.onclose = () => { if (active) timer = setTimeout(connect, RECONNECT_RETRY_MS); };
    };
    connect();
    return () => { active = false; clearTimeout(timer); socketRef.current?.close(); socketRef.current = null; };
  }, []);

  const current = queue[0];
  const approvalId = current?.approval_id;
  const respond = useCallback((approved: boolean, acceptedHunks?: number[]) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN && approvalId) {
      socket.send(JSON.stringify({ type: 'approval_response', payload: { approval_id: approvalId, approved, ...(acceptedHunks ? { accepted_hunks: acceptedHunks } : {}) } }));
      setQueue((rest) => rest.filter((item) => item.approval_id !== approvalId));
    }
  }, [approvalId]);
  // Answers every queued request in one go. Each one still gets its own approval_response, so the backend protocol is unchanged.
  const respondAll = useCallback((approved: boolean) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      for (const request of queue) {
        socket.send(JSON.stringify({ type: 'approval_response', payload: { approval_id: request.approval_id, approved } }));
      }
    }
    if (socket?.readyState === WebSocket.OPEN) setQueue([]);
  }, [queue]);
  if (!current) return null;

  return (
    <ApprovalDialog
      key={current.approval_id}
      request={current}
      onRespond={respond}
      pendingCount={queue.length}
      onRespondAll={respondAll}
      queueRisk={batchRisk(queue.map((item) => item.tool_name), queue.map((item) => item.input))}
    />
  );
}

type RollbackPayload = { ok: boolean; restored?: string[]; skipped?: string[]; warning?: { code: string; message: string }; message?: string };

/** Sends write_rollback and reports restored files, plus RBK-006 when human edits were kept. */
function RollbackButton(): ReactElement {
  const requestId = useChatStore((state) => Object.values(state.runsByRequestId).filter((run) => run.conversationId === state.activeId).at(-1)?.requestId
    ?? state.conversations.find((conversation) => conversation.id === state.activeId)?.messages.filter((message) => message.requestId).at(-1)?.requestId);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const rollback = () => {
    setBusy(true);
    setResult(null);
    const socket = new WebSocket(RUNTIME_WS_URL);
    const finish = (text: string) => { setResult(text); setBusy(false); socket.close(); };
    socket.onopen = () => socket.send(JSON.stringify({ type: 'write_rollback', request_id: requestId }));
    socket.onerror = () => finish('回退失败：无法连接后端。');
    socket.onmessage = (event) => {
      let message: RuntimeMessage;
      try { message = JSON.parse(String(event.data)) as RuntimeMessage; } catch { return; }
      if (message.type !== 'ROLLBACK_RESULT' || !message.payload) return;
      const payload = message.payload as unknown as RollbackPayload;
      if (!payload.ok) { finish(`回退失败：${payload.message ?? '未知错误'}`); return; }
      const parts = [`已回退 ${payload.restored?.length ?? 0} 个文件。`];
      if (payload.skipped?.length) parts.push(`${payload.warning?.code ?? 'RBK-006'}：以下文件由人工修改过，已保留：${payload.skipped.join('，')}`);
      finish(parts.join(' '));
    };
  };

  return (
    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
      <button type="button" onClick={rollback} disabled={busy}>{busy ? '回退中…' : '回退上一次写入'}</button>
      {result ? <span role="status">{result}</span> : null}
    </span>
  );
}




const LazySchedulesPanel = lazy(() => import('./schedules-panel').then((module) => ({ default: module.SchedulesPanel })));
const LazyTaskHistoryPanel = lazy(() => import('./task-history-panel').then((module) => ({ default: module.TaskHistoryPanel })));
const LazyKnowledgePanel = lazy(() => import('./knowledge-panel').then((module) => ({ default: module.KnowledgePanel })));
const LazyOrganizationCheckPanel = lazy(() => import('./organization-check-panel').then((module) => ({ default: module.OrganizationCheckPanel })));
function KnowledgePanelHost() {
  const model = useChatStore((state) => state.options.model);
  return <Suspense fallback={null}><LazyKnowledgePanel wsUrl={RUNTIME_WS_URL} model={model} /></Suspense>;
}
function UsagePanelHost(): ReactElement {
  const conversations = useChatStore((state) => state.conversations);
  return <UsagePanel conversations={conversations} />;
}

function TaskListHost({ onOpen }: { onOpen: (id: string) => void }): ReactElement {
  const conversations = useChatStore((state) => state.conversations);
  const activeId = useChatStore((state) => state.activeId);
  const pending = useChatStore((state) => viewedRun(state)?.pending ?? false);
  return <TaskList conversations={conversations} activeId={activeId} pending={pending} onOpen={onOpen} />;
}

function TerminalPanelHost(): ReactElement {
  const workspace = useChatStore((state) => state.options.workspace);
  return <TerminalBuffer workspace={workspace} getActiveRoot={activeWorkspaceRoot} />;
}

function FileManagerPanelHost(): ReactElement {
  const workspaceRoot = useWorkspaceStore((state) => state.roots[state.activeScreen] || undefined);
  return <FileManagerBuffer workspaceRoot={workspaceRoot} />;
}

function GitPanelHost(): ReactElement {
  const workspace = useChatStore((state) => state.options.workspace.trim());
  return workspace ? <GitPanel workspace={workspace} /> : <p className="git-empty">请先在对话中选择项目文件夹。</p>;
}

function MemoryPanelHost(): ReactElement {
  const workspaceRoot = useWorkspaceStore((state) => state.roots[state.activeScreen] || undefined);
  return <MemoryBuffer workspaceRoot={workspaceRoot} />;
}

function applySavedDefaultModel(model: string): void {
  const chat = useChatStore.getState();
  if (chat.options.model === readStoredDefaultModel()) chat.setOption('model', model);
}

const panelComponents = {
  chat: ChatPanel, debug: DebugConsole, settings: () => <SettingsBuffer onDefaultModelSaved={applySavedDefaultModel} />, schedules: () => <Suspense fallback={null}><LazySchedulesPanel wsUrl={RUNTIME_WS_URL} /></Suspense>, browser: BrowserBuffer, terminal: TerminalPanelHost, files: FileManagerPanelHost, skills: SkillsBuffer, memory: MemoryPanelHost, docs: DocsCenter, diff: DiffPanel, git: GitPanelHost, usage: UsagePanelHost, process: ProcessPanel,
  'task-history': () => <Suspense fallback={null}><LazyTaskHistoryPanel wsUrl={RUNTIME_WS_URL} /></Suspense>,
  knowledge: KnowledgePanelHost,
  'organization-check': () => <Suspense fallback={null}><LazyOrganizationCheckPanel wsUrl={RUNTIME_WS_URL} /></Suspense>,
  // Let Dockview restore legacy layouts before loadLayout discards their old buffer panels.
  blank: () => null,
};

function GroupHeaderActions({ api, containerApi, group }: IDockviewHeaderActionsProps): ReactElement {
  const [maximized, setMaximized] = useState(() => api.isMaximized());
  const anchor = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    setMaximized(api.isMaximized());
    const subscription = containerApi.onDidMaximizedGroupChange(() => setMaximized(api.isMaximized()));
    return () => subscription.dispose();
  }, [api, containerApi]);
  useEffect(() => {
    const header = anchor.current?.closest<HTMLElement>('.dv-tabs-and-actions-container');
    if (!header) return;
    const onDoubleClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest('.dv-tab, button')) return;
      if (group.model.location.type !== 'grid') return;
      if (api.isMaximized()) api.exitMaximized();
      else api.maximize();
    };
    header.addEventListener('dblclick', onDoubleClick);
    return () => header.removeEventListener('dblclick', onDoubleClick);
  }, [api, group]);
  if (group.model.location.type === 'floating') {
    const close = () => group.panels.forEach((panel) => containerApi.removePanel(panel));
    return <span ref={anchor} style={{ display: 'contents' }}><button type="button" className="floating-close" onClick={close} aria-label="关闭窗口" title="关闭">×</button></span>;
  }
  const toggle = () => (maximized ? api.exitMaximized() : api.maximize());
  return <span ref={anchor} style={{ display: 'contents' }}>{(group.model.location.type === 'grid' || maximized) && <button type="button" className="group-maximize" onClick={toggle} aria-label={maximized ? '还原窗口' : '最大化窗口'} title={maximized ? '还原' : '最大化'}>{maximized ? '❐' : '□'}</button>}</span>;
}

function buildDefaultLayout(api: DockviewApi): void {
  const group = api.addGroup({ id: 'main', direction: 'within' });
  api.addPanel({ id: 'chat', component: 'chat', title: PANEL_TITLES.chat, position: { referenceGroup: group } });
  api.addPanel({ id: 'debug', component: 'debug', title: '调试控制台', position: { referencePanel: 'chat', direction: 'right' } });
}

function addBufferPanel(api: DockviewApi, id: string, kind: PanelKind): void {
  const offset = api.panels.filter((panel) => panel.id.startsWith('buffer-')).length * 28;
  api.addPanel({ id, component: kind, title: PANEL_TITLES[kind] });
  const panel = api.getPanel(id);
  if (!panel) return;
  const host = document.querySelector('.dockview-host')?.getBoundingClientRect();
  const areaWidth = Math.min(host?.width || window.innerWidth, window.innerWidth - (host?.left ?? 0));
  const areaHeight = Math.min(host?.height || window.innerHeight, window.innerHeight - (host?.top ?? 0));
  const size = kind === 'docs'
    ? { width: Math.min(1100, Math.max(280, areaWidth - 16)), height: Math.min(820, Math.max(260, areaHeight - 16)) }
    : { width: 520, height: 380 };
  const x = Math.max(0, Math.min(160 + offset, areaWidth - size.width - 8));
  const y = Math.max(0, Math.min(120 + offset, areaHeight - size.height - 8));
  api.addFloatingGroup(panel, { x, y, ...size });
}

function App(): ReactElement {
  const screens = useWorkspaceStore((state) => state.screens);
  const activeScreen = useWorkspaceStore((state) => state.activeScreen);
  const buffers = useWorkspaceStore((state) => state.buffers);
  const activeBuffers = buffers.filter((buffer) => buffer.workspaceId === activeScreen);
  const roots = useWorkspaceStore((state) => state.roots);
  const activeRoot = roots[activeScreen] ?? '';
  const setSerializedLayout = useWorkspaceStore((state) => state.setSerializedLayout);
  const setActiveScreen = useWorkspaceStore((state) => state.setActiveScreen);
  const addScreen = useWorkspaceStore((state) => state.addScreen);
  const resetLayout = useWorkspaceStore((state) => state.resetLayout);
  const addBuffer = useWorkspaceStore((state) => state.addBuffer);
  const removeBuffer = useWorkspaceStore((state) => state.removeBuffer);
  const clearBuffers = useWorkspaceStore((state) => state.clearBuffers);
  const removeScreen = useWorkspaceStore((state) => state.removeScreen);
  const [api, setApi] = useState<DockviewApi | null>(null);
  const [screenDraft, setScreenDraft] = useState('');
  const hotEdgeSidebar = usePreferences((state) => state.values.hotEdgeSidebar);
  const layoutMode = usePreferences((state) => state.values.layoutMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const [runtimeConnected, setRuntimeConnected] = useState(false);
  useEffect(() => runtimeSocketFor(RUNTIME_WS_URL).onStatus(setRuntimeConnected), []);
  const menuHideTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setMenuOpen(false);
    if (!hotEdgeSidebar) return;
    const onMove = (event: PointerEvent): void => {
      if (event.clientY <= HOT_EDGE_PX) {
        window.clearTimeout(menuHideTimer.current);
        setMenuOpen(true);
      } else if (!(event.target as Element | null)?.closest?.('.topbar, .menu-toggle')) {
        scheduleHideMenu();
      }
    };
    const onLeaveWindow = (event: MouseEvent): void => {
      if (!event.relatedTarget) scheduleHideMenu();
    };
    window.addEventListener('pointermove', onMove);
    document.addEventListener('mouseout', onLeaveWindow);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('mouseout', onLeaveWindow);
      window.clearTimeout(menuHideTimer.current);
    };
  }, [hotEdgeSidebar]);
  const scheduleHideMenu = (): void => {
    if (!hotEdgeSidebar) return;
    window.clearTimeout(menuHideTimer.current);
    menuHideTimer.current = window.setTimeout(() => setMenuOpen(false), HOT_EDGE_HIDE_DELAY_MS);
  };
  const keepMenuOpen = (): void => window.clearTimeout(menuHideTimer.current);
  const toggleMenu = (): void => {
    window.clearTimeout(menuHideTimer.current);
    setMenuOpen((open) => !open);
  };
  const runMenuItem = (kind: PanelKind): void => {
    openBuffer(kind);
    if (hotEdgeSidebar) setMenuOpen(false);
  };

  const openBuffer = (kind: PanelKind) => {
    if (!api) return;
    if (SINGLETON_PANEL_KINDS.has(kind)) {
      const screen = useWorkspaceStore.getState().activeScreen;
      const existing = useWorkspaceStore.getState().buffers.find((buffer) => buffer.kind === kind && buffer.workspaceId === screen);
      const existingPanel = existing ? api.panels.find((item) => item.id === existing.id) : undefined;
      if (existingPanel) {
        existingPanel.api.setActive();
        return;
      }
    }
    const id = addBuffer(kind, useWorkspaceStore.getState().activeScreen);
    addBufferPanel(api, id, kind);
  };

  useEffect(() => {
    openBufferFromPanel = openBuffer;
    setOpenPanelHandler(openBuffer);
    openChatFromPanel = () => {
      const state = useWorkspaceStore.getState();
      const chatBuffer = state.buffers.find((buffer) => buffer.kind === 'chat' && buffer.workspaceId === state.activeScreen);
      const panel = api?.panels.find((item) => item.id === 'chat' || item.id === chatBuffer?.id);
      if (panel) panel.api.setActive();
      else openBuffer('chat');
    };
  });

  useEffect(() => {
    applyPreferenceTheme(usePreferences.getState().values);
    return usePreferences.subscribe((state) => applyPreferenceTheme(state.values));
  }, []);

  const runShortcut = (action: ShortcutAction): void => {
    switch (action) {
      case 'newChat':
        if (!api) return;
        openBuffer('chat');
        useChatStore.getState().newConversation();
        return;
      case 'focusChatInput':
        document.querySelector<HTMLTextAreaElement>('.chat-main textarea')?.focus();
        return;
      case 'toggleMenu':
        toggleMenu();
        return;
      case 'openSettings':
        if (api) openBuffer('settings');
        return;
      case 'openDocs':
        if (api) openBuffer('docs');
        return;
    }
  };
  const shortcutRef = useRef(runShortcut);
  shortcutRef.current = runShortcut;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = shortcutFromEvent(event);
      if (!action) return;
      event.preventDefault();
      shortcutRef.current(action);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Suppress removal bookkeeping while the layout is rebuilt.
  const loadingRef = useRef(false);

  // Only buffers owned by the given workspace are added to the dockview layout.
  const loadLayout = (target: DockviewApi, layout: unknown, workspaceId: string) => {
    loadingRef.current = true;
    target.clear();
    let restored = false;
    if (layout) {
      try { target.fromJSON(layout as Parameters<DockviewApi['fromJSON']>[0]); restored = true; } catch { target.clear(); }
    }
    if (!restored) buildDefaultLayout(target);
    let removedLegacyPanel = false;
    for (const panel of target.panels.slice()) {
      const retired = panel.view.contentComponent === 'blank';
      if (retired || panel.id.startsWith('buffer-')) target.removePanel(panel);
      if (retired) removedLegacyPanel = true;
    }
    useWorkspaceStore.getState().buffers
      .filter((buffer) => buffer.workspaceId === workspaceId)
      .forEach((buffer) => addBufferPanel(target, buffer.id, buffer.kind));
    if (removedLegacyPanel) setSerializedLayout(target.toJSON());
    loadingRef.current = false;
  };

  const onReady = (event: DockviewReadyEvent) => {
    setApi(event.api);
    const state = useWorkspaceStore.getState();
    loadLayout(event.api, state.screens[state.activeScreen], state.activeScreen);
    event.api.onDidLayoutChange(() => { if (!loadingRef.current) setSerializedLayout(event.api.toJSON()); });
    event.api.onDidRemovePanel((panel) => { if (!loadingRef.current && panel.id.startsWith('buffer-')) removeBuffer(panel.id); });
  };

  const switchScreen = (name: string) => {
    if (!api || name === activeScreen) return;
    setActiveScreen(name);
    loadLayout(api, useWorkspaceStore.getState().screens[name], name);
  };

  const onResetLayout = () => {
    if (!api) return;
    activeBuffers.forEach((buffer) => { const panel = api.getPanel(buffer.id); if (panel) api.removePanel(panel); });
    clearBuffers(activeScreen);
    resetLayout();
    loadLayout(api, null, activeScreen);
  };

  const onCreateScreen = async () => {
    const name = screenDraft.trim();
    if (!api || !name || screens[name] !== undefined) return;
    let root = '';
    try {
      const result = await requestWorkspace({ type: 'folder_pick', initialPath: activeRoot });
      root = typeof result.path === 'string' ? result.path : '';
    } catch {
      root = '';
    }
    if (!root) return;
    const existing = Object.keys(roots).find((key) => roots[key] === root);
    if (existing) {
      setActiveScreen(existing);
      loadLayout(api, screens[existing] ?? null, existing);
      setScreenDraft('');
      return;
    }
    addScreen(name, root);
    loadLayout(api, null, name);
    setScreenDraft('');
  };

  const onRemoveScreen = (name: string) => {
    if (name === DEFAULT_SCREEN || !window.confirm(`删除工作区「${name}」？其中的窗口也会一起关闭，此操作不可撤销。`)) return;
    const isActive = name === activeScreen;
    if (isActive && api) {
      activeBuffers.forEach((buffer) => { const panel = api.getPanel(buffer.id); if (panel) api.removePanel(panel); });
    }
    removeScreen(name);
    if (isActive && api) loadLayout(api, useWorkspaceStore.getState().screens[DEFAULT_SCREEN], DEFAULT_SCREEN);
  };

  const focusBuffer = (id: string) => api?.getPanel(id)?.api.setActive();

  const closeBuffer = (id: string) => {
    const panel = api?.getPanel(id);
    if (panel) api?.removePanel(panel);
    else removeBuffer(id);
  };

  const onClearBuffers = () => {
    if (!api) return;
    activeBuffers.forEach((buffer) => { const panel = api.getPanel(buffer.id); if (panel) api.removePanel(panel); });
    clearBuffers(activeScreen);
  };

  return <main className="app-shell">
    <ApprovalModal />
    <AskUserModal />
    <button type="button" className={`menu-toggle ${menuOpen ? 'open' : ''}`} aria-expanded={menuOpen} onClick={toggleMenu}>{menuOpen ? '收起菜单' : '菜单'}</button>
    <header className={`topbar ${menuOpen ? 'open' : 'collapsed'}`} onPointerEnter={keepMenuOpen} onPointerLeave={scheduleHideMenu} aria-hidden={!menuOpen}>
      <div className="brand"><img className="brand-mark" src="/favicon.svg" alt="" aria-hidden="true" /><span>HIERO</span></div>
      <nav className="screen-tabs" aria-label="工作区">
        {Object.keys(screens).map((name) => <span key={name} className={`screen-tab-wrap ${name === activeScreen ? 'active' : ''}`}>
          <button type="button" className={`screen-tab ${name === activeScreen ? 'active' : ''}`} onClick={() => switchScreen(name)}>{name}</button>
          {name !== DEFAULT_SCREEN && <button type="button" className="screen-tab-close" aria-label={`删除工作区 ${name}`} title="删除工作区" onClick={() => onRemoveScreen(name)}>×</button>}
        </span>)}
        <form className="screen-add" onSubmit={(event) => { event.preventDefault(); onCreateScreen(); }}><input value={screenDraft} onChange={(event) => setScreenDraft(event.target.value)} placeholder="新工作区" aria-label="新工作区名称" /></form>
      </nav>
      <nav className="topbar-menu" aria-label="快捷入口">
        {MENU_GROUPS_RESOLVED.map((group) => <section key={group.title} className="menu-group">
          <h3 className="menu-group-title">{group.title}</h3>
          {group.kinds.map((kind) => <button key={kind} type="button" className="menu-item" onClick={() => runMenuItem(kind)}>{PANEL_TITLES[kind]}</button>)}
        </section>)}
        <section className="menu-group">
          <h3 className="menu-group-title">布局</h3>
          <button type="button" className="menu-item" onClick={() => openBuffer('docs')}>文档</button>
          <button type="button" className="menu-item" onClick={onResetLayout}>重置布局</button>
        </section>
      </nav>
      <span className="topbar-meta"><span className={`live-pill ${runtimeConnected ? 'online' : 'offline'}`} role="status" aria-live="polite"><b /> {runtimeConnected ? '在线' : '离线'}</span></span>
    </header>
    <div className={`workspace-body ${layoutMode === 'tasks' ? 'layout-tasks' : ''}`}>
      {layoutMode === 'tasks' && <TaskListHost onOpen={(id) => { useChatStore.getState().selectConversation(id); openBuffer('chat'); }} />}
      <div className="workspace">
        <div className="dockview-host"><DockviewReact components={panelComponents} rightHeaderActionsComponent={GroupHeaderActions} onReady={onReady} className="dockview-theme-abyss" messages={DOCKVIEW_MESSAGES} /></div>
      </div>
    </div>
    <footer className="buffer-bar">
      <div className="buffer-list" aria-label="已打开的浮动窗口">
        {activeBuffers.map((buffer) => <span key={buffer.id} className="buffer-chip"><button type="button" onClick={() => focusBuffer(buffer.id)}>{PANEL_TITLES[buffer.kind]}</button><button type="button" className="buffer-close" onClick={() => closeBuffer(buffer.id)} aria-label={`关闭 ${PANEL_TITLES[buffer.kind]}`}>×</button></span>)}
      </div>
      {activeBuffers.length > 0 && <button type="button" className="buffer-clear" onClick={onClearBuffers}>关闭全部浮动窗口</button>}
      <SystemStatus />
    </footer>
  </main>;
}

export default App;
