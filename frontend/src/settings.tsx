import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import { resolveModelEndpoint, type ModelEndpointMode, type ModelProtocol } from '../../src/model-endpoint.js';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { RUNTIME_WS_URL } from './runtime-url';
import { buildCustomServer, describeServer, needsEnableConfirmation, type CustomServerInput, type McpServerDraft, type McpTransport } from './mcp-model';
import { THEME_PRESETS, THEME_VARIABLES, exportTheme, parseThemeFile, sanitizePalette, type ThemePalette } from './theme-model';

type Theme = 'dark' | 'light' | 'system';
type SendKey = 'enter' | 'mod-enter';

export interface PreferenceValues {
  theme: Theme;
  accentColor: string;
  sendKey: SendKey;
  autoScroll: boolean;
  fontSize: number;
  uiFontSize: number;
  bubbleWidth: number;
  compact: boolean;
  reduceMotion: boolean;
  wrapCode: boolean;
  backgroundImage: string;
  backgroundOpacity: number;
  panelOpacity: number;
  textColor: string;
  panelGradient: boolean;
  panelBlur: number;
  loaderStyle: LoaderStyle;
  panelAnimation: PanelAnimation;
  animationSpeed: number;
  scrollbarVisibility: ScrollbarVisibility;
  hotEdgeSidebar: boolean;
  layoutMode: LayoutMode;
  taskMeta: boolean;
  taskGroupMode: TaskGroupMode;
  themePreset: string;
  customPalette: ThemePalette;
  customCss: string;
}

type LoaderStyle = 'dots' | 'spinner' | 'pulse' | 'none';
type PanelAnimation = 'fade' | 'slide' | 'none';
type ScrollbarVisibility = 'always' | 'hover' | 'hidden';
export type LayoutMode = 'classic' | 'tasks';
export type TaskGroupMode = 'status' | 'time';

const DEFAULT_ACCENT = '#a5ec68';

interface PreferenceField {
  key: keyof PreferenceValues;
  domain: string;
  title: string;
  description: string;
  type: 'enum' | 'boolean' | 'number' | 'color' | 'text';
  options?: { value: string; label: string }[];
  minimum?: number;
  maximum?: number;
  default: PreferenceValues[keyof PreferenceValues];
  // Rarely-changed settings are folded under「展开高级设置」in their category.
  advanced?: boolean;
}

// Sidebar categories. Preference categories map to a schema domain; the rest are custom forms.
export type SettingsCategoryKey = 'appearance' | 'typography' | 'interaction' | 'motion' | 'subagent' | 'model' | 'mcp' | 'storage';
export const SETTINGS_CATEGORIES: { key: SettingsCategoryKey; label: string; domain?: string }[] = [
  { key: 'appearance', label: '外观', domain: '外观' },
  { key: 'typography', label: '排版', domain: '排版' },
  { key: 'interaction', label: '交互', domain: '交互' },
  { key: 'motion', label: '动效', domain: '动效' },
  { key: 'subagent', label: '子代理' },
  { key: 'model', label: '模型与网关' },
  { key: 'mcp', label: 'MCP 服务器' },
  { key: 'storage', label: '存储' },
];

// Declarative schema: the form is rendered from this list, so new settings only need a new entry.
export const PREFERENCE_SCHEMA: PreferenceField[] = [
  { key: 'theme', domain: '外观', title: '主题', description: '深色、浅色或跟随系统', type: 'enum', options: [{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }, { value: 'system', label: '跟随系统' }], default: 'system' },
  { key: 'accentColor', domain: '外观', title: '强调色', description: '按钮与高亮颜色', type: 'color', default: DEFAULT_ACCENT },
  { key: 'fontSize', domain: '排版', title: '聊天字号（px）', description: '聊天正文字号', type: 'number', minimum: 12, maximum: 20, default: 14 },
  { key: 'uiFontSize', domain: '排版', title: '界面字号（px）', description: '面板、侧栏等界面文字的基础字号', type: 'number', minimum: 11, maximum: 18, default: 13 },
  { key: 'bubbleWidth', domain: '排版', title: '消息最大宽度（%）', description: '聊天气泡占聊天区宽度的最大比例', type: 'number', minimum: 40, maximum: 100, default: 78, advanced: true },
  { key: 'compact', domain: '外观', title: '紧凑模式', description: '缩小消息之间的间距', type: 'boolean', default: false },
  { key: 'reduceMotion', domain: '外观', title: '减少动效', description: '关闭过渡动画', type: 'boolean', default: false, advanced: true },
  { key: 'sendKey', domain: '交互', title: '发送快捷键', description: 'Enter 发送，或 Ctrl/Cmd+Enter 发送', type: 'enum', options: [{ value: 'enter', label: 'Enter 发送' }, { value: 'mod-enter', label: 'Ctrl/Cmd+Enter 发送' }], default: 'enter' },
  { key: 'autoScroll', domain: '交互', title: '流式输出自动吸底', description: '回复生成时自动滚动到底部', type: 'boolean', default: true, advanced: true },
  { key: 'wrapCode', domain: '交互', title: '代码块自动换行', description: '长代码行换行显示，而不是横向滚动', type: 'boolean', default: false, advanced: true },
  { key: 'backgroundImage', domain: '外观', title: '背景图片', description: '图片地址（http(s):// 或 file 可访问的 URL），或上传本地图片；留空则不使用背景图', type: 'text', default: '' },
  { key: 'backgroundOpacity', domain: '外观', title: '背景透明度（%）', description: '背景图的不透明度，越小越淡', type: 'number', minimum: 5, maximum: 100, default: 35, advanced: true },
  { key: 'panelOpacity', domain: '外观', title: '面板不透明度（%）', description: '面板、标签栏、导航和底部栏的不透明度，调低后可透出背景图', type: 'number', minimum: 0, maximum: 100, default: 0, advanced: true },
  { key: 'textColor', domain: '外观', title: '文字颜色', description: '界面主要文字颜色，恢复默认请点击「重置」', type: 'color', default: '', advanced: true },
  { key: 'panelGradient', domain: '外观', title: '渐变透明', description: '面板背景从上到下渐变为透明（需要面板不透明度低于 100%）', type: 'boolean', default: false, advanced: true },
  { key: 'panelBlur', domain: '外观', title: '高斯模糊强度（px）', description: '面板背景的模糊半径，0 表示关闭', type: 'number', minimum: 0, maximum: 40, default: 18, advanced: true },
  { key: 'loaderStyle', domain: '动效', title: '加载动画', description: '流式生成中「思考中」的指示器样式', type: 'enum', options: [{ value: 'dots', label: '三点跳动' }, { value: 'spinner', label: '旋转圈' }, { value: 'pulse', label: '脉冲条' }, { value: 'none', label: '无' }], default: 'dots' },
  { key: 'panelAnimation', domain: '动效', title: '面板动画', description: '面板展开、收起与切换时的过渡效果', type: 'enum', options: [{ value: 'fade', label: '淡入淡出' }, { value: 'slide', label: '滑动' }, { value: 'none', label: '无' }], default: 'fade', advanced: true },
  { key: 'animationSpeed', domain: '动效', title: '动画速率（倍率）', description: '1 为默认，大于 1 更快，小于 1 更慢；0 表示关闭动画', type: 'number', minimum: 0, maximum: 3, default: 1, advanced: true },
  { key: 'scrollbarVisibility', domain: '交互', title: '滚动条显示', description: '始终显示、鼠标悬停时显示，或隐藏（仍可滚动）', type: 'enum', options: [{ value: 'always', label: '始终显示' }, { value: 'hover', label: '悬停时显示' }, { value: 'hidden', label: '隐藏' }], default: 'hover' },
  { key: 'hotEdgeSidebar', domain: '交互', title: '热边：鼠标靠近顶边展开顶部菜单', description: '鼠标移到窗口顶边时自动下滑展开顶部菜单，离开后收起；关闭后仅可通过按钮或快捷键切换', type: 'boolean', default: true, advanced: true },
  { key: 'layoutMode', domain: '交互', title: '界面布局', description: '经典：以聊天为中心；任务列表：左侧按状态列出任务。两者使用同一份数据，可随时切换', type: 'enum', options: [{ value: 'classic', label: '经典（聊天为中心）' }, { value: 'tasks', label: '任务列表' }], default: 'classic' },
  { key: 'taskMeta', domain: '交互', title: '任务列表显示时间与消息数', description: '在任务列表每项下方显示最后更新时间和消息条数', type: 'boolean', default: false },
  { key: 'taskGroupMode', domain: '交互', title: '任务列表分组方式', description: '按状态：运行中 / 待处理 / 已完成；按时间：今天 / 近 7 天 / 更早', type: 'enum', options: [{ value: 'status', label: '按状态' }, { value: 'time', label: '按时间' }], default: 'status' },
  { key: 'themePreset', domain: '外观', title: '配色预设', description: '内置配色方案，选择后可在「自定义配色」中继续微调', type: 'enum', options: THEME_PRESETS.map((preset) => ({ value: preset.id, label: preset.name })), default: 'default-dark' },
  { key: 'customPalette', domain: '外观', title: '自定义配色', description: '覆盖预设的颜色变量，留空项使用预设值；支持导入/导出 JSON 主题', type: 'text', default: {}, advanced: true },
  { key: 'customCss', domain: '外观', title: '自定义 CSS', description: '全局样式覆盖，作用于整个界面，请谨慎使用', type: 'text', default: '', advanced: true },
  ];

const DEFAULT_PREFERENCES = Object.fromEntries(PREFERENCE_SCHEMA.map((field) => [field.key, field.default])) as unknown as PreferenceValues;

interface PreferenceState {
  values: PreferenceValues;
  update: (key: keyof PreferenceValues, value: PreferenceValues[keyof PreferenceValues]) => void;
  reset: () => void;
}

export const usePreferences = create<PreferenceState>()(persist((set) => ({
  values: DEFAULT_PREFERENCES,
  update: (key, value) => set((state) => ({ values: { ...state.values, [key]: value } })),
  reset: () => set({ values: DEFAULT_PREFERENCES }),
}), {
  name: 'hiero-preferences',
  version: 1,
  merge: (persisted, current) => {
    const saved = (persisted as Partial<PreferenceState> | undefined)?.values;
    return { ...current, values: { ...DEFAULT_PREFERENCES, ...saved } };
  },
}));

export interface SubagentPreferences {
  enabled: boolean;
  maxTurns: number;
  resultLimit: number;
  maxConcurrent: number;
  maxPerChat: number;
  /** Main-chat tool rounds; -1 means unlimited. Reaching a finite limit returns an incomplete checkpoint. */
  chatToolRounds: number;
}

export const SUBAGENT_DEFAULTS: SubagentPreferences = { enabled: true, maxTurns: 4, resultLimit: 4000, maxConcurrent: -1, maxPerChat: -1, chatToolRounds: -1 };

interface SubagentState {
  values: SubagentPreferences;
  update: <K extends keyof SubagentPreferences>(key: K, value: SubagentPreferences[K]) => void;
  reset: () => void;
}

export const useSubagentPreferences = create<SubagentState>()(persist((set) => ({
  values: SUBAGENT_DEFAULTS,
  update: (key, value) => set((state) => ({ values: { ...state.values, [key]: value } })),
  reset: () => set({ values: SUBAGENT_DEFAULTS }),
}), {
  name: 'hiero-subagent',
  version: 2,
  migrate: (persisted, version) => {
    const saved = (persisted as Partial<SubagentState> | undefined)?.values;
    if (version !== 1 || !saved) return persisted;
    return { values: {
      ...saved,
      maxConcurrent: saved.maxConcurrent === 2 ? SUBAGENT_DEFAULTS.maxConcurrent : saved.maxConcurrent,
      maxPerChat: saved.maxPerChat === 6 ? SUBAGENT_DEFAULTS.maxPerChat : saved.maxPerChat,
    } };
  },
  merge: (persisted, current) => {
    const saved = (persisted as Partial<SubagentState> | undefined)?.values;
    return { ...current, values: { ...SUBAGENT_DEFAULTS, ...saved } };
  },
}));

export type NonGitPolicyValue = 'fallback' | 'init' | 'ask';

export type ToolCategoryId = 'read' | 'write' | 'execute' | 'network';
export type CategoryRuleValue = 'auto' | 'ask';
export type CategoryRulesValue = Record<ToolCategoryId, CategoryRuleValue>;

export const TOOL_CATEGORY_TEXT: Record<ToolCategoryId, string> = {
  read: '读取（读文件、列目录、回忆记忆）',
  write: '写入（修改工作区文件、记忆写入）',
  execute: '执行（浏览器点击、输入等外部操作）',
  network: '网络（搜索、抓取网页）',
};

export const DEFAULT_CATEGORY_RULES: CategoryRulesValue = { read: 'auto', write: 'ask', execute: 'ask', network: 'ask' };
export const TOOL_CATEGORY_IDS: ToolCategoryId[] = ['read', 'write', 'execute', 'network'];

interface WorkspacePreferences {
  nonGitPolicy: NonGitPolicyValue;
  setNonGitPolicy: (value: NonGitPolicyValue) => void;
  categoryRules: CategoryRulesValue;
  setCategoryRule: (category: ToolCategoryId, value: CategoryRuleValue) => void;
}

export const useWorkspacePreferences = create<WorkspacePreferences>()(persist((set) => ({
  nonGitPolicy: 'init',
  setNonGitPolicy: (value) => set({ nonGitPolicy: value }),
  categoryRules: DEFAULT_CATEGORY_RULES,
  setCategoryRule: (category, value) => set((state) => ({ categoryRules: { ...state.categoryRules, [category]: value } })),
}), { name: 'hiero-workspace', version: 1 }));

export const TASK_MODEL_KIND_ORDER = ['chat', 'planning', 'execution', 'subagent', 'compaction'] as const;
export type TaskModelKindId = (typeof TASK_MODEL_KIND_ORDER)[number];
export const TASK_MODEL_KIND_TEXT: Record<TaskModelKindId, string> = {
  chat: '对话回复（聊天里的模型选择优先）',
  planning: '任务规划',
  execution: '工具执行 / 编码',
  subagent: '只读调研子任务',
  compaction: '上下文压缩',
};

export interface ModelSettings {
  endpoint: string;
  endpoint_mode?: ModelEndpointMode;
  protocol?: ModelProtocol;
  model: string;
  token_count: number;
  task_models?: Partial<Record<TaskModelKindId, string>>;
  model_candidates?: string[];
  providers?: Array<{ name: string; endpoint: string; protocol: ModelProtocol; model_count: number }>;
}

const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  openai: 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Google Gemini generateContent',
};

export function applyPreferenceTheme(values: PreferenceValues): void {
  const root = document.documentElement;
  const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches ?? false;
  const resolved = values.theme === 'system' ? (prefersLight ? 'light' : 'dark') : values.theme;
  root.dataset.theme = resolved;
  if (resolved === 'light' && values.accentColor === DEFAULT_ACCENT) root.style.removeProperty('--accent');
  else root.style.setProperty('--accent', values.accentColor);
  root.style.setProperty('--chat-font-size', `${values.fontSize}px`);
  root.style.setProperty('--ui-font-size', `${values.uiFontSize}px`);
  root.style.setProperty('--bubble-max-width', `${values.bubbleWidth}%`);
  root.style.setProperty('--message-gap', values.compact ? '6px' : '12px');
  root.style.setProperty('--code-white-space', values.wrapCode ? 'pre-wrap' : 'pre');
  root.style.setProperty('--background-image', values.backgroundImage ? `url("${values.backgroundImage.replace(/["\\]/g, '')}")` : 'none');
  root.style.setProperty('--background-opacity', String(values.backgroundOpacity / 100));
  root.style.setProperty('--panel-opacity', String(values.panelOpacity / 100));
  if (values.textColor) {
    root.style.setProperty('--text-strong', values.textColor);
    root.style.setProperty('--text', values.textColor);
    root.style.setProperty('--text-muted', `color-mix(in srgb, ${values.textColor} 65%, transparent)`);
  } else {
    root.style.removeProperty('--text-strong');
    root.style.removeProperty('--text');
    root.style.removeProperty('--text-muted');
  }
  root.style.setProperty('--panel-blur', `${values.panelBlur}px`);
  root.style.setProperty('--panel-gradient-mask', values.panelGradient ? 'linear-gradient(to bottom, #000 0%, transparent 100%)' : 'none');
  root.style.setProperty('--anim-speed', String(values.animationSpeed));
  root.dataset.motion = values.reduceMotion || values.animationSpeed === 0 ? 'reduce' : 'full';
  root.dataset.loader = values.loaderStyle;
  root.dataset.panelAnim = values.panelAnimation;
  root.dataset.scrollbar = values.scrollbarVisibility;
  root.dataset.hotEdge = values.hotEdgeSidebar ? 'on' : 'off';
  applyThemePalette(root, values);
  applyCustomCss(values.customCss);
}

// Clears every theme variable first so switching presets never leaves stale colors behind.
function applyThemePalette(root: HTMLElement, values: PreferenceValues): void {
  const preset = THEME_PRESETS.find((item) => item.id === values.themePreset) ?? THEME_PRESETS[0];
  const merged = { ...preset.palette, ...sanitizePalette(values.customPalette) };
  // --accent is owned by the accentColor setting, so only the preset's accent is used as a fallback.
  for (const name of THEME_VARIABLES) {
    if (name !== '--accent') root.style.removeProperty(name);
  }
  for (const [name, value] of Object.entries(merged)) {
    if (name === '--accent' && values.accentColor !== DEFAULT_ACCENT) continue;
    root.style.setProperty(name, value);
  }
}

const CUSTOM_CSS_STYLE_ID = 'hiero-custom-css';

function applyCustomCss(css: string): void {
  let style = document.getElementById(CUSTOM_CSS_STYLE_ID) as HTMLStyleElement | null;
  if (!css.trim()) {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement('style');
    style.id = CUSTOM_CSS_STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = css;
}

const BACKGROUND_ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const BACKGROUND_MAX_SIDE = 1920;
// localStorage 配额约 5MB，留出余量。
const BACKGROUND_MAX_DATA_URL_LENGTH = 3_000_000;

async function imageFileToDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, BACKGROUND_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('浏览器不支持图片处理');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (dataUrl.length > BACKGROUND_MAX_DATA_URL_LENGTH) throw new Error('图片过大，请换一张分辨率或体积更小的图片');
    return dataUrl;
  } finally {
    bitmap.close();
  }
}

function BackgroundImageControl({ value, onChange }: { value: string; onChange: (value: string) => void }): ReactElement {
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const uploaded = value.startsWith('data:');

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!BACKGROUND_ACCEPTED_TYPES.includes(file.type)) {
      setError('仅支持 PNG、JPEG、WebP、GIF 图片');
      return;
    }
    try {
      onChange(await imageFileToDataUrl(file));
      setError('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '图片处理失败');
    }
  };

  return <div className="settings-background-control">
    <input type="text" value={uploaded ? '' : value} readOnly={uploaded} placeholder={uploaded ? '已上传本地图片' : 'https://...'} onChange={(event) => onChange(event.target.value)} aria-label="背景图片" />
    <button type="button" className="ghost-button" onClick={() => fileInput.current?.click()}>上传图片</button>
    {value && <button type="button" className="ghost-button" onClick={() => onChange('')}>清除</button>}
    <input ref={fileInput} type="file" accept={BACKGROUND_ACCEPTED_TYPES.join(',')} hidden onChange={handleFile} aria-label="选择背景图片文件" />
    {error && <small className="settings-background-error" role="alert">{error}</small>}
  </div>;
}

const THEME_VARIABLE_LABELS: Record<(typeof THEME_VARIABLES)[number], string> = {
  '--bg': '页面背景',
  '--input-bg': '输入框背景',
  '--surface': '面板背景',
  '--surface-2': '次级面板',
  '--surface-3': '悬停/选中背景',
  '--border': '边框',
  '--text-strong': '标题文字',
  '--text': '正文文字',
  '--text-muted': '次要文字',
  '--accent': '强调色（同「强调色」设置）',
  '--accent-text': '强调文字',
  '--accent-contrast': '强调色上的文字',
  '--option-bg': '下拉选项背景',
  '--option-text': '下拉选项文字',
};

function ThemePaletteControl({ palette, onChange }: { palette: ThemePalette; onChange: (value: ThemePalette) => void }): ReactElement {
  const fileInput = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');

  const setVariable = (name: (typeof THEME_VARIABLES)[number], color: string) => onChange({ ...palette, [name]: color });
  const clearVariable = (name: (typeof THEME_VARIABLES)[number]) => {
    const next = { ...palette };
    delete next[name];
    onChange(next);
  };

  const exportCurrent = () => {
    const blob = new Blob([exportTheme('自定义主题', palette)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'hiero-theme.json';
    anchor.click();
    URL.revokeObjectURL(url);
    setMessage('已导出');
  };

  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const parsed = parseThemeFile(await file.text());
    if (!parsed) {
      setMessage('文件不是有效的 Hiero 主题（需要 format: hiero-theme 且包含合法颜色）');
      return;
    }
    onChange(parsed.palette);
    setMessage(`已导入「${parsed.name}」`);
  };

  return <div className="settings-palette-control">
    <div className="settings-palette-grid">
      {THEME_VARIABLES.map((name) => <label key={name} className="settings-palette-item">
        <input type="color" value={palette[name] ?? '#808080'} onChange={(event) => setVariable(name, event.target.value)} aria-label={THEME_VARIABLE_LABELS[name]} />
        <span>{THEME_VARIABLE_LABELS[name]}</span>
        {palette[name] && <button type="button" className="ghost-button" onClick={() => clearVariable(name)}>还原</button>}
      </label>)}
    </div>
    <div className="settings-palette-actions">
      <button type="button" className="ghost-button" onClick={() => fileInput.current?.click()}>导入主题</button>
      <button type="button" className="ghost-button" onClick={exportCurrent}>导出主题</button>
      {Object.keys(palette).length > 0 && <button type="button" className="ghost-button" onClick={() => onChange({})}>清空自定义配色</button>}
      <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={importFile} aria-label="选择主题文件" />
    </div>
    {message && <small role="status">{message}</small>}
  </div>;
}

function PreferenceControl({ field, value, onChange }: { field: PreferenceField; value: PreferenceValues[keyof PreferenceValues]; onChange: (value: PreferenceValues[keyof PreferenceValues]) => void }): ReactElement {
  if (field.type === 'boolean') {
    return <label className="settings-switch">
      <input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} aria-label={field.title} />
      <span className="settings-switch-track" aria-hidden="true" />
    </label>;
  }
  if (field.type === 'enum') {
    return <select value={String(value)} onChange={(event) => onChange(event.target.value)} aria-label={field.title}>
      {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>;
  }
  if (field.key === 'textColor') {
    return <span className="settings-text-color-control">
      <input type="color" value={String(value) || '#d4d7de'} onChange={(event) => onChange(event.target.value)} aria-label={field.title} />
      <button type="button" disabled={!value} onClick={() => onChange('')}>重置</button>
    </span>;
  }
  if (field.type === 'color') {
    return <input type="color" value={String(value)} onChange={(event) => onChange(event.target.value)} aria-label={field.title} />;
  }
  if (field.key === 'backgroundImage') {
    return <BackgroundImageControl value={String(value)} onChange={onChange} />;
  }
  if (field.key === 'customPalette') {
    return <ThemePaletteControl palette={(value as ThemePalette) ?? {}} onChange={onChange} />;
  }
  if (field.key === 'customCss') {
    return <textarea className="settings-custom-css" value={String(value)} spellCheck={false} placeholder={'例如：\n.chat-main { letter-spacing: 0.01em; }'} onChange={(event) => onChange(event.target.value)} aria-label={field.title} />;
  }
  if (field.type === 'text') {
    return <input type="text" value={String(value)} placeholder="https://..." onChange={(event) => onChange(event.target.value)} aria-label={field.title} />;
  }
  return <input type="number" value={Number(value)} min={field.minimum} max={field.maximum} onChange={(event) => onChange(Number(event.target.value))} aria-label={field.title} />;
}

export type ModelListState = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; models: string[] } | { status: 'error'; message: string };

export type ModelCatalogQuery = { endpoint: string; endpoint_mode: ModelEndpointMode; tokens: string; protocol: ModelProtocol };
export type ModelSettingsDraft = ModelCatalogQuery & { model: string; task_models: Partial<Record<TaskModelKindId, string>> };

export function ModelGatewayForm({ modelSettings, saveState, onSave, modelList, onFetchModels }: { modelSettings: ModelSettings | null; saveState: SaveState; onSave: (input: ModelSettingsDraft) => void; modelList: ModelListState; onFetchModels: (input: ModelCatalogQuery) => void }): ReactElement {
  const [endpoint, setEndpoint] = useState('');
  const [endpointMode, setEndpointMode] = useState<ModelEndpointMode>('base');
  const [protocol, setProtocol] = useState<ModelProtocol>('openai');
  const [model, setModel] = useState('');
  const [tokens, setTokens] = useState('');
  const [taskModels, setTaskModels] = useState<Partial<Record<TaskModelKindId, string>>>({});
  const [dirty, setDirty] = useState(false);
  const [catalogCurrent, setCatalogCurrent] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const candidates = modelSettings?.model_candidates ?? [];
  const saving = saveState.status === 'saving';
  const catalog = catalogCurrent ? modelList : null;
  const query = modelQuery.trim().toLowerCase();
  const visibleModels = catalog?.status === 'ready' ? [...new Set(catalog.models)].filter((id) => id.toLowerCase().includes(query)) : [];
  const providers = modelSettings?.providers ?? [];
  const supportsEndpointModes = modelSettings?.endpoint_mode !== undefined;
  const canFetchCatalog = supportsEndpointModes && endpointMode === 'base' && (protocol === 'openai' || protocol === 'openai-responses');
  const geminiBase = protocol === 'gemini' && endpointMode === 'base';
  const geminiModel = model.trim();
  const previewModel = geminiModel && geminiModel !== 'auto' ? geminiModel : '{model}';
  const preview = useMemo(() => {
    const input = endpoint.trim() || modelSettings?.endpoint || '';
    try {
      const url = resolveModelEndpoint(input, protocol, endpointMode, { model: previewModel, stream: false });
      const streamUrl = geminiBase ? resolveModelEndpoint(input, protocol, endpointMode, { model: previewModel, stream: true }) : '';
      return { url, streamUrl };
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : String(cause) };
    }
  }, [endpoint, modelSettings?.endpoint, protocol, endpointMode, previewModel, geminiBase]);

  useEffect(() => {
    if (!modelSettings || dirty) return;
    setEndpoint(modelSettings.endpoint);
    setEndpointMode(modelSettings.endpoint_mode ?? 'base');
    setProtocol(modelSettings.protocol ?? 'openai');
    setModel(modelSettings.model);
    setTaskModels(modelSettings.task_models ?? {});
  }, [modelSettings, dirty]);

  useEffect(() => {
    if (saveState.status === 'saved') {
      setTokens('');
      setDirty(false);
      setCatalogCurrent(false);
    }
  }, [saveState]);

  const save = () => {
    if (!dirty || saving || preview.error || !supportsEndpointModes) return;
    onSave({ endpoint, endpoint_mode: endpointMode, protocol, model, tokens, task_models: taskModels });
  };
  const editConnection = <T,>(update: (value: T) => void, value: T) => {
    update(value);
    setDirty(true);
    setCatalogCurrent(false);
  };
  const chooseModel = (id: string) => { setModel(id); setDirty(true); };

  const statusText = saveState.status === 'saving'
    ? '正在保存…'
    : saveState.status === 'error' && dirty
        ? `保存失败：${saveState.message}`
        : dirty ? '有未保存的修改' : saveState.status === 'saved' ? '已保存，新请求使用新配置' : '当前配置已加载';

  return <form className="model-config" onSubmit={(event) => event.preventDefault()}>
    <dl className="model-config-overview">
      <div><dt>已保存的协议</dt><dd>{PROTOCOL_LABELS[modelSettings?.protocol ?? 'openai'] ?? modelSettings?.protocol}</dd></div>
      <div><dt>已保存的默认模型</dt><dd><code>{modelSettings?.model || '未设置'}</code></dd></div>
      <div><dt>已保存的密钥</dt><dd>{modelSettings?.token_count ?? 0} 个</dd></div>
    </dl>
    <fieldset className="model-config-fields" disabled={saving} aria-label="模型网关配置">
    <section className="model-config-block">
      <header><span>01</span><div><h4>网关连接</h4><p>配置默认请求使用的地址、协议和凭据。</p></div></header>
      <label className="model-config-field">
        <strong>地址模式</strong>
        <select value={endpointMode} onChange={(event) => editConnection(setEndpointMode, event.target.value === 'exact' ? 'exact' : 'base')}>
          <option value="base">基础地址 · 按协议补全</option>
          <option value="exact">完整端点 · 不拼接后缀</option>
        </select>
      </label>
      <label className="model-config-field">
        <strong>{endpointMode === 'exact' ? '完整端点' : '基础地址'}</strong>
        <input value={endpoint} onChange={(event) => editConnection(setEndpoint, event.target.value)} placeholder={endpointMode === 'exact' ? 'https://example.com/custom/inference' : 'https://example.com/v1'} spellCheck={false} />
        <small>地址留空沿用已保存的地址。不要在地址中放置密钥。</small>
      </label>
      <label className="model-config-field">
        <strong>接口协议</strong>
        <select value={protocol} onChange={(event) => {
          const value = event.target.value;
          if (value === 'openai' || value === 'openai-responses' || value === 'anthropic' || value === 'gemini') editConnection(setProtocol, value);
        }}>
          {Object.entries(PROTOCOL_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="model-config-field model-config-preview">
        <strong>请求地址预览（POST）</strong>
        {preview.error ? <small className="settings-save-error" role="status">{preview.error}</small> : preview.url ? <>
          <code>{preview.url}</code>
          {preview.streamUrl && <small>流式：<code>{preview.streamUrl}</code></small>}
        </> : <small>尚未设置请求地址。</small>}
        {geminiBase && preview.url && <small>预览按默认模型显示；任务路由可能使用不同模型。自动模式下，%7Bmodel%7D 是模型 ID 占位符。</small>}
        {protocol === 'gemini' && endpointMode === 'exact' && <small>普通和流式请求都使用此地址；不会自动切换操作或修改查询参数。是否支持流式由网关决定。</small>}
        {modelSettings && !supportsEndpointModes && <small className="settings-save-error">当前后端不支持新版地址设置，请重启后端后重新打开设置。</small>}
      </div>
      <label className="model-config-field">
            <strong>API 密钥</strong>
            <input type="password" value={tokens} onChange={(event) => editConnection(setTokens, event.target.value)} placeholder={modelSettings?.token_count ? '留空保留已保存的密钥' : '输入 API 密钥'} aria-label="API 密钥" autoComplete="off" />
            <small>多个密钥用逗号分隔。密钥保存在本地，不会回显。</small>
      </label>
      <details className="model-config-providers">
            <summary>其他提供商 · {providers.length} 个（只读）</summary>
            <p>在本地 <code>.env</code> 的 <code>HIERO_LLM_PROVIDERS</code> 中管理。</p>
            {providers.length === 0 ? <p>没有配置其他提供商。</p> : <ul>
              {providers.map((provider) => <li key={provider.name}>
                <strong>{provider.name}</strong><span>{PROTOCOL_LABELS[provider.protocol] ?? provider.protocol} · {provider.model_count} 个模型</span>
                <code>{provider.endpoint}</code>
              </li>)}
            </ul>}
      </details>
    </section>

    <section className="model-config-block">
      <header><span>02</span><div><h4>模型目录</h4><p>直接输入模型 ID，或从网关返回的目录中挑选。</p></div></header>
      <label className="model-config-field">
        <strong>默认模型</strong>
        <input value={model} onChange={(event) => chooseModel(event.target.value)} placeholder="auto" spellCheck={false} />
      </label>
      <div className="model-config-toolbar">
        <button type="button" className="ghost-button" disabled={!canFetchCatalog || !!preview.error || !preview.url || modelList.status === 'loading'} onClick={() => { setCatalogCurrent(true); setModelQuery(''); onFetchModels({ endpoint, endpoint_mode: endpointMode, tokens, protocol }); }}>
          {modelList.status === 'loading' ? '获取中…' : '获取模型目录'}
        </button>
        <small>{endpointMode === 'exact' || protocol === 'anthropic' || protocol === 'gemini' ? '此连接不推导 OpenAI 模型目录，请手动填写模型 ID。' : <>用连接草稿请求 <code>/models</code>。地址或密钥留空会沿用已保存的值；查询不会保存配置，也不验证推理是否可用。</>}</small>
      </div>
      {catalog?.status === 'error' && <p className="settings-save-status settings-save-error" role="status">获取失败：{catalog.message}</p>}
      {catalog?.status === 'ready' && (catalog.models.length === 0 ? <p role="status">网关未返回模型。</p> : <>
        <label className="model-config-field"><strong>筛选模型目录</strong><input type="search" value={modelQuery} onChange={(event) => setModelQuery(event.target.value)} placeholder="按模型 ID 搜索" /></label>
        <p role="status">{visibleModels.length ? `${visibleModels.length} 个匹配模型` : '没有匹配的模型。'}</p>
        {visibleModels.length > 0 && <ul className="model-config-catalog" aria-label="可用模型">
          {visibleModels.map((id) => <li key={id}><code>{id}</code><button type="button" className="ghost-button" disabled={id === model} onClick={() => chooseModel(id)} aria-label={`${id === model ? '已选' : '选择'} ${id}`}>{id === model ? '已选' : '选择'}</button></li>)}
        </ul>}
      </>)}
    </section>

    <section className="model-config-block">
      <header><span>03</span><div><h4>任务路由</h4><p>自动由运行时按任务挑选，也可以为每类任务指定模型。</p></div></header>
      {candidates.length === 0 && <p>当前后端没有返回候选模型，可暂时保留自动。</p>}
      <div className="model-config-routing">{TASK_MODEL_KIND_ORDER.map((kind) => <label className="model-config-field" key={kind}>
        <strong>{TASK_MODEL_KIND_TEXT[kind]}</strong>
        <select value={taskModels[kind] ?? ''} aria-label={TASK_MODEL_KIND_TEXT[kind]} onChange={(event) => { const value = event.target.value; setTaskModels((current) => ({ ...current, [kind]: value || undefined })); setDirty(true); }}>
          <option value="">自动</option>
          {taskModels[kind] && !candidates.includes(taskModels[kind]) && <option value={taskModels[kind]}>{taskModels[kind]}（已配置）</option>}
          {candidates.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>)}</div>
    </section>
    </fieldset>

    <footer className="model-config-footer">
      <span className={`settings-save-status settings-save-${saveState.status}`} role="status">{statusText}</span>
      <button type="button" className="ghost-button" disabled={!dirty || saving || !!preview.error || !supportsEndpointModes} onClick={save}>保存配置</button>
    </footer>
  </form>;
}

export type McpServerEntry =
  | { name: string; transport?: 'stdio'; command: string; args: string[]; cwd?: string; env?: Record<string, string>; enabled: boolean }
  | { name: string; transport: 'sse' | 'http'; url: string; headers?: Record<string, string>; enabled: boolean };
export type McpServerStatus = { name: string; connected: boolean; tool_count: number; error?: string };
export type McpConfigState = { servers: McpServerEntry[]; statuses: McpServerStatus[]; path: string };
export type McpSaveState = { status: 'idle' } | { status: 'saving' } | { status: 'saved' } | { status: 'error'; message: string };

const MCP_TEMPLATE = JSON.stringify({ servers: [{ name: 'filesystem', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], enabled: true }] }, null, 2);

// Presets are disabled by default. They read credentials from the runtime env, never from this file.
const MCP_PRESETS: Array<{ label: string; server: McpServerEntry }> = [
  { label: '文件系统', server: { name: 'filesystem', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], enabled: false } },
  { label: 'GitHub', server: { name: 'github', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' }, enabled: false } },
  { label: 'Postgres', server: { name: 'postgres', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', '${POSTGRES_URL}'], enabled: false } },
];

function parseDraftServers(text: string): { ok: true; servers: McpServerDraft[] } | { ok: false; message: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (cause) { return { ok: false, message: `JSON 格式错误：${cause instanceof Error ? cause.message : String(cause)}` }; }
  const servers = (parsed as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return { ok: false, message: '顶层需要 { "servers": [...] } 结构。' };
  return { ok: true, servers: servers as McpServerDraft[] };
}

export function McpServersForm({ config, saveState, onSave }: { config: McpConfigState | null; saveState: McpSaveState; onSave: (servers: McpServerEntry[]) => void }): ReactElement {
  const [servers, setServers] = useState<McpServerDraft[]>([]);
  const [text, setText] = useState('');
  const [textEdited, setTextEdited] = useState(false);
  const [parseError, setParseError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [formError, setFormError] = useState('');
  const [pendingEnable, setPendingEnable] = useState<number | null>(null);
  const [custom, setCustom] = useState<CustomServerInput>({ name: '', transport: 'stdio', command: '', args: '', url: '', secrets: '' });

  useEffect(() => {
    if (!config || dirty) return;
    const next = config.servers.length > 0 ? (config.servers as McpServerDraft[]) : (JSON.parse(MCP_TEMPLATE).servers as McpServerDraft[]);
    setServers(next);
    setText(JSON.stringify({ servers: next }, null, 2));
  }, [config, dirty]);

  // Enable/disable from the skills panel writes mcp.json directly, so a stale draft must not be saved back.
  useEffect(() => {
    if (!config) return;
    setServers((current) => current.map((server) => {
      const saved = config.servers.find((item) => item.name === server.name);
      return saved && saved.enabled !== server.enabled ? { ...server, enabled: saved.enabled } : server;
    }));
  }, [config]);

  const update = (next: McpServerDraft[]) => {
    setServers(next);
    setText(JSON.stringify({ servers: next }, null, 2));
    setDirty(true);
    setTextEdited(false);
    setParseError('');
  };

  const toggle = (index: number) => {
    const target = servers[index];
    if (!target) return;
    if (!target.enabled && needsEnableConfirmation(target)) { setPendingEnable(index); return; }
    update(servers.map((server, i) => (i === index ? { ...server, enabled: !server.enabled } : server)));
  };

  const confirmEnable = () => {
    if (pendingEnable === null) return;
    update(servers.map((server, i) => (i === pendingEnable ? { ...server, enabled: true } : server)));
    setPendingEnable(null);
  };

  const remove = (index: number) => update(servers.filter((_, i) => i !== index));

  const addPreset = (preset: McpServerEntry) => {
    if (servers.some((server) => server.name === preset.name)) return;
    update([...servers, preset as McpServerDraft]);
  };

  const addCustom = (event: FormEvent) => {
    event.preventDefault();
    const result = buildCustomServer(custom, servers.map((server) => server.name));
    if (!result.ok) { setFormError(result.message); return; }
    setFormError('');
    update([...servers, result.server]);
    setCustom({ name: '', transport: 'stdio', command: '', args: '', url: '', secrets: '' });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Hand-edited JSON wins over the list draft, so advanced edits are never silently dropped.
    if (textEdited) {
      const parsedText = parseDraftServers(text);
      if (!parsedText.ok) { setParseError(parsedText.message); return; }
      setServers(parsedText.servers);
      onSave(parsedText.servers as McpServerEntry[]);
    } else {
      onSave(servers as McpServerEntry[]);
    }
    setParseError('');
    setDirty(false);
    setTextEdited(false);
  };

  const statusByName = new Map((config?.statuses ?? []).map((status) => [status.name, status]));
  const statusText = saveState.status === 'saving' ? '保存并连接中…' : saveState.status === 'saved' ? '已保存' : saveState.status === 'error' ? saveState.message : '';
  const pending = pendingEnable !== null ? servers[pendingEnable] : undefined;

  return <form className="settings-mcp-form" onSubmit={submit}>
    <p className="settings-mcp-hint">支持 stdio（本地命令）以及 sse / http（远程 URL）。保存到 {config?.path ?? '.hiero/mcp.json'}。预设默认禁用；凭据请使用 ${'{'}环境变量名{'}'} 占位符，不要明文填写。</p>
    <div className="settings-mcp-presets" aria-label="MCP 预设">
      {MCP_PRESETS.map((preset) => <button type="button" key={preset.server.name} className="ghost-button" onClick={() => addPreset(preset.server)}>添加预设：{preset.label}</button>)}
    </div>

    {pending && <div className="settings-mcp-confirm" role="alertdialog" aria-label="确认启用 MCP 服务器">
      <p><strong>确认启用 {pending.name}？</strong></p>
      <p>{describeServer(pending)}。启用后 Hiero 会{pending.transport && pending.transport !== 'stdio' ? '把对话内容发送到该远程地址' : '在本机运行该命令'}，并把该服务器的工具提供给 Agent。请确认来源可信。</p>
      <div className="settings-form-actions">
        <button type="button" className="ghost-button" onClick={confirmEnable}>确认启用</button>
        <button type="button" className="ghost-button" onClick={() => setPendingEnable(null)}>取消</button>
      </div>
    </div>}

    <ul className="settings-mcp-list" aria-label="MCP 服务器列表">
      {servers.length === 0 && <li className="settings-mcp-empty">尚未配置服务器。</li>}
      {servers.map((server, index) => {
        const status = statusByName.get(server.name);
        return <li key={server.name} className="settings-mcp-item">
          <div>
            <strong>{server.name}</strong> <small>{server.transport ?? 'stdio'}</small>
            <div className="settings-mcp-desc">{describeServer(server)}</div>
            {status && server.enabled && <div className={status.connected ? 'mcp-connected' : 'mcp-failed'}>{status.connected ? `已连接，${status.tool_count} 个工具` : `未连接 — ${status.error ?? '未知错误'}`}</div>}
          </div>
          <div className="settings-mcp-item-actions">
            <label><input type="checkbox" checked={server.enabled} onChange={() => toggle(index)} aria-label={`启用 ${server.name}`} /> 启用</label>
            <button type="button" className="ghost-button" onClick={() => remove(index)} aria-label={`删除 ${server.name}`}>删除</button>
          </div>
        </li>;
      })}
    </ul>

    <details className="settings-mcp-add">
      <summary>+ 添加服务器</summary>
      <div className="settings-mcp-grid">
        <label className="settings-mcp-cell"><span><strong>名称</strong></span><input value={custom.name} onChange={(event) => setCustom({ ...custom, name: event.target.value })} aria-label="服务器名称" /></label>
        <label className="settings-mcp-cell"><span><strong>传输方式</strong></span>
          <select value={custom.transport} onChange={(event) => setCustom({ ...custom, transport: event.target.value as McpTransport })} aria-label="传输方式">
            <option value="stdio">stdio（本地命令）</option>
            <option value="sse">sse（远程）</option>
            <option value="http">http（远程）</option>
          </select>
        </label>
        {custom.transport === 'stdio' ? <>
          <label className="settings-mcp-cell"><span><strong>命令</strong></span><input value={custom.command} onChange={(event) => setCustom({ ...custom, command: event.target.value })} aria-label="启动命令" placeholder="例如 npx" /></label>
          <label className="settings-mcp-cell"><span><strong>参数</strong><small>每行一个参数</small></span><textarea rows={3} value={custom.args} onChange={(event) => setCustom({ ...custom, args: event.target.value })} aria-label="命令参数" /></label>
        </> : <label className="settings-mcp-cell settings-mcp-wide"><span><strong>URL</strong></span><input value={custom.url} onChange={(event) => setCustom({ ...custom, url: event.target.value })} aria-label="远程地址" placeholder="https://example.com/mcp" /></label>}
        <label className="settings-mcp-cell settings-mcp-wide"><span><strong>{custom.transport === 'stdio' ? '环境变量' : '请求头'}</strong><small>每行 KEY=VALUE；凭据写成 ${'{'}变量名{'}'}，例如 Authorization=Bearer ${'{'}MY_TOKEN{'}'}</small></span>
          <textarea rows={3} value={custom.secrets} onChange={(event) => setCustom({ ...custom, secrets: event.target.value })} aria-label="环境变量或请求头" spellCheck={false} />
        </label>
      </div>
      {formError && <p className="settings-save-error" role="alert">{formError}</p>}
      <div className="settings-form-actions"><button type="button" className="ghost-button" onClick={addCustom}>加入列表（默认禁用）</button></div>
    </details>

    <details className="settings-mcp-advanced">
      <summary>高级：直接编辑 JSON</summary>
      <label className="settings-field">
        <span><strong>服务器配置（JSON）</strong><small>每个服务器需要 name；stdio 需要 command，sse/http 需要 url。编辑后以此文本为准。</small></span>
        <textarea rows={12} value={text} onChange={(event) => { setText(event.target.value); setDirty(true); setTextEdited(true); }} spellCheck={false} aria-label="MCP 服务器配置" />
      </label>
    </details>
    {parseError && <p className="settings-save-error" role="alert">{parseError}</p>}
    <div className="settings-form-actions">
      <button type="submit" className="ghost-button" disabled={!config || saveState.status === 'saving'}>保存并连接</button>
      <span className={`settings-save-status settings-save-${saveState.status}`} role="status">{statusText}</span>
    </div>
  </form>;
}

export type SaveState = { status: 'idle' } | { status: 'saving' } | { status: 'saved'; tokenCount: number } | { status: 'error'; message: string };

/** Lists the folders the runtime may use as a workspace, and lets the user add or remove them. */
function WorkspaceAllowlistSection(): ReactElement {
  const [roots, setRoots] = useState<string[] | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const socket = new WebSocket(RUNTIME_WS_URL);
    socketRef.current = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: 'allowlist_get' }));
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { type?: string; payload?: { roots?: string[]; message?: string } };
      if (message.type === 'ALLOWLIST_STATE' && message.payload?.roots) { setRoots(message.payload.roots); setError(null); }
      if (message.type === 'ALLOWLIST_ERROR') setError(message.payload?.message ?? '保存失败');
    };
    return () => { socket.close(); socketRef.current = null; };
  }, []);

  const save = (next: string[]) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) { setError('无法连接到运行时'); return; }
    socket.send(JSON.stringify({ type: 'allowlist_set', roots: next }));
  };
  const add = () => {
    const value = draft.trim();
    if (!value || !roots) return;
    if (roots.includes(value)) { setError('该目录已在白名单中'); return; }
    save([...roots, value]);
    setDraft('');
  };

  return <div className="settings-domain">
    <h3>工作区白名单</h3>
    <p className="settings-hint">Agent 只能在这些文件夹（及其子目录）内读写文件和启动进程。列表保存在本机 ~/.hiero/workspace-allowlist.json，不进入仓库。</p>
    {roots === null ? <p className="chat-empty">正在读取白名单……</p> : <ul className="allowlist-roots">
      {roots.map((root) => <li key={root}>
        <code>{root}</code>
        <button type="button" className="ghost-button" onClick={() => save(roots.filter((item) => item !== root))} aria-label={`移除 ${root}`}>移除</button>
      </li>)}
    </ul>}
    <div className="settings-row">
      <span><strong>添加文件夹</strong><small>输入绝对路径，必须是已存在的文件夹。</small></span>
      <input type="text" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="例如 D:\\projects\\my-app" aria-label="白名单文件夹路径" />
      <button type="button" className="ghost-button" onClick={add} disabled={!draft.trim()}>添加</button>
    </div>
    {error && <p className="chat-empty" role="alert">{error}</p>}
  </div>;
}

type StorageSettings = { activeDirectory: string; defaultRoot: string; savedRoot: string | null; environmentOverride: boolean };
export type StorageSettingsState =
  | { status: 'loading' | 'ready' | 'saving' | 'saved'; settings?: StorageSettings }
  | { status: 'error' | 'disconnected'; settings?: StorageSettings; message: string };

function StorageSettingsForm({ settings, disabled, onSave }: { settings: StorageSettings; disabled: boolean; onSave: (root: string | null) => void }): ReactElement {
  const [draft, setDraft] = useState(settings.savedRoot ?? '');
  const root = draft.trim();
  return <form className="model-config model-config-block" onSubmit={(event) => { event.preventDefault(); if (!disabled && root && root !== settings.savedRoot) onSave(root); }}>
    <div className="model-config-field">
      <strong>当前生效的实例目录</strong>
      <code>{settings.activeDirectory}</code>
    </div>
    <label className="model-config-field">
      <strong>下次启动的数据根</strong>
      <small>已保存：<code>{settings.savedRoot ?? `${settings.defaultRoot}（默认）`}</code></small>
      <input type="text" aria-label="下次启动的数据根" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={'例如 D:\\HieroData'} disabled={disabled} />
    </label>
    {settings.environmentOverride && <p role="note">启动环境中的 <code>HIERO_DATA_ROOT</code> 优先。取消该变量后再重启，才会使用这里的设置。</p>}
    <p>重启后才切换，不会迁移旧数据，也不会移动浏览器里的聊天。请优先选择源码和业务工作区以外的本地目录。</p>
    <div className="model-config-toolbar">
      <button type="submit" className="ghost-button" disabled={disabled || !root || root === settings.savedRoot}>保存，下次启动生效</button>
      <button type="button" className="ghost-button" onClick={() => onSave(null)} disabled={disabled || settings.savedRoot === null}>恢复默认目录</button>
    </div>
  </form>;
}

export function SettingsPanel({ modelSettings, saveState, onSaveModel, modelList, onFetchModels, mcpConfig, mcpSaveState, onSaveMcp, storage, onSaveStorage }: { modelSettings: ModelSettings | null; saveState: SaveState; onSaveModel: (input: ModelSettingsDraft) => void; modelList: ModelListState; onFetchModels: (input: ModelCatalogQuery) => void; mcpConfig: McpConfigState | null; mcpSaveState: McpSaveState; onSaveMcp: (servers: McpServerEntry[]) => void; storage: StorageSettingsState; onSaveStorage: (root: string | null) => void }): ReactElement {
  const values = usePreferences((state) => state.values);
  const update = usePreferences((state) => state.update);
  const reset = usePreferences((state) => state.reset);
  const subagent = useSubagentPreferences((state) => state.values);
  const updateSubagent = useSubagentPreferences((state) => state.update);
  const resetSubagent = useSubagentPreferences((state) => state.reset);
  const categoryRules = useWorkspacePreferences((state) => state.categoryRules);
  const setCategoryRule = useWorkspacePreferences((state) => state.setCategoryRule);
  const nonGitPolicy = useWorkspacePreferences((state) => state.nonGitPolicy);
  const setNonGitPolicy = useWorkspacePreferences((state) => state.setNonGitPolicy);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<SettingsCategoryKey>('appearance');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const normalizedQuery = query.trim().toLowerCase();
  const searching = normalizedQuery.length > 0;
  const matches = (text: string) => text.toLowerCase().includes(normalizedQuery);
  const matchedFields = useMemo(() => PREFERENCE_SCHEMA.filter((field) => matches(`${field.domain}${field.title}${field.description}`)), [normalizedQuery]);
  const subagentMatches = matches('子代理 委派 subagent 调研 并发 轮数');
  const modelMatches = matches('模型 网关 提供商 endpoint token');
  const mcpMatches = matches('mcp 服务器 工具');
  const storageMatches = matches('存储 后端 数据根 目录 路径 hiero_data_root');

  const isVisible = (key: SettingsCategoryKey) => searching ? (key === 'subagent' ? subagentMatches : key === 'model' ? modelMatches : key === 'mcp' ? mcpMatches : key === 'storage' ? storageMatches : matchedFields.some((field) => field.domain === SETTINGS_CATEGORIES.find((item) => item.key === key)?.domain)) : category === key;
  const noResults = searching && matchedFields.length === 0 && !subagentMatches && !modelMatches && !mcpMatches && !storageMatches;

  const renderFields = (fields: PreferenceField[]) => fields.map((field) => <div className="settings-row" key={field.key}>
    <span><strong>{field.title}</strong><small>{field.description}</small></span>
    <PreferenceControl field={field} value={values[field.key]} onChange={(next) => update(field.key, next)} />
  </div>);

  // Advanced rows stay folded unless the user expands them or is searching.
  const renderDomainBody = (domain: string) => {
    const basicFields = matchedFields.filter((field) => field.domain === domain && !field.advanced);
    const advancedFields = matchedFields.filter((field) => field.domain === domain && field.advanced);
    return <>
      {renderFields(basicFields)}
      {advancedFields.length > 0 && (searching || advancedOpen)
        ? renderFields(advancedFields)
        : advancedFields.length > 0 && <button type="button" className="ghost-button settings-advanced-toggle" onClick={() => setAdvancedOpen(true)}>展开高级设置（{advancedFields.length} 项）</button>}
    </>;
  };

  const showCategory = (key: SettingsCategoryKey) => isVisible(key);
  const preferenceCategories = SETTINGS_CATEGORIES.filter((item) => item.domain);

  return <section className="settings-panel" aria-label="设置">
    <div className="settings-toolbar">
      <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索设置……" aria-label="搜索设置" />
      <button type="button" className="ghost-button" onClick={reset}>恢复默认</button>
    </div>
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分类">
        {SETTINGS_CATEGORIES.map((item) => <button key={item.key} type="button" className={!searching && category === item.key ? 'active' : ''} aria-current={!searching && category === item.key ? 'page' : undefined} onClick={() => { setQuery(''); setCategory(item.key); setAdvancedOpen(false); }}>{item.label}</button>)}
      </nav>
      <div className="settings-content">
        {noResults && <p className="chat-empty">没有匹配的设置。</p>}
        {preferenceCategories.filter((item) => showCategory(item.key)).map((item) => <div className="settings-domain" key={item.key}>
          <h3>{item.label}</h3>
          {renderDomainBody(item.domain!)}
        </div>)}
        {showCategory('subagent') && <div className="settings-domain">
          <h3>子代理</h3>
          <label className="settings-row">
            <span><strong>启用子代理</strong><small>允许模型把任务交给子代理：delegate_read（只读调研）、delegate_write（可写文件，需审批）、delegate_task（可接入外部工具，需审批）。关闭后模型不再看到这三个工具。</small></span>
            <label className="settings-switch">
              <input type="checkbox" checked={subagent.enabled} onChange={(event) => updateSubagent('enabled', event.target.checked)} aria-label="启用子代理" />
              <span className="settings-switch-track" aria-hidden="true" />
            </label>
          </label>
          <label className="settings-row">
            <span><strong>最大轮数</strong><small>子代理最多调用模型几轮（1–10）。越大越能深入调研，耗时和成本也越高。</small></span>
            <input type="number" value={subagent.maxTurns} min={1} max={10} onChange={(event) => updateSubagent('maxTurns', Number(event.target.value))} aria-label="子代理最大轮数" />
          </label>
          <label className="settings-row">
            <span><strong>结果长度上限（字符）</strong><small>子代理返回给主对话的摘要最长字符数（500–20000）。</small></span>
            <input type="number" value={subagent.resultLimit} min={500} max={20000} step={100} onChange={(event) => updateSubagent('resultLimit', Number(event.target.value))} aria-label="子代理结果长度上限" />
          </label>
          <label className="settings-row">
            <span><strong>同时委派上限</strong><small>填 -1 表示不限（默认），也可设为 1–4；席位满时，新委派自动排队。</small></span>
            <input type="number" value={subagent.maxConcurrent} min={-1} max={4} onChange={(event) => updateSubagent('maxConcurrent', Number(event.target.value))} aria-label="同时委派上限" />
          </label>
          <label className="settings-row">
            <span><strong>每次聊天最多子代理调用数</strong><small>填 -1 表示不限（默认），也可设为 1–20，限制一次对话请求中的累计委派次数。</small></span>
            <input type="number" value={subagent.maxPerChat} min={-1} max={20} onChange={(event) => updateSubagent('maxPerChat', Number(event.target.value))} aria-label="每次聊天最多子代理调用数" />
          </label>
          <label className="settings-row">
            <span><strong>主聊天工具轮数上限</strong><small>主聊天单次回复最多连续调用工具的轮数。填 -1 表示不限（默认）；达到有限上限时返回未完成检查点，可以继续。</small></span>
            <input type="number" value={subagent.chatToolRounds} min={-1} onChange={(event) => updateSubagent('chatToolRounds', Math.trunc(Number(event.target.value)))} aria-label="主聊天工具轮数上限" />
          </label>
          <div className="settings-form-actions">
            <button type="button" className="ghost-button" onClick={resetSubagent}>恢复子代理默认值</button>
          </div>
        </div>}
        {showCategory('subagent') && <div className="settings-domain">
          <h3>工具审批</h3>
          <p className="settings-hint">选择每类工具是自动执行还是需要你确认。仅在"标准"权限模式下生效；"自动"模式不审批，"严格"模式始终审批不可逆工具。</p>
          {TOOL_CATEGORY_IDS.map((id) => <label className="settings-row" key={id}>
            <span><strong>{TOOL_CATEGORY_TEXT[id].split('（')[0]}</strong><small>{TOOL_CATEGORY_TEXT[id]}</small></span>
            <select value={categoryRules[id]} onChange={(event) => setCategoryRule(id, event.target.value as CategoryRuleValue)} aria-label={`${TOOL_CATEGORY_TEXT[id].split('（')[0]}审批规则`}>
              <option value="auto">自动执行</option>
              <option value="ask">需要确认</option>
            </select>
          </label>)}
          <label className="settings-row">
            <span><strong>非 Git 文件夹策略</strong><small>会话工作目录不是 Git 仓库时：初始化为 Git 仓库（默认）、直接在原目录工作，或每次询问。</small></span>
            <select value={nonGitPolicy} onChange={(event) => setNonGitPolicy(event.target.value as NonGitPolicyValue)} aria-label="非 Git 文件夹策略">
              <option value="init">初始化 Git 仓库</option>
              <option value="fallback">直接在原目录工作</option>
              <option value="ask">每次询问</option>
            </select>
          </label>
          <WorkspaceAllowlistSection />
        </div>}
        <div className="settings-domain settings-model-domain" hidden={!showCategory('model')}>
          <h3>模型与网关</h3>
          {modelSettings
            ? <ModelGatewayForm modelSettings={modelSettings} saveState={saveState} onSave={onSaveModel} modelList={modelList} onFetchModels={onFetchModels} />
            : <p className="chat-empty">正在读取后端配置……</p>}
        </div>
        {showCategory('mcp') && <div className="settings-domain">
          <h3>MCP 服务器</h3>
          <McpServersForm config={mcpConfig} saveState={mcpSaveState} onSave={onSaveMcp} />
        </div>}
        <div className="settings-domain settings-model-domain" hidden={!showCategory('storage')}>
          <h3>存储</h3>
          {storage.settings && <StorageSettingsForm key={storage.settings.savedRoot ?? ''} settings={storage.settings} disabled={storage.status === 'saving' || storage.status === 'disconnected'} onSave={onSaveStorage} />}
          {storage.status === 'loading' && <p role="status">正在读取存储设置……</p>}
          {storage.status === 'saving' && <p role="status">正在保存……</p>}
          {storage.status === 'saved' && <p className="settings-save-saved" role="status">{storage.settings?.environmentOverride ? '设置已保存，取消环境变量覆盖后重启生效。' : '设置已保存，重启后生效。'}</p>}
          {'message' in storage && <div className="settings-save-error" role="alert">{storage.message}</div>}
        </div>
      </div>
    </div>
  </section>;
}
