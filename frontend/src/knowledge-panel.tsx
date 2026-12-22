import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_DOCUMENT_BYTES, type KnowledgeAction, type KnowledgeAnswer, type KnowledgeAnswerResult, type KnowledgeCitation, type KnowledgeDocument, type KnowledgeQuestion, type KnowledgeRead, type KnowledgeResult, type KnowledgeSearch } from '../../src/knowledge-protocol';

export function KnowledgePanel({ wsUrl, model }: { wsUrl: string; model: string }) {
  const [attempt, setAttempt] = useState(0);
  const [connected, setConnected] = useState(false);
  const [pending, setPending] = useState(false);
  const [documents, setDocuments] = useState<KnowledgeDocument[] | null>(null);
  const [selection, setSelection] = useState<{ action: 'replace' | 'remove'; doc: KnowledgeDocument } | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<KnowledgeSearch | null>(null);
  const [reading, setReading] = useState<KnowledgeRead | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<((action: KnowledgeAction | KnowledgeQuestion) => void) | null>(null);
  const [question, setQuestion] = useState('');
  const [mode, setMode] = useState<'manual' | 'auto'>('manual');
  const [keywords, setKeywords] = useState('');
  const [answer, setAnswer] = useState<KnowledgeAnswer | null>(null);

  const resetFile = () => {
    setFile(null);
    if (input.current) input.current.value = '';
  };

  useEffect(() => {
    const socket = new WebSocket(wsUrl);
    let active: { id: string; kind: 'question' | 'write' | 'read'; timer: ReturnType<typeof setTimeout> } | undefined;
    const finish = () => {
      clearTimeout(active?.timer);
      active = undefined;
      setPending(false);
    };
    request.current = (action) => {
      if (active) return;
      if (socket.readyState !== WebSocket.OPEN) { setError('未连接到后端，未发送请求。'); return; }
      const id = crypto.randomUUID();
      const kind = 'mode' in action ? 'question' : action.action === 'import' || action.action === 'replace' || action.action === 'remove' ? 'write' : 'read';
      setError('');
      setNotice('');
      setPending(true);
      active = { id, kind, timer: setTimeout(() => {
        finish();
        socket.close();
        setError(kind === 'write' ? '没有收到修改结果。请重连核对资料状态；不会自动重发。' : kind === 'question' ? '未收到问答结果，请重新连接后再试。' : '后端未返回知识库结果。请确认后端版本后重新连接。');
      }, kind === 'question' ? 65_000 : 10_000) };
      socket.send(JSON.stringify({ type: kind === 'question' ? 'knowledge_ask' : 'knowledge', request_id: id, ...action }));
    };
    socket.onopen = () => { setConnected(true); request.current?.({ action: 'list' }); };
    socket.onmessage = (event) => {
      let message: { type: 'KNOWLEDGE_RESULT'; payload: KnowledgeResult } | { type: 'KNOWLEDGE_ANSWER'; payload: KnowledgeAnswerResult };
      try { message = JSON.parse(String(event.data)); }
      catch { setError('无法读取后端消息。'); return; }
      if ((message.type !== 'KNOWLEDGE_RESULT' && message.type !== 'KNOWLEDGE_ANSWER') || !active || message.payload.request_id !== active.id) return;
      finish();
      if (message.type === 'KNOWLEDGE_ANSWER') {
        if ('error' in message.payload) setError(message.payload.error);
        else setAnswer(message.payload.answer);
        return;
      }
      const payload = message.payload;
      if ('error' in payload) { setError(payload.error); return; }
      if (payload.action === 'search') setResults(payload);
      else if (payload.action === 'read') setReading(payload);
      else {
        setDocuments(payload.documents);
        if (payload.action !== 'list') {
          resetFile();
          setSelection(null);
          setResults(null);
          setReading(null);
          setAnswer(null);
          setNotice({ import: '资料已导入。', replace: '资料已替换，请重新搜索。', remove: '快照已移除，原文件未修改。' }[payload.action]);
        }
      }
    };
    socket.onclose = () => {
      const kind = active?.kind;
      finish();
      setConnected(false);
      setDocuments(null);
      setResults(null);
      setReading(null);
      setAnswer(null);
      setSelection(null);
      resetFile();
      setError((previous) => kind === 'write' ? '连接已断开，修改结果未知。请重连核对；不会自动重发。' : kind === 'question' ? '连接已断开，问答已停止；不会自动重发。' : previous || '未连接到后端。');
    };
    return () => {
      request.current = null;
      clearTimeout(active?.timer);
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    };
  }, [wsUrl, attempt]);

  const [preparing, setPreparing] = useState(false);
  const busy = pending || preparing;
  const upload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || busy || !connected || selection?.action === 'remove') return;
    if (file.size > MAX_DOCUMENT_BYTES) { setError('单个资料不能超过 1 MiB。'); return; }
    const send = request.current;
    setPreparing(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const base64 = btoa(binary);
      if (request.current === send) send?.(selection ? { action: 'replace', id: selection.doc.id, version: selection.doc.version, name: file.name, base64 } : { action: 'import', name: file.name, base64 });
    } catch {
      setError('无法读取所选文件，未发送导入请求。');
    } finally { setPreparing(false); }
  };
  const read = (hit: KnowledgeCitation) => {
    setReading(null);
    request.current?.({ action: 'read', id: hit.id, version: hit.version, start_line: hit.start_line, end_line: hit.end_line + 3 });
  };
  const refresh = () => {
    setSelection(null);
    setResults(null);
    setReading(null);
    resetFile();
    setAnswer(null);
    if (connected) request.current?.({ action: 'list' });
    else { setError(''); setAttempt((value) => value + 1); }
  };

  return <section className="panel-content">
    <div className="settings-domain">
      <h3>知识库</h3>
      <p className="settings-hint">仅保存手动选入的本地快照。支持 UTF-8 TXT / Markdown（单个不超过 1 MiB）。导入和搜索不会发送给模型。</p>
      <button type="button" className="ghost-button" disabled={busy} onClick={refresh}>{connected ? '刷新资料' : '重新连接'}</button>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {busy && <p role="status">正在处理…</p>}
      {notice && <p role="status">{notice}</p>}
      {documents && <>
        {selection?.action === 'remove' ? <div>
          <p>移除「{selection.doc.name}」v{selection.doc.version}？原文件不受影响，但此快照及其出处将不可用。</p>
          <button type="button" className="primary-button" disabled={busy} onClick={() => request.current?.({ action: 'remove', id: selection.doc.id, version: selection.doc.version })}>确认移除</button>
          <button type="button" className="ghost-button" disabled={busy} onClick={() => setSelection(null)}>取消</button>
        </div> : <form onSubmit={upload}>
          <label>{selection ? `为「${selection.doc.name}」v${selection.doc.version} 选择替换文件（旧版出处将失效）` : '选择资料文件'}
            <input ref={input} type="file" accept=".txt,.md" disabled={busy} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          </label>
          <button type="submit" className="primary-button" disabled={!file || busy}>{selection ? '确认替换' : '导入快照'}</button>
          {selection && <button type="button" className="ghost-button" disabled={busy} onClick={() => { setSelection(null); resetFile(); }}>取消</button>}
        </form>}
        {documents.length === 0 && <p className="chat-empty">知识库还没有资料。</p>}
        <ul className="settings-schedule-list">{documents.map((doc) => <li key={doc.id} className="settings-row">
          <span><strong>{doc.name}</strong><small>v{doc.version} · {new Date(doc.updated_at).toLocaleString()}</small><small>资料 ID：{doc.id}</small></span>
          <span className="settings-schedule-actions">
            <button type="button" className="ghost-button" disabled={busy} onClick={() => { resetFile(); setSelection({ action: 'replace', doc }); }}>替换</button>
            <button type="button" className="ghost-button" disabled={busy} onClick={() => { resetFile(); setSelection({ action: 'remove', doc }); }}>移除</button>
          </span>
        </li>)}</ul>
        <form onSubmit={(event) => { event.preventDefault(); setResults(null); setReading(null); request.current?.({ action: 'search', query }); }}>
          <label>关键词或短语 <input value={query} maxLength={256} onChange={(event) => setQuery(event.target.value)} /></label>
          <button type="submit" className="primary-button" disabled={busy || !query.trim()}>搜索资料</button>
        </form>
        {results?.hits.length === 0 && <p className="chat-empty">当前知识库没有匹配资料。</p>}
        {results?.truncated && <p className="settings-hint">还有更多命中，请缩小搜索范围。</p>}
        <ul className="settings-schedule-list">{results?.hits.map((hit) => <li key={`${hit.id}:${hit.start_line}`} className="settings-row">
          <span><strong>{hit.name} · v{hit.version} · 第 {hit.start_line} 行</strong><small>{hit.excerpt}</small></span>
          <button type="button" className="ghost-button" disabled={busy} onClick={() => read(hit)}>读原文</button>
        </li>)}</ul>
        {reading && <div>
          <h4>{reading.name} · v{reading.version} · 第 {reading.start_line}–{reading.end_line} 行</h4>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{reading.text}</pre>
        </div>}
        <h4>仅用知识库问答</h4>
        <p className="settings-hint">只有提交时才启用。使用当前选择的模型（{model || '默认'}）；若是云端模型，问题和命中的资料片段可能发送给模型供应商。不发送普通对话历史。</p>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (busy || !question.trim() || (mode === 'manual' && !keywords.trim())) return;
          setAnswer(null);
          const input = { question, ...(model ? { model } : {}) };
          request.current?.(mode === 'manual' ? { ...input, mode, query: keywords } : { ...input, mode });
        }}>
          <label>问题 <textarea value={question} maxLength={2000} disabled={busy} onChange={(event) => setQuestion(event.target.value)} /></label>
          <label>检索方式 <select value={mode} disabled={busy} onChange={(event) => setMode(event.target.value === 'auto' ? 'auto' : 'manual')}>
            <option value="manual">用我填的关键词</option><option value="auto">由模型选词</option>
          </select></label>
          {mode === 'manual' && <label>问答关键词 <input value={keywords} maxLength={256} disabled={busy} onChange={(event) => setKeywords(event.target.value)} /></label>}
          <button type="submit" className="primary-button" disabled={busy || !question.trim() || (mode === 'manual' && !keywords.trim())}>提交知识库问答</button>
        </form>
        {answer && <div>
          <p>检索词：{answer.queries.join('、')}</p>
          {answer.limited && <p className="settings-hint">仅使用部分命中或原文片段，可换更具体的词重新检索。</p>}
          {answer.status === 'insufficient' ? <p role="status">资料不足，无法仅凭本次检索作答。</p> : <>
            <ul>{answer.points.map((point, index) => <li key={index}>{point.text} {point.refs.map((ref) => `[${ref}]`).join(' ')}</li>)}</ul>
            {answer.sources.map((source, index) => <details key={`${source.id}:${source.start_line}`}>
              <summary>[{index + 1}] {source.name} · v{source.version} · 第 {source.start_line}–{source.end_line} 行</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{source.text}</pre>
            </details>)}
          </>}
        </div>}
      </>}
    </div>
  </section>;
}
