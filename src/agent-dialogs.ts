import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModelMessage, ModelResponse } from './model-gateway.js';

const text = z.string().trim().optional();
const command = z.strictObject({ action: z.enum(['open', 'send', 'close']), role: text, id: text, message: text });

type Dialog = { messages: ModelMessage[]; turns: number };

export class AgentDialogs {
  private readonly dialogs = new Map<string, Dialog>();

  public async run(raw: string, signal: AbortSignal, complete: (id: string, messages: ModelMessage[]) => Promise<ModelResponse>): Promise<object> {
    try {
      signal.throwIfAborted();
      const parsed = command.safeParse(JSON.parse(raw));
      if (!parsed.success) return { error: 'agent_dialog expects action open, send, or close and only string fields role, id, and message.' };
      const input = parsed.data;
      if (input.action === 'open') {
        if (!input.role) return { error: 'agent_dialog open requires a non-empty role.' };
        const id = randomUUID();
        this.dialogs.set(id, { turns: 0, messages: [{ role: 'system', content: `You are a child agent in a continuing dialogue with the parent. Reply only for your role, using only the messages sent to you. Do not call tools.\n\nRole instructions:\n${input.role}` }] });
        return { id, status: 'ready' };
      }
      const { id } = input;
      if (!id) return { error: `agent_dialog ${input.action} requires a non-empty id.` };
      const dialog = this.dialogs.get(id);
      if (!dialog) return { id, error: 'Unknown or closed dialog in this request.' };
      if (input.action === 'close') {
        this.dialogs.delete(id);
        return { id, status: 'closed', turns: dialog.turns };
      }
      if (!input.message) return { id, error: 'agent_dialog send requires a non-empty message.' };
      const messages: ModelMessage[] = [...dialog.messages, { role: 'user', content: input.message }];
      const reply = await complete(id, messages);
      signal.throwIfAborted();
      const content = reply.content.trim();
      if (reply.tool_calls?.length || !content) return { id, error: 'The child must return a non-empty text reply without tool calls.' };
      dialog.messages = [...messages, { role: 'assistant', content }];
      return { id, status: 'replied', turn: ++dialog.turns, reply: content };
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
}
