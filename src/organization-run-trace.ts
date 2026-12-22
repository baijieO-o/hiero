export const ORGANIZATION_TRACE_MAX_BYTES = 1024 * 1024;
export const ORGANIZATION_MEMBER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const actions = ['recruit', 'wait_message', 'stop'] as const;
const eventStatuses = ['waiting', 'applied', 'denied', 'failed'] as const;
const runStatuses = ['settled', 'blocked', 'turn_limit', 'cancelled', 'failed'] as const;

export type OrganizationRunEvent = {
  member: string;
  action: typeof actions[number];
  status: typeof eventStatuses[number];
  target?: string;
};

export type OrganizationRunTrace = {
  format: 'hiero-organization-trace-v1';
  root: string;
  status: typeof runStatuses[number];
  events: OrganizationRunEvent[];
};

export function parseOrganizationRunTrace(value: unknown): OrganizationRunTrace {
  const record = (input: unknown): input is Record<string, unknown> => typeof input === 'object' && input !== null && !Array.isArray(input);
  const id = (input: unknown): input is string => typeof input === 'string' && ORGANIZATION_MEMBER_ID.test(input);
  if (!record(value) || value.format !== 'hiero-organization-trace-v1' || !id(value.root) || !Array.isArray(value.events)) {
    throw new Error('不是受支持的组织运行记录。请使用 CLI 的 --public-trace 导出。');
  }
  const status = runStatuses.find((item) => item === value.status);
  if (!status) throw new Error('组织运行状态无效。');
  const events = value.events.map((event: unknown, index): OrganizationRunEvent => {
    if (record(event)) {
      const action = actions.find((item) => item === event.action);
      const status = eventStatuses.find((item) => item === event.status);
      if (id(event.member) && action && status && (status === 'denied' ? event.target === undefined : id(event.target)) &&
          (action === 'wait_message' || status === 'applied' || status === 'denied')) {
        return { member: event.member, action, status, ...(typeof event.target === 'string' ? { target: event.target } : {}) };
      }
    }
    throw new Error(`组织运行记录的第 ${index + 1} 个事件无效。`);
  });
  return { format: value.format, root: value.root, status, events };
}
