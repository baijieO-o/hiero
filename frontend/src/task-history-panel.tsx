import { useEffect, useRef, useState, type ReactElement } from 'react';

const STATUS_LABELS = { running: '运行中', completed: '已结束', failed: '失败', interrupted: '已中断' };

interface TaskHistoryEntry {
  task_id: string;
  goal: string;
  workspace_path: string;
  status: keyof typeof STATUS_LABELS;
  last_state: string;
  updated_at: string;
  resume: { allowed: true } | { allowed: false; reason: string };
}

type ResumeResult = { task_id: string; status: 'completed' | 'failed'; summary: string };
type HistoryEvent = { type: 'TASK_HISTORY'; payload: { tasks: TaskHistoryEntry[] } | { error: string } }
  | { type: 'TASK_RESUME_RESULT'; payload: ResumeResult };

export function TaskHistoryPanel({ wsUrl }: { wsUrl: string }): ReactElement {
  const socketRef = useRef<WebSocket | null>(null);
  const pendingRef = useRef<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskHistoryEntry[] | null>(null);
  const [result, setResult] = useState<ResumeResult | null>(null);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);

  useEffect(() => {
    const socket = new WebSocket(wsUrl);
    socketRef.current = socket;
    socket.onopen = () => {
      setConnected(true);
      socket.send(JSON.stringify({ type: 'task_history' }));
    };
    socket.onmessage = (event) => {
      let message: HistoryEvent;
      try { message = JSON.parse(String(event.data)) as HistoryEvent; }
      catch { setError('无法读取后端消息。请刷新任务历史。'); return; }
      if (message.type === 'TASK_HISTORY') {
        if ('error' in message.payload) {
          setError(message.payload.error);
          setTasks(null);
        } else if (Array.isArray(message.payload.tasks) && message.payload.tasks.every((task) => typeof task.resume?.allowed === 'boolean')) {
          setTasks(message.payload.tasks);
          setError('');
        } else {
          setTasks(null);
          setError('当前后端不支持任务恢复状态。请升级并重启后端。');
        }
      } else if (message.type === 'TASK_RESUME_RESULT' && message.payload.task_id === pendingRef.current) {
        pendingRef.current = null;
        setPending(null);
        setResult(message.payload);
        socket.send(JSON.stringify({ type: 'task_history' }));
      }
    };
    socket.onclose = () => {
      setConnected(false);
      setConfirmId(null);
      setTasks(null);
      setError(pendingRef.current ? '连接已断开，恢复结果未知。请重新连接查看任务状态，不会自动重发恢复请求。' : '未连接到后端。');
      pendingRef.current = null;
      setPending(null);
    };
    return () => {
      socketRef.current = null;
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    };
  }, [wsUrl, connectionAttempt]);

  const refresh = () => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      setConfirmId(null);
      socket.send(JSON.stringify({ type: 'task_history' }));
    } else if (socket?.readyState !== WebSocket.CONNECTING) {
      setError('');
      setConnectionAttempt((attempt) => attempt + 1);
    }
  };

  const resume = (task: TaskHistoryEntry) => {
    const socket = socketRef.current;
    if (!task.resume.allowed || confirmId !== task.task_id || pendingRef.current !== null) return;
    if (socket?.readyState !== WebSocket.OPEN) {
      setError('未连接到后端，未发出恢复请求。');
      return;
    }
    setConfirmId(null);
    setResult(null);
    pendingRef.current = task.task_id;
    setPending(task.task_id);
    socket.send(JSON.stringify({ type: 'task_resume', task_id: task.task_id }));
  };

  return <section className="panel-content">
    <div className="settings-domain">
      <h3>任务历史</h3>
      <p className="settings-hint">本实例最近 50 条独立任务记录，不含聊天。重启不会自动恢复任务；已结束不代表验收通过。</p>
      <button type="button" className="ghost-button" onClick={refresh}>{connected ? '刷新' : '重新连接'}</button>
      {error && <p role="alert" className="settings-error">{error}</p>}
      {tasks === null && !error && <p className="chat-empty" role="status">正在读取任务历史…</p>}
      {tasks?.length === 0 && <p className="chat-empty">还没有独立任务记录。</p>}
      <ul className="settings-schedule-list">
        {tasks?.map((task) => <li key={task.task_id} className="settings-row">
          <span>
            <strong>{task.goal}</strong>
            <small>{STATUS_LABELS[task.status]} · {task.last_state} · {new Date(task.updated_at).toLocaleString()}</small>
            <small>{task.workspace_path}</small>
            <small>任务 ID：{task.task_id}</small>
            {!task.resume.allowed && <small>不可恢复：{task.resume.reason}</small>}
            {pending === task.task_id && <small role="status">已请求恢复，等待结果。若出现工具审批，请先处理审批。</small>}
            {result?.task_id === task.task_id && <small role={result.status === 'failed' ? 'alert' : 'status'}>{result.status === 'failed' ? '恢复失败：' : '恢复结果：'}{result.summary}</small>}
            {confirmId === task.task_id && task.resume.allowed && <small>确认按原任务契约继续执行？请先核对中断前可能已发生的文件修改或其他副作用。</small>}
          </span>
          {task.resume.allowed && <span className="settings-schedule-actions">
            {confirmId === task.task_id ? <>
              <button type="button" className="primary-button" onClick={() => resume(task)}>确认恢复</button>
              <button type="button" className="ghost-button" onClick={() => setConfirmId(null)}>取消</button>
            </> : <button type="button" className="ghost-button" disabled={!connected || pending !== null} onClick={() => setConfirmId(task.task_id)}>恢复任务</button>}
          </span>}
        </li>)}
      </ul>
    </div>
  </section>;
}
