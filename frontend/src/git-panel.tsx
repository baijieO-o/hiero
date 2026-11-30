import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { RUNTIME_WS_URL } from './runtime-url';
import { PanelHeader } from './panel-header';

interface GitChange { path: string; status: string }
interface GitStatus { isRepo: boolean; branch?: string; upstream?: string; ahead: number; behind: number; changes: GitChange[] }
interface PushResult { ok: boolean; message: string }
type GitAction = 'git_status' | 'git_diff' | 'git_commit' | 'git_push' | 'git_suggest_message';
interface GitReply { ok: boolean; message?: string; data?: unknown }

/** Sends one git request over a short-lived socket and resolves with the matching GIT_RESULT. */
function requestGit(type: GitAction, workspace: string, extra: Record<string, unknown> = {}): Promise<GitReply> {
  return new Promise((resolve) => {
    const socket = new WebSocket(RUNTIME_WS_URL);
    const finish = (value: GitReply) => { resolve(value); socket.close(); };
    socket.onopen = () => socket.send(JSON.stringify({ type, workspace, ...extra }));
    socket.onerror = () => finish({ ok: false, message: '无法连接后端。' });
    socket.onmessage = (event) => {
      let message: { type?: string; payload?: { action?: string } & GitReply };
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.type !== 'GIT_RESULT' || message.payload?.action !== type) return;
      finish({ ok: message.payload.ok, message: message.payload.message, data: message.payload.data });
    };
  });
}

/** Maps two-letter porcelain codes to a short Chinese label for the change list. */
function statusLabel(status: string): string {
  if (status === '??') return '新增';
  if (status.includes('D')) return '删除';
  if (status.includes('A')) return '新增';
  if (status.includes('R')) return '重命名';
  return '修改';
}

export function GitPanel({ workspace }: { workspace: string }): ReactElement {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState('');
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const reply = await requestGit('git_status', workspace);
    if (!reply.ok) { setNotice(`读取状态失败：${reply.message ?? '未知错误'}`); return; }
    setStatus(reply.data as GitStatus);
  }, [workspace]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!selected) { setDiff(''); return; }
    void requestGit('git_diff', workspace, { path: selected }).then((reply) => setDiff(reply.ok ? String(reply.data ?? '') : ''));
  }, [selected, workspace]);

  /** Fills the textarea with a model draft. The user can still edit it before committing. */
  async function suggestMessage(): Promise<void> {
    setBusy(true);
    const reply = await requestGit('git_suggest_message', workspace);
    setBusy(false);
    const draft = reply.ok ? String(reply.data ?? '') : '';
    if (!draft) { setNotice('未能生成提交说明，请手动填写。'); return; }
    setMessage(draft);
  }

  async function commit(): Promise<void> {
    setBusy(true);
    const reply = await requestGit('git_commit', workspace, { message });
    setBusy(false);
    if (!reply.ok) { setNotice(`提交失败：${reply.message ?? '未知错误'}`); return; }
    setMessage('');
    setNotice(`已提交 ${String(reply.data)}`);
    await refresh();
  }

  async function push(): Promise<void> {
    setBusy(true);
    const reply = await requestGit('git_push', workspace);
    setBusy(false);
    const result = reply.data as PushResult | undefined;
    setNotice(reply.ok ? '推送完成。' : `推送失败：${result?.message ?? reply.message ?? '未知错误'}`);
    await refresh();
  }

  if (status && !status.isRepo) {
    return (
      <section className="git-panel">
        <PanelHeader eyebrow="Git" title="源代码管理" />
        <p className="git-empty">当前工作目录不是 Git 仓库。</p>
      </section>
    );
  }

  const changes = status?.changes ?? [];
  const canPush = Boolean(status) && (status!.ahead > 0 || !status!.upstream);

  return (
    <section className="git-panel">
      <PanelHeader eyebrow="Git" title="源代码管理" />
      <div className="git-toolbar">
        <span className="git-branch">分支：{status?.branch ?? '—'}{status?.upstream ? ` → ${status.upstream}` : ' （未设置上游）'}</span>
        <button type="button" onClick={() => void refresh()} disabled={busy}>刷新</button>
      </div>
      <div className="git-body">
        <ul className="git-changes">
          {changes.length === 0 && <li className="git-empty">没有未提交的改动。</li>}
          {changes.map((change) => (
            <li key={change.path}>
              <button type="button" className={selected === change.path ? 'is-selected' : ''} onClick={() => setSelected(change.path)}>
                <span className="git-status">{statusLabel(change.status)}</span>
                <span className="git-path">{change.path}</span>
              </button>
            </li>
          ))}
        </ul>
        <pre className="git-diff">{selected ? (diff || '（无文本差异）') : '选择一个文件查看差异。'}</pre>
      </div>
      <div className="git-commit">
        <textarea value={message} onChange={(event) => setMessage(event.target.value)} placeholder="提交说明" rows={2} disabled={busy} />
        <div className="git-actions">
          <button type="button" onClick={() => void suggestMessage()} disabled={busy || changes.length === 0}>生成提交说明</button>
          <button type="button" onClick={() => void commit()} disabled={busy || changes.length === 0 || !message.trim()}>提交</button>
          <button type="button" onClick={() => void push()} disabled={busy || !canPush}>推送到 GitHub</button>
        </div>
      </div>
      {notice && <p className="git-notice" role="status">{notice}</p>}
    </section>
  );
}
