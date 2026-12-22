import { useRef, useState, useEffect, type ReactElement } from 'react';
import { SettingsPanel, type McpConfigState, type McpSaveState, type McpServerEntry, type McpServerStatus, type ModelCatalogQuery, type ModelListState, type ModelSettings, type ModelSettingsDraft, type SaveState, type StorageSettingsState } from './settings';
import { RUNTIME_WS_URL } from './runtime-url';
import { storeDefaultModel, storeModelCatalog } from './model-catalog-store';
import type { RuntimeSocketMessage } from './runtime-socket';
import { PanelHeader } from './panel-header';

type RuntimeMessage = RuntimeSocketMessage;

export function SettingsBuffer({ onDefaultModelSaved }: { onDefaultModelSaved: (model: string) => void }): ReactElement {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [saveState, setSaveState] = useState<SaveState>({ status: 'idle' });
  const [mcpConfig, setMcpConfig] = useState<McpConfigState | null>(null);
  const [mcpSaveState, setMcpSaveState] = useState<McpSaveState>({ status: 'idle' });
  const [storage, setStorage] = useState<StorageSettingsState>({ status: 'loading' });
  const [modelList, setModelList] = useState<ModelListState>({ status: 'idle' });
  const catalogConnection = useRef<(ModelCatalogQuery & { usesSavedConnection: boolean }) | null>(null);
  const pendingCatalog = useRef<string[] | undefined>(undefined);
  const pendingRequests = useRef({ save: false, catalog: false });
  const [settingsError, setSettingsError] = useState('');
  const socketRef = useRef<WebSocket | null>(null);
  const fetchModels = (input: ModelCatalogQuery) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setModelList({ status: 'error', message: `未连接到后端（${RUNTIME_WS_URL}），请先启动后端。` });
      return;
    }
    setModelList({ status: 'loading' });
    pendingRequests.current.catalog = true;
    const { endpoint, endpoint_mode, tokens, protocol } = input;
    catalogConnection.current = { ...input, usesSavedConnection: endpoint === settings?.endpoint && endpoint_mode === settings?.endpoint_mode && protocol === (settings?.protocol ?? 'openai') && tokens === '' };
    socket.send(JSON.stringify({ type: 'model_list', request_id: 'model-list', payload: input }));
  };
  const saveModel = (input: ModelSettingsDraft) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setSaveState({ status: 'error', message: `未连接到后端（${RUNTIME_WS_URL}），请先启动后端再保存。` });
      return;
    }
    const queried = catalogConnection.current;
    pendingCatalog.current = modelList.status === 'ready' && queried?.endpoint === input.endpoint && queried.endpoint_mode === input.endpoint_mode && queried.protocol === input.protocol && queried.tokens === input.tokens
      ? modelList.models
      : input.endpoint !== settings?.endpoint || input.endpoint_mode !== settings?.endpoint_mode || input.protocol !== (settings?.protocol ?? 'openai') || input.tokens.trim() ? [] : undefined;
    setSaveState({ status: 'saving' });
    pendingRequests.current.save = true;
    socket.send(JSON.stringify({ type: 'settings_save', payload: input }));
  };
  const saveMcp = (servers: McpServerEntry[]) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setMcpSaveState({ status: 'error', message: `未连接到后端（${RUNTIME_WS_URL}），请先启动后端再保存。` });
      return;
    }
    setMcpSaveState({ status: 'saving' });
    socket.send(JSON.stringify({ type: 'mcp_config_save', payload: { servers } }));
  };
  const saveStorage = (root: string | null) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setStorage((previous) => ({ ...previous, status: 'disconnected', message: '未连接到后端，请重新打开设置后再保存。' }));
      return;
    }
    setStorage((previous) => ({ ...previous, status: 'saving' }));
    socket.send(JSON.stringify({ type: 'storage_settings_save', root }));
  };
  useEffect(() => {
    let active = true;
    const socket = new WebSocket(RUNTIME_WS_URL);
    socketRef.current = socket;
    socket.onopen = () => {
      if (!active) return;
      socket.send(JSON.stringify({ type: 'settings_get' }));
      socket.send(JSON.stringify({ type: 'mcp_config_get' }));
      socket.send(JSON.stringify({ type: 'storage_settings_get' }));
    };
    socket.onmessage = (event) => {
      if (!active) return;
      try {
        const message = JSON.parse(String(event.data)) as RuntimeMessage;
        if (message.type === 'SETTINGS') setSettings(message.payload as unknown as ModelSettings);
        if (message.type === 'STORAGE_SETTINGS') {
          const result = message.payload;
          if (result?.ok === true && typeof result.saved === 'boolean' && typeof result.activeDirectory === 'string'
              && typeof result.defaultRoot === 'string' && (result.savedRoot === null || typeof result.savedRoot === 'string')
              && typeof result.environmentOverride === 'boolean') {
            const { activeDirectory, defaultRoot, savedRoot, environmentOverride } = result;
            setStorage({ status: result.saved ? 'saved' : 'ready', settings: { activeDirectory, defaultRoot, savedRoot, environmentOverride } });
          } else {
            const message = result?.ok === false && typeof result.message === 'string' ? result.message : '后端返回了无效的存储设置。';
            setStorage((previous) => ({ ...previous, status: 'error', message }));
          }
        }
        if (message.type === 'MODEL_LIST') {
          const result = message.payload as unknown as { models: string[]; error?: string };
          pendingRequests.current.catalog = false;
          setModelList(result.error ? { status: 'error', message: result.error } : { status: 'ready', models: result.models });
          if (!result.error && catalogConnection.current?.usesSavedConnection) {
            try {
              storeModelCatalog(result.models);
            } catch (error) {
              console.error('无法更新此浏览器中的模型目录', error);
              setSettingsError('已获取模型目录，但无法更新对话中的模型选项。');
            }
          }
        }
        if (message.type === 'MCP_CONFIG') setMcpConfig(message.payload as unknown as McpConfigState);
        if (message.type === 'MCP_CONFIG_SAVE_RESULT') {
          const result = message.payload as unknown as { ok: true; servers: McpServerEntry[]; statuses: McpServerStatus[]; path: string } | { ok: false; message: string };
          if (result.ok) {
            setMcpConfig({ servers: result.servers, statuses: result.statuses, path: result.path });
            setMcpSaveState({ status: 'saved' });
          } else {
            setMcpSaveState({ status: 'error', message: result.message });
          }
        }
        if (message.type === 'SETTINGS_SAVE_RESULT') {
          const result = message.payload as unknown as { ok: boolean; message?: string; settings?: ModelSettings };
          pendingRequests.current.save = false;
          if (result.ok && result.settings) {
            setSettings(result.settings);
            setSaveState({ status: 'saved', tokenCount: result.settings.token_count });
            try {
              onDefaultModelSaved(result.settings.model);
              storeDefaultModel(result.settings.model);
              if (pendingCatalog.current) storeModelCatalog(pendingCatalog.current);
            } catch (error) {
              console.error('无法更新此浏览器中的模型缓存', error);
              setSettingsError('后端配置已保存，但无法更新此浏览器中的模型缓存。');
            }
            catalogConnection.current = null;
          } else {
            setSaveState({ status: 'error', message: result.message ?? '保存失败' });
          }
          pendingCatalog.current = undefined;
        }
      } catch (error) { console.error('无法处理设置后端消息', error); }
    };
    socket.onclose = () => {
      if (!active) return;
      const message = '后端连接已断开，请重新打开设置后重试。';
      setSettingsError(message);
      setStorage((previous) => ({ ...previous, status: 'disconnected', message: previous.status === 'saving' ? '未收到存储设置保存结果，请重新打开设置核对。' : message }));
      if (pendingRequests.current.save) setSaveState({ status: 'error', message: '未收到保存结果，请重新打开设置核对。' });
      if (pendingRequests.current.catalog) setModelList({ status: 'error', message });
      pendingRequests.current = { save: false, catalog: false };
      catalogConnection.current = null;
      pendingCatalog.current = undefined;
    };
    return () => {
      active = false;
      socketRef.current = null;
      socket.close();
    };
  }, [onDefaultModelSaved]);
  return <section className="panel-content"><PanelHeader eyebrow="配置" title="设置" />{settingsError && <p className="settings-save-error" role="alert">{settingsError}</p>}<SettingsPanel modelSettings={settings} saveState={saveState} onSaveModel={saveModel} modelList={modelList} onFetchModels={fetchModels} mcpConfig={mcpConfig} mcpSaveState={mcpSaveState} onSaveMcp={saveMcp} storage={storage} onSaveStorage={saveStorage} /></section>;
}
