import { randomUUID } from 'node:crypto';
import { z, type ZodType } from 'zod';
import { error, type EvidenceRecord, type PermissionMode } from './contracts.js';
import { categoryOf, DEFAULT_CATEGORY_RULES, type CategoryRules } from './tool-category-policy.js';

function deniedError(toolName: string, timedOut: boolean) {
  if (timedOut) {
    return error('GOV-001', 'blocker', `Tool '${toolName}' was not run: the approval request timed out (审批已超时).`, 'Ask again and answer the approval request in time, or switch to a permission mode that does not need approval.');
  }
  return error('GOV-001', 'blocker', `Tool '${toolName}' was denied by the operator.`, 'Choose a different approach or ask for approval again.');
}

/**
 * Where a tool's effects land. `workspace` effects stay inside the task workspace and need approval
 * by default (the `write` category rule); `external` effects (commands, network, deletion) always need approval outside auto.
 */
export type ToolEffect = 'read' | 'workspace' | 'external';

export interface RegisteredTool<TInput, TResult, TExecutable = TInput> {
  name: string;
  inputSchema: ZodType<TInput>;
  execute(input: TExecutable, permissionMode?: PermissionMode): Promise<TResult> | TResult;
  irreversible?: boolean;
  effect?: ToolEffect;
  networkAccess?: boolean;
  /**
   * Optional preview for approval. Runs on the validated model input and returns what the operator sees
   * plus a builder for the executable input from the hunks they accepted. Null means nothing would change.
   */
  review?: (input: TInput, permissionMode?: PermissionMode) => Promise<ReviewPlan<TExecutable>> | ReviewPlan<TExecutable>;
}

export interface ReviewPlan<TExecutable> {
  /** Shown to the operator, e.g. one entry per hunk. */
  preview: unknown;
  /** Hunk ids the operator may accept or reject. */
  hunkIds: number[];
  /** Builds the executable input from the accepted hunk ids, or null when no change remains. */
  apply: (acceptedHunks: ReadonlySet<number>) => TExecutable | null;
}

/** Asks a human to approve an irreversible tool call. `accepted_hunks` limits a reviewed change to chosen hunks. */
export type ApprovalHook = (toolName: string, input: unknown) => Promise<{ approved: boolean; accepted_hunks?: number[] | undefined; timed_out?: boolean | undefined; cancelled?: boolean | undefined }>;

/** A lease lasts for the whole run, so dependent browser/MCP calls cannot be interleaved by another run. */
export class RunResourceLeases {
  private readonly owners = new Map<string, string>();
  private readonly changed = new Set<() => void>();

  public async acquire(resource: string, requestId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const owner = this.owners.get(resource);
      if (!owner || owner === requestId) { this.owners.set(resource, requestId); return; }
      await new Promise<void>((resolve) => {
        const wake = () => { this.changed.delete(wake); signal.removeEventListener('abort', wake); resolve(); };
        this.changed.add(wake);
        signal.addEventListener('abort', wake, { once: true });
      });
    }
    throw new Error('Run cancelled while waiting for a shared resource.');
  }

  public release(requestId: string): void {
    for (const [resource, owner] of this.owners) if (owner === requestId) this.owners.delete(resource);
    for (const wake of [...this.changed]) wake();
  }
}

export class ToolGateway {
  private readonly tools = new Map<string, RegisteredTool<unknown, unknown, unknown>>();
  private approver: ApprovalHook | undefined;
  private breakpoints: ReadonlySet<string> = new Set();
  private categoryRules: CategoryRules = DEFAULT_CATEGORY_RULES;
  private beforeExecute: ((name: string) => Promise<void>) | undefined;

  public constructor(private readonly allowHostFiles = true) {}

  public setBeforeExecute(hook: (name: string) => Promise<void>): void { this.beforeExecute = hook; }

  public setApprover(approver: ApprovalHook | undefined): void {
    this.approver = approver;
  }

  /** Per-category approval rules; `ask` pauses non-read calls for approval outside auto mode. */
  public setCategoryRules(rules: CategoryRules): void {
    this.categoryRules = rules;
  }

  /** Tools that always pause for approval outside `auto` mode, whatever their effect (human-in-the-loop breakpoints). */
  public setBreakpoints(toolNames: Iterable<string>): void {
    this.breakpoints = new Set(toolNames);
  }

  /** Removes a tool so the model never sees it and it cannot be executed. Returns false when the name is unknown. */
  public unregister(toolName: string): boolean {
    return this.tools.delete(toolName);
  }

  public registeredNames(): string[] {
    return [...this.tools.keys()];
  }

  public register<TInput, TResult, TExecutable = TInput>(tool: RegisteredTool<TInput, TResult, TExecutable>): void {
    this.tools.set(tool.name, tool as RegisteredTool<unknown, unknown, unknown>);
  }

  /** MCP tools may have arbitrary external effects, so they are treated as irreversible external tools by default. */
  public registerMcpTool(name: string, schema: ZodType<unknown>, execute: (input: unknown) => Promise<unknown> | unknown, irreversible = true): void {
    this.register({ name, inputSchema: schema, execute, irreversible, effect: 'external' });
  }

  public registerMcpClient(client: { callTool(name: string, args: unknown): Promise<unknown> }, tools: readonly { name: string; inputSchema: unknown }[]): void {
    for (const tool of tools) this.registerMcpTool(tool.name, z.unknown(), (input) => client.callTool(tool.name, input));
  }

  public async execute<TInput, TResult>(
    toolName: string,
    rawInput: unknown,
    intentId: string,
    permissionMode: PermissionMode,
    /** Checked after any approval returns and before the tool runs, so a cancel during approval cannot start a side effect. */
    isCancelled?: () => boolean,
  ): Promise<EvidenceRecord> {
    const tool = this.tools.get(toolName) as RegisteredTool<TInput, TResult, unknown> | undefined;
    if (!tool) throw error('GOV-001', 'blocker', `Tool '${toolName}' is not registered.`, 'Register the tool before attempting execution.');
    const parsed = tool.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw error('GOV-002', 'blocker', `Invalid parameters for tool '${toolName}'.`, 'Correct the tool arguments to match its schema.');
    }

    const categoryAsks = this.categoryRules[categoryOf(tool)] === 'ask';
    const needsApproval = tool.networkAccess === true
      || (tool.irreversible === true && (tool.effect ?? 'external') === 'external')
      || (tool.irreversible === true && permissionMode === 'strict')
      || (categoryAsks && tool.effect !== 'read')
      || this.breakpoints.has(toolName);
    const requiresApproval = needsApproval && permissionMode !== 'auto';
    const filePermission = !this.allowHostFiles && permissionMode === 'auto' ? 'standard' : permissionMode;
    const approver = this.approver;
    if (requiresApproval && !approver) {
      throw error('GOV-001', 'blocker', `Tool '${toolName}' requires approval${this.breakpoints.has(toolName) ? ' (breakpoint)' : ' for irreversible effects'}.`, 'Obtain human approval or use an allowed permission mode.');
    }

    await this.beforeExecute?.(toolName);
    if (isCancelled?.()) throw error('GOV-005', 'blocker', `Tool '${toolName}' was cancelled before it started.`, 'The run was cancelled; no change was made.');

    // Tools with a review always run it, so the executable input is built the same way in every mode.
    let executable: unknown = parsed.data;
    if (tool.review) {
      const plan = await tool.review(parsed.data, filePermission);
      let accepted = new Set(plan.hunkIds);
      if (requiresApproval && approver) {
        const decision = await approver(toolName, { ...parsed.data, review: plan.preview, hunk_ids: plan.hunkIds });
        if (decision.cancelled || isCancelled?.()) throw error('GOV-005', 'blocker', `Tool '${toolName}' was cancelled before it started.`, 'The run was cancelled; no change was made.');
        if (!decision.approved) throw deniedError(toolName, decision.timed_out === true);
        accepted = new Set(decision.accepted_hunks ?? plan.hunkIds);
      }
      const next = plan.apply(accepted);
      if (next === null) {
        throw error('GOV-004', 'blocker', `Tool '${toolName}' made no change: no hunks were accepted or nothing differs. This is not an approval denial.`, 'Re-read the file to confirm its current content. If the change is still needed, propose it again with new hunks.');
      }
      executable = next;
    } else if (requiresApproval && approver) {
      const decision = await approver(toolName, parsed.data);
      if (decision.cancelled || isCancelled?.()) throw error('GOV-005', 'blocker', `Tool '${toolName}' was cancelled before it started.`, 'The run was cancelled; no change was made.');
      if (!decision.approved) throw deniedError(toolName, decision.timed_out === true);
    }

    if (isCancelled?.()) {
      throw error('GOV-005', 'blocker', `Tool '${toolName}' was cancelled before it started.`, 'The run was cancelled; no change was made.');
    }

    try {
      const result = await tool.execute(executable as TInput, filePermission);
      return {
        evidence_id: randomUUID(),
        intent_id: intentId,
        tool_name: toolName,
        result,
        success: true,
        created_at: new Date().toISOString(),
      };
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : undefined;
      throw error('GOV-003', 'degradation', `Tool '${toolName}' failed during execution${reason ? `: ${reason}` : '.'}`, 'Inspect the tool evidence and retry if safe.', reason);
    }
  }
}

export const stringInput = z.object({ value: z.string().min(1) });
