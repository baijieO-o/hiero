import { useEffect, useMemo, useRef, useState } from 'react';
import { ORGANIZATION_TRACE_MAX_BYTES, parseOrganizationRunTrace, type OrganizationRunTrace } from '../../src/organization-run-trace';
import { MAX_ORGANIZATION_RUN_BYTES, type OrganizationLiveReply, type OrganizationProfileSummary } from '../../src/organization-live-protocol';

const actionLabels = { recruit: '招募', wait_message: '等待回报', stop: '关停' };
const statusLabels = { settled: '调度结束', blocked: '等待阻塞', turn_limit: '达到轮次上限', cancelled: '已取消', failed: '运行失败' };
const example = {
  root: 'lead', memberLimit: 3, turnLimit: 16,
  blueprint: { groups: ['coordination', 'review'], decisions: [], members: [
    { id: 'lead', group: 'coordination', goal: '汇总虚构展品库存。甲组有 17 件，乙组的数字只有复核员知道。请向复核员确认乙组的数据，再报告两组合计和核对来源。' },
    { id: 'reviewer', group: 'review', goal: '复核乙组库存；接到交办后向 lead 报告。', context: ['乙组盘点记录：25 件。'] },
  ], grants: [
    { id: 'request-review', holder: 'lead', group: 'review', action: 'message', target: 'reviewer' },
    { id: 'report-review', holder: 'reviewer', group: 'coordination', action: 'message', target: 'lead' },
  ] },
};
type EditableRun = { root: string; memberLimit: number; turnLimit: number; blueprint: {
  groups: string[]; members: { id: string; group: string; goal: string; capability?: string }[]; grants: unknown[];
} };

function editableRun(text: string): EditableRun | undefined {
  if (!text.trim()) return undefined;
  try {
    const run: EditableRun = JSON.parse(text);
    if (typeof run?.root === 'string' && Number.isInteger(run.memberLimit) && Number.isInteger(run.turnLimit) &&
        Array.isArray(run.blueprint?.groups) && run.blueprint.groups.every((group) => typeof group === 'string') &&
        Array.isArray(run.blueprint.grants) && Array.isArray(run.blueprint.members) && run.blueprint.members.every((member) =>
          typeof member?.id === 'string' && typeof member.group === 'string' && typeof member.goal === 'string' &&
          (member.capability === undefined || typeof member.capability === 'string'))) return run;
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  return undefined;
}

export function OrganizationRunReview({ wsUrl }: { wsUrl: string }) {
  const [trace, setTrace] = useState<OrganizationRunTrace>();
  const [selectedMember, setSelectedMember] = useState<string>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [live, setLive] = useState<'connecting' | 'running' | 'cancelling'>();
  const [report, setReport] = useState<string>();
  const [profiles, setProfiles] = useState<OrganizationProfileSummary[]>();
  const [profileState, setProfileState] = useState('');
  const connection = useRef<{ socket: WebSocket; id: string; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const profileConnection = useRef<{ socket: WebSocket; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);

  useEffect(() => () => {
    const active = connection.current;
    if (active) {
      clearTimeout(active.timer);
      connection.current = undefined;
      active.socket.close();
    }
    if (profileConnection.current) {
      clearTimeout(profileConnection.current.timer);
      profileConnection.current.socket.close();
      profileConnection.current = undefined;
    }
  }, []);

  function refreshProfiles(): void {
    if (profileConnection.current) return;
    const socket = new WebSocket(wsUrl);
    const id = crypto.randomUUID();
    const finish = (message: string, entries?: OrganizationProfileSummary[]) => {
      if (profileConnection.current?.socket !== socket) return;
      clearTimeout(profileConnection.current.timer);
      profileConnection.current = undefined;
      socket.close();
      setProfiles(entries);
      setProfileState(message);
    };
    setProfileState('正在读取宿主能力目录…');
    profileConnection.current = { socket, timer: setTimeout(() => finish('读取宿主能力目录超时。'), 8000) };
    socket.onopen = () => socket.send(JSON.stringify({ type: 'organization_profiles', request_id: id }));
    socket.onclose = () => finish('无法读取宿主能力目录：连接已断开。');
    socket.onmessage = (event) => {
      try {
        const { type, payload } = JSON.parse(String(event.data)) as { type: string; payload?: OrganizationLiveReply };
        if (type !== 'ORGANIZATION_LIVE' || payload?.request_id !== id) return;
        if (payload.status === 'profiles') finish(payload.profiles.length ? `可选配置：${payload.profiles.length} 项` : '宿主尚未配置能力目录。', payload.profiles);
        else if (payload.status === 'rejected') finish(payload.message);
      } catch (cause) {
        finish(cause instanceof Error ? cause.message : '无法解析宿主能力目录。');
      }
    };
  }

  function start(): void {
    if (connection.current) return;
    setError('');
    setTrace(undefined);
    setReport(undefined);
    setSelectedMember(undefined);
    const socket = new WebSocket(wsUrl);
    const id = crypto.randomUUID();
    const finish = (message = '') => {
      const active = connection.current;
      if (active?.socket !== socket) return;
      clearTimeout(active.timer);
      connection.current = undefined;
      socket.close();
      setLive(undefined);
      setError(message);
    };
    connection.current = { socket, id, timer: setTimeout(() => finish('连接组织运行后端超时，不会自动重发。'), 8000) };
    setLive('connecting');
    socket.onopen = () => {
      const active = connection.current;
      if (active?.socket !== socket) return;
      clearTimeout(active.timer);
      active.timer = setTimeout(() => finish('未收到组织运行终态，已断开连接并请求中止。'), 125_000);
      socket.send(JSON.stringify({ type: 'organization_start', request_id: id, json: draft }));
    };
    socket.onclose = () => finish('组织运行连接已断开，后端将请求取消，不会自动重发。');
    socket.onmessage = (event) => {
      if (connection.current?.socket !== socket) return;
      try {
        const { type, payload } = JSON.parse(String(event.data)) as { type: string; payload?: OrganizationLiveReply };
        if (type !== 'ORGANIZATION_LIVE' || payload?.request_id !== id) return;
        if (payload.status === 'running') setLive('running');
        else if (payload.status === 'rejected') finish(payload.message);
        else if (payload.status === 'finished') {
          setTrace(parseOrganizationRunTrace(payload.trace));
          setReport(payload.report);
          finish();
        }
      } catch (cause) {
        finish(cause instanceof Error ? cause.message : '无法读取组织运行消息。');
      }
    };
  }

  function cancel(): void {
    const active = connection.current;
    if (!active || active.socket.readyState !== WebSocket.OPEN) return;
    setLive('cancelling');
    active.socket.send(JSON.stringify({ type: 'organization_cancel', request_id: active.id }));
  }

  async function importTrace(file: File): Promise<void> {
    setTrace(undefined);
    setReport(undefined);
    setSelectedMember(undefined);
    setError('');
    setLoading(true);
    try {
      if (file.size > ORGANIZATION_TRACE_MAX_BYTES) throw new Error('组织运行记录超过 1 MiB。');
      let data: unknown;
      const text = await file.text();
      try { data = JSON.parse(text); }
      catch (cause) { if (!(cause instanceof SyntaxError)) throw cause; throw new Error('文件不是有效的 JSON。'); }
      setTrace(parseOrganizationRunTrace(data));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取组织运行记录。');
    } finally {
      setLoading(false);
    }
  }

  const graph = useMemo(() => {
    if (!trace) return undefined;
    const members = new Set([trace.root]);
    const recruits = new Map<string, Set<string>>();
    const recruited = new Set<string>();
    for (const { action, status, member, target } of trace.events) {
      members.add(member);
      if (!target) continue;
      members.add(target);
      if (action !== 'recruit' || status !== 'applied') continue;
      const children = recruits.get(member) ?? new Set<string>();
      children.add(target);
      recruits.set(member, children);
      recruited.add(target);
    }
    const nodes = new Map<string, { x: number; y: number; parent?: string }>();
    let width = 172;
    // Visit roots first; the second pass also handles cycles in imported records without recursion.
    const starts = [trace.root, ...[...members].filter((member) => !recruited.has(member)), ...members];
    for (const start of starts) {
      if (nodes.has(start)) continue;
      const pending: { member: string; depth: number; parent?: string }[] = [{ member: start, depth: 0 }];
      while (pending.length) {
        const next = pending.pop();
        if (!next || nodes.has(next.member)) continue;
        const x = 24 + next.depth * 30;
        nodes.set(next.member, { x, y: 28 + nodes.size * 44, parent: next.parent });
        width = Math.max(width, x + 148);
        for (const child of [...(recruits.get(next.member) ?? [])].reverse()) {
          if (!nodes.has(child)) pending.push({ member: child, depth: next.depth + 1, parent: next.member });
        }
      }
    }
    const extraRelations = [...recruits].flatMap(([member, children]) => [...children].flatMap((target) =>
      nodes.get(target)?.parent === member ? [] : [{ member, target }]));
    return { nodes, width, extraRelations, hasRecruits: recruits.size > 0 };
  }, [trace]);
  const visibleEvents = trace?.events.map((event, index) => ({ ...event, index })).filter(({ member, target }) =>
    selectedMember === undefined || member === selectedMember || target === selectedMember) ?? [];
  const oversized = new TextEncoder().encode(draft).byteLength > MAX_ORGANIZATION_RUN_BYTES;
  const configuration = editableRun(draft);
  const saveDraft = (next: EditableRun) => setDraft(JSON.stringify(next, null, 2));
  const first = configuration?.blueprint.members.find((member) => member.id === configuration.root);
  return <div className="chat-organization-review">
    <details className="chat-organization-card">
      <summary>启动模型组织运行</summary>
      <p>先排好角色与权限，再交给模型执行。成员任务和上下文会发给该成员所用的模型。关闭大厅或断开连接会请求取消。</p>
      <div className="chat-organization-actions">
        <button type="button" className="ghost-button" disabled={live !== undefined || draft.trim() !== ''} onClick={() => setDraft(JSON.stringify(example, null, 2))}>载入虚构盘点示例</button>
        <button type="button" className="ghost-button" onClick={refreshProfiles}>读取宿主能力配置</button>
        {profileState && <span role="status">{profileState}</span>}
      </div>
      {configuration && <fieldset disabled={live !== undefined} className="chat-organization-setup">
        <legend>组织配置</legend>
        <div className="chat-organization-fields">
          <label>启动成员<select value={configuration.root} onChange={(event) => saveDraft({ ...configuration, root: event.target.value })}>
            {configuration.blueprint.members.map(({ id }, index) => <option key={index} value={id}>{id}</option>)}
          </select></label>
          <label>成员上限<input type="number" min={1} max={16} value={configuration.memberLimit} onChange={(event) => saveDraft({ ...configuration, memberLimit: Number(event.target.value) })} /></label>
          <label>轮次上限<input type="number" min={1} max={64} value={configuration.turnLimit} onChange={(event) => saveDraft({ ...configuration, turnLimit: Number(event.target.value) })} /></label>
        </div>
        <p>{configuration.blueprint.groups.length} 个组 · {configuration.blueprint.members.length} 名初始成员 · {configuration.blueprint.grants.length} 条授权</p>
        {configuration.blueprint.members.map((member, index) => {
          const binding = profiles?.find(({ id }) => id === member.capability);
          return <div className="chat-organization-member" key={index}>
            <div><strong>{member.id}</strong><small>{member.group} · {member === first ? '启动成员' : '初始成员'}</small></div>
            <label htmlFor={`organization-capability-${index}`}>模型与能力 · {member.id}</label>
            <select id={`organization-capability-${index}`} value={member.capability ?? ''} onChange={(event) => {
              const capability = event.target.value;
              saveDraft({ ...configuration, blueprint: { ...configuration.blueprint, members: configuration.blueprint.members.map((entry, i) => {
                if (i !== index) return entry;
                const next = { ...entry };
                if (capability) next.capability = capability;
                else delete next.capability;
                return next;
              }) } });
            }}>
              <option value="">默认模型 · 仅组织指令</option>
              {member.capability && !binding && <option value={member.capability}>{member.capability} · 尚未核对</option>}
              {profiles?.map(({ id, route, model }) => <option key={id} value={id}>{id} · {route === 'local' ? '本机' : '默认'}{model ? ` · ${model}` : ''}</option>)}
            </select>
            {binding && <small>额外工具：{binding.tools.join('、') || '无'} · 可分配给获准招募的成员：{binding.assign.join('、') || '无'}</small>}
            <p>{member.goal}</p>
          </div>;
        })}
      </fieldset>}
      <details className="chat-organization-json">
        <summary>高级 JSON · 编辑成员、分组、授权和表决</summary>
        <label>组织运行配置 JSON <textarea rows={8} value={draft} disabled={live !== undefined} onChange={(event) => setDraft(event.target.value)} spellCheck={false} /></label>
      </details>
      <button type="button" className="primary-button" disabled={loading || live !== undefined || !configuration || oversized} onClick={start}>启动组织运行</button>
      {live && <button type="button" className="ghost-button" disabled={live !== 'running'} onClick={cancel}>取消组织运行</button>}
      {live && <p role="status">{live === 'connecting' ? '正在连接…' : live === 'running' ? '组织正在运行…' : '正在取消，等待后端确认…'}</p>}
      {oversized && <p role="alert">组织运行配置超过 16 KiB。</p>}
      {draft.trim() && !configuration && <p role="alert">请在高级 JSON 中提供启动成员、预算、分组、成员和授权列表。</p>}
    </details>
    <div className="chat-organization-card"><label>组织运行记录 <input type="file" accept=".json,application/json" disabled={loading || live !== undefined} onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      if (file) void importTrace(file);
      event.currentTarget.value = '';
    }} /></label><p>导入 <code>--public-trace</code> 导出的记录，只在本地回放，不启动模型。</p></div>
    {error && <p className="chat-error" role="alert">{error}</p>}
    {report && <details><summary>启动成员报告（模型输出，未验收）</summary><pre>{report}</pre></details>}
    {trace && graph && <>
      <div className="chat-organization-result" role="status" data-status={trace.status}>
        <strong>{statusLabels[trace.status]}</strong><span>启动成员：{trace.root}</span><span>{graph.nodes.size} 名已记录成员 · {trace.events.length} 条事件</span><small>不代表业务验收通过</small>
      </div>
      <div className="chat-collaboration-grid">
        <section aria-labelledby="organization-review-recruits">
          <h3 id="organization-review-recruits">招募关系</h3>
          <p className="chat-collaboration-legend">{graph.hasRecruits ? '连线：成功招募；无连线：未记录招募来源。' : '没有成功招募的记录。'} 选择成员筛选事件。</p>
          <div className="chat-collaboration-scroll" role="region" aria-label="组织成员关系图" tabIndex={0}>
            <div className="chat-collaboration-diagram chat-organization-diagram" style={{ width: graph.width, height: graph.nodes.size * 44 + 12 }}>
              <svg width="100%" height="100%" aria-hidden="true" focusable="false">
                {[...graph.nodes].map(([member, { x, y, parent }]) => {
                  const source = parent === undefined ? undefined : graph.nodes.get(parent);
                  if (!source) return null;
                  return <path key={member} data-connected={selectedMember !== undefined && (member === selectedMember || parent === selectedMember)}
                    d={`M ${source.x + 12} ${source.y + 16} V ${y} H ${x} m -4 -4 l 4 4 l -4 4`} />;
                })}
              </svg>
              <ul aria-label="组织成员">
                {[...graph.nodes].map(([member, { x, y, parent }]) => <li key={member} style={{ left: x, top: y }}>
                  <button type="button" title={member} aria-label={member} aria-pressed={member === selectedMember}
                    aria-describedby={parent === undefined ? undefined : `organization-recruited-${member}`}
                    onClick={() => setSelectedMember((current) => current === member ? undefined : member)}>
                    <strong>{member}</strong>
                  </button>
                  {parent !== undefined && <span hidden id={`organization-recruited-${member}`}>由 {parent} 招募</span>}
                </li>)}
              </ul>
            </div>
          </div>
          {graph.extraRelations.length > 0 && <details>
            <summary>无法在层级图中表示的招募关系</summary>
            <ul>{graph.extraRelations.map(({ member, target }) => <li key={`${member}:${target}`}>{member} → {target}</li>)}</ul>
          </details>}
        </section>
        <section className="chat-collaboration-detail" aria-labelledby="organization-review-events">
          <h3 id="organization-review-events">运行事件</h3>
          <div className="chat-organization-event-filter">
            <span role="status">{selectedMember && <><strong>{selectedMember}</strong> · </>}{visibleEvents.length} 条事件</span>
            {selectedMember && <button type="button" className="ghost-button" onClick={() => setSelectedMember(undefined)}>显示全部事件</button>}
          </div>
          {visibleEvents.length === 0 ? <p>{selectedMember ? '没有与该成员相关的公开事件。' : '没有可展示的事件。'}</p> : <ol className="chat-organization-events">
            {visibleEvents.map(({ member, action, status, target, index }) => <li key={index} value={index + 1}>
              <strong>{member}</strong> · {actionLabels[action]}{target && <> · {target}</>}：{
                status === 'waiting' ? '开始等待' : status === 'denied' ? '被拒绝' : status === 'failed' ? '未收到回报' : action === 'wait_message' ? '已收到回报' : '已执行'}
            </li>)}
          </ol>}
        </section>
      </div>
    </>}
  </div>;
}
