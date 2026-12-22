export interface CollaborationTurn<Role extends string, View> {
  role: Role;
  view: View;
}

export interface CollaborationStep<Role extends string> {
  role: Role;
  turn: number;
}

export class CollaborationError<Role extends string> extends Error {
  constructor(
    public readonly status: 'failed' | 'cancelled' | 'turn_limit',
    public readonly completed: readonly CollaborationStep<Role>[],
    public readonly pending: CollaborationStep<Role> | undefined,
    cause: unknown,
  ) {
    super(`Collaboration ${status}${pending ? ` at turn ${pending.turn} (${pending.role})` : ''}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'CollaborationError';
  }
}

export async function runCollaboration<Role extends string, View, Reply, Result>(
  flow: Generator<CollaborationTurn<Role, View>, Result, Reply>,
  roles: ReadonlyMap<Role, (view: View, signal?: AbortSignal) => Promise<Reply>>,
  options: { turnLimit: number; signal?: AbortSignal },
): Promise<{ result: Result; completed: readonly CollaborationStep<Role>[] }> {
  const { signal, turnLimit } = options;
  if (!Number.isSafeInteger(turnLimit) || turnLimit < 1) throw new RangeError('Collaboration turnLimit must be a positive safe integer.');
  const completed: CollaborationStep<Role>[] = [];
  let pending: CollaborationStep<Role> | undefined;
  let status: CollaborationError<Role>['status'] = 'failed';
  try {
    signal?.throwIfAborted();
    let turn = flow.next();
    while (!turn.done) {
      const { role, view } = turn.value;
      pending = { role, turn: completed.length + 1 };
      if (completed.length >= turnLimit) {
        status = 'turn_limit';
        throw new Error(`Turn limit ${turnLimit} reached.`);
      }
      const run = roles.get(role);
      if (!run) throw new Error('No handler registered for this role.');
      const reply = await run(structuredClone(view), signal);
      signal?.throwIfAborted();
      turn = flow.next(structuredClone(reply));
      completed.push(pending);
      pending = undefined;
    }
    return { result: turn.value, completed };
  } catch (cause) {
    throw new CollaborationError(signal?.aborted ? 'cancelled' : status, completed, pending, cause);
  }
}
