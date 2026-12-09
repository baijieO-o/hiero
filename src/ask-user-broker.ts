import { randomUUID } from 'node:crypto';
import type { ApprovalContext } from './approval-broker.js';

export type AskUserFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi';

export interface AskUserField {
  key: string;
  type: AskUserFieldType;
  title: string;
  description?: string;
  options?: { value: string; label: string }[];
}

export type AskUserRequest = {
  ask_id: string;
  message: string;
  fields: AskUserField[];
  request_id?: string | undefined;
  conversation_id?: string | undefined;
  workspace?: string | undefined;
  deadline?: number | undefined;
};

export type AskUserResult =
  | { status: 'submitted'; values: Record<string, unknown> }
  | { status: 'declined' }
  | { status: 'cancelled' };

interface PendingAsk {
  request: AskUserRequest;
  resolve: (result: AskUserResult) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

/** Holds ask_user questions until the operator answers, declines, or they time out (treated as cancelled). */
export class AskUserBroker {
  private readonly pending = new Map<string, PendingAsk>();

  public constructor(
    private readonly notify: (request: AskUserRequest) => void,
    private readonly timeoutMs = 120_000,
    private readonly onSettled?: (askId: string) => void,
  ) {}

  public ask(message: string, fields: AskUserField[], context?: ApprovalContext): Promise<AskUserResult> {
    if (context?.signal.aborted) return Promise.resolve({ status: 'cancelled' });
    const request: AskUserRequest = { ask_id: randomUUID(), message, fields, deadline: Date.now() + this.timeoutMs,
      ...(context ? { request_id: context.request_id, conversation_id: context.conversation_id, workspace: context.workspace } : {}) };
    return new Promise<AskUserResult>((resolve) => {
      const timer = setTimeout(() => this.settle(request.ask_id, { status: 'cancelled' }), this.timeoutMs);
      const cancel = () => this.settle(request.ask_id, { status: 'cancelled' });
      context?.signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(request.ask_id, { request, resolve, timer, cleanup: () => context?.signal.removeEventListener('abort', cancel) });
      this.notify(request);
    });
  }

  /** Returns false for unknown or already-settled ids, so duplicate replies are ignored. */
  public respond(askId: string, result: AskUserResult): boolean {
    return this.settle(askId, result);
  }

  public pendingRequests(): AskUserRequest[] {
    return [...this.pending.values()].map((entry) => entry.request);
  }

  private settle(askId: string, result: AskUserResult): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    entry.cleanup();
    this.pending.delete(askId);
    entry.resolve(result);
    this.onSettled?.(askId);
    return true;
  }
}
