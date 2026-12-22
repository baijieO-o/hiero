import { useEffect, useRef, useState } from 'react';
import { MAX_ORGANIZATION_JSON_BYTES, type OrganizationCheckAction, type OrganizationCheckReply, type OrganizationCheckResult } from '../../src/organization-check-protocol';

export function OrganizationCheckPanel({ wsUrl }: { wsUrl: string }) {
  const [attempt, setAttempt] = useState(0);
  const [connected, setConnected] = useState(false);
  const [json, setJson] = useState('');
  const [pending, setPending] = useState<OrganizationCheckAction | null>(null);
  const [validated, setValidated] = useState<{ json: string; seatCount: number } | null>(null);
  const [result, setResult] = useState<OrganizationCheckResult | null>(null);
  const [error, setError] = useState('');
  const request = useRef<((action: OrganizationCheckAction, json: string) => void) | null>(null);

  useEffect(() => {
    const socket = new WebSocket(wsUrl);
    let active: { id: string; json: string; timer: ReturnType<typeof setTimeout> } | undefined;
    const finish = () => {
      clearTimeout(active?.timer);
      active = undefined;
      setPending(null);
    };
    request.current = (action, draft) => {
      if (active) return;
      if (socket.readyState !== WebSocket.OPEN) { setError('未连接到后端，未发送请求。'); return; }
      setError('');
      setResult(null);
      setValidated(null);
      setPending(action);
      const id = crypto.randomUUID();
      active = { id, json: draft, timer: setTimeout(() => {
        finish();
        setError('未收到组织验收结果，不会自动重发。');
      }, 10_000) };
      socket.send(JSON.stringify({ type: 'organization_check', request_id: id, action, json: draft }));
    };
    socket.onopen = () => setConnected(true);
    socket.onmessage = (event) => {
      let message: { type: string; payload?: OrganizationCheckReply };
      try { message = JSON.parse(String(event.data)); }
      catch { setError('无法读取后端消息。'); return; }
      const reply = message.payload;
      if (message.type !== 'ORGANIZATION_CHECK_RESULT' || !reply || !active || reply.request_id !== active.id) return;
      const draft = active.json;
      finish();
      if ('error' in reply) setError(reply.error);
      else if (reply.action === 'validate') setValidated({ json: draft, seatCount: reply.seat_count });
      else setResult(reply.result);
    };
    socket.onclose = () => {
      const interrupted = active !== undefined;
      finish();
      setConnected(false);
      setValidated(null);
      setError(interrupted ? '连接已断开，结果未知。不会自动重发。' : '未连接到后端。');
    };
    return () => {
      clearTimeout(active?.timer);
      request.current = null;
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    };
  }, [wsUrl, attempt]);

  const ready = validated !== null && validated.json === json;
  const oversized = new TextEncoder().encode(json).byteLength > MAX_ORGANIZATION_JSON_BYTES;
  return <section className="panel-content">
    <div className="settings-domain">
      <h3>离线组织验收</h3>
      <p className="settings-hint">粘贴自编的席位 JSON（最多 16 KiB）。先校验，再运行固定的合成库存案例。不调用模型，不读写工作区，不发布业务产物。</p>
      <label>组织配置 JSON <textarea value={json} rows={12} disabled={pending !== null} onChange={(event) => {
        setJson(event.target.value);
        setValidated(null);
        setResult(null);
        setError('');
      }} /></label>
      <button type="button" className="ghost-button" disabled={!connected || pending !== null || !json.trim() || oversized} onClick={() => request.current?.('validate', json)}>校验配置</button>
      <button type="button" className="primary-button" disabled={!connected || pending !== null || !ready} onClick={() => request.current?.('run', json)}>运行离线验收</button>
      {!connected && <button type="button" className="ghost-button" disabled={!error} onClick={() => { setError(''); setAttempt((value) => value + 1); }}>重新连接</button>}
      {(oversized || error) && <p className="settings-error" role="alert">{oversized ? '组织配置超过 16 KiB。' : error}</p>}
      {pending && <p role="status">{pending === 'validate' ? '正在校验…' : '正在运行离线验收…'}</p>}
      {ready && <p role="status">校验通过：{validated.seatCount} 个席位，尚未运行。</p>}
      {result && <div>
        <h4>离线验收通过</h4>
        <h4>任务派生</h4>
        <ul>{result.tasks.map((task) => <li key={task.id}>{task.parentId === null ? '根席位' : result.tasks.find(({ id }) => id === task.parentId)?.seat} → {task.seat}（{task.status === 'completed' ? '已完成' : task.status}）</li>)}</ul>
        <h4>交接评审</h4>
        <ul>{result.handoffs.map((handoff) => <li key={handoff.id}>
          {result.tasks.find(({ id }) => id === handoff.authorId)?.seat} → {result.tasks.find(({ id }) => id === handoff.reviewerId)?.seat}：{handoff.review?.verdict === 'approve' ? '批准' : handoff.review?.verdict}。评审记录：<code>{handoff.id}</code>
        </li>)}</ul>
        <h4>版本绑定的提交（仅验收）</h4>
        <ul>{result.submissions.map((submission) => <li key={submission.versionId}>
          {submission.text}；接收席位：{result.tasks.find(({ id }) => id === submission.recipientId)?.seat}；版本：<code>{submission.versionId}</code>；关联评审：<code>{submission.reviewIds.join(', ')}</code>
        </li>)}</ul>
      </div>}
    </div>
  </section>;
}
