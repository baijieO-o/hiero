import { AgentExecutor, HandoffRequiredError, type ReActResult } from './agent-executor.js';
import type { ModelMessage, ModelToolDefinition } from './model-gateway.js';
import type { EvidenceRecord, HandoffDocument, TaskContract } from './contracts.js';
import { AgentState, AgentStateMachine, type StateTransition } from './state-machine.js';
import { ContextManager } from './context-manager.js';
import { runVerification, type VerificationResult } from './verification.js';
import { appendRegressionCases, formatRegressionContext, listRegressionCases } from './regression-store.js';
import { appendReflection, formatReflectionContext, listReflections } from './reflection-store.js';
import { parsePlanDag, runPlanDag, type PlanDag, type PlanTask } from './plan-dag.js';

export interface WorkflowTransition { (to: AgentState, verified?: boolean): StateTransition; }
export interface HandoffRequest {
  completed_steps?: string[];
  decisions_and_rationale?: { decision: string; reason: string }[];
  next_steps?: string[];
  active_mcp_servers?: string[];
  deferred_tool_subset?: string[];
  mrtr_pending?: boolean;
  human_modified_files?: string[];
}
export interface AutomaticHandoffResult { handoff: HandoffDocument; usedTokens: number; }
export interface WorkflowOutcome extends ReActResult {
  /** Set when verification passed, so the caller can report the Verify result. */
  verification: VerificationResult;
  /** Number of Rewind→Plan retries performed before this outcome. */
  retries: number;
}

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(['write_file', 'edit_file']);

export interface WorkflowOptions {
  transition?: WorkflowTransition;
  onHandoff?: (document: HandoffDocument) => void;
  onVerification?: (result: VerificationResult) => void;
  /** Runs Verify. Defaults to running `cmd:` acceptance criteria in the workspace. */
  verify?: (task: TaskContract) => Promise<VerificationResult>;
  /** Restores file writes made by the failed attempt. Rewind is a no-op when omitted. */
  rewind?: () => Promise<void>;
  /** Maximum Rewind→Plan retries after a failed verification or execution. */
  maxRetries?: number;
  /**
   * Asks the Planner for a task DAG and runs it layer by layer. Falls back to linear Exec when the plan is not a valid DAG.
   */
  useDagPlan?: boolean;
  /** Upper bound on parallel read-only DAG tasks. */
  maxParallel?: number;
  /** Called when a DAG task starts (`running`) and when it ends (`completed` or `failed`). */
  onDagTask?: (event: DagTaskEvent) => void;
  /** Persists the linear Exec history after each tool-call batch. DAG runs are not checkpointed. */
  onCheckpoint?: ((messages: readonly ModelMessage[], evidence: readonly EvidenceRecord[]) => void | Promise<void>) | undefined;
  /** Continues an interrupted linear Exec from its last checkpoint. Planning is skipped for the first attempt. */
  resume?: { messages: readonly unknown[]; evidence: readonly unknown[] } | undefined;
  /**
   * Runs Verify after each tool-call batch that wrote files. Failures are fed back to the model so it can fix them
   * in the same attempt. The final Verify still runs once the task ends.
   */
  stepVerify?: boolean;
}

export interface DagTaskEvent {
  task_id: string;
  goal: string;
  read_only: boolean;
  status: 'running' | 'completed' | 'failed';
  error?: string;
}

function tryParsePlanDag(content: string): PlanDag | undefined {
  try {
    return parsePlanDag(content);
  } catch {
    return undefined;
  }
}

export const DEFAULT_MAX_RETRIES = 2;

export class AgentWorkflow {
  private readonly transitionState: WorkflowTransition;
  private readonly options: WorkflowOptions;
  public constructor(private readonly machine: AgentStateMachine, private readonly executor: AgentExecutor, transition?: WorkflowTransition, onHandoff?: (document: HandoffDocument) => void, options: WorkflowOptions = {}) {
    this.transitionState = transition ?? ((to, verified) => this.machine.transition(to, verified));
    this.options = onHandoff && !options.onHandoff ? { ...options, onHandoff } : options;
  }

  /**
   * Runs Plan → Exec → Verify. A failed Exec or Verify rewinds file writes and replans, up to maxRetries times.
   * When retries are exhausted the task is handed off instead of failing silently.
   */
  public async run(task: TaskContract, goal: string, tools: readonly ModelToolDefinition[] = []): Promise<WorkflowOutcome | AutomaticHandoffResult> {
    const maxRetries = this.options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const verify = this.options.verify ?? ((t: TaskContract) => runVerification({ workspacePath: t.workspace_path, acceptanceCriteria: t.acceptance_criteria, permissionMode: t.permission_mode }));
    let retries = 0;
    let lastFailure = '';
    let previousFailure = '';
    let resume = this.options.resume;
    for (;;) {
      try {
        let result: ReActResult;
        if (resume) {
          const resumed = resume;
          resume = undefined;
          this.transitionState(AgentState.Exec);
          result = await this.executor.exec(task, goal, tools, { resume: resumed, onCheckpoint: this.options.onCheckpoint, onStep: this.stepVerifier(task) });
        } else {
          const regressionContext = formatRegressionContext(await listRegressionCases(task.workspace_path).catch(() => []));
          const reflectionContext = formatReflectionContext(await listReflections(task.workspace_path).catch(() => []));
          const withRegressions = [goal, regressionContext, reflectionContext].filter(Boolean).join('\n\n');
          const planGoal = previousFailure ? `${withRegressions}\n\nThe previous attempt failed. Fix these problems:\n${previousFailure}` : withRegressions;
          const planned = await this.executor.planWithCapabilities(task, planGoal, tools, { dag: this.options.useDagPlan === true });
          this.transitionState(AgentState.Exec);
          const dag = this.options.useDagPlan ? tryParsePlanDag(planned.response.content) : undefined;
          result = dag
            ? await this.execDag(task, dag, planned.tools)
            : await this.executor.exec(task, planned.response.content || planGoal, planned.tools, { onCheckpoint: this.options.onCheckpoint, onStep: this.stepVerifier(task) });
        }
        this.transitionState(AgentState.Verify);
        const verification = await verify(task);
        this.options.onVerification?.(verification);
        if (verification.verified !== false) return { ...result, verification, retries };
        const failed = verification.checks.filter((check) => check.status === 'failed');
        await appendRegressionCases(task.workspace_path, task.task_id, failed.flatMap((check) => check.command && check.failureKind
          ? [{ command: check.command, failure_kind: check.failureKind, error_summary: check.errorSummary ?? check.reason ?? '' }]
          : [])).catch(() => undefined);
        lastFailure = failed.map((check) => check.criterion).join('; ');
        previousFailure = failed.map((check) => `- ${check.criterion}\n${check.guidance ? `[${check.failureKind}] ${check.guidance}\n` : ''}${check.errorSummary ?? check.reason ?? ''}`).join('\n');
        await appendReflection(task.workspace_path, task.task_id, retries + 1, previousFailure).catch(() => undefined);
      } catch (cause) {
        if (cause instanceof HandoffRequiredError) {
          const document = await this.handoff(task, goal, { completed_steps: ['Context limit checked before model request.'], next_steps: ['Resume the task from the saved handoff document.'] });
          this.options.onHandoff?.(document);
          return { handoff: document, usedTokens: cause.usedTokens };
        }
        if (this.machine.state !== AgentState.Exec && this.machine.state !== AgentState.Verify) throw cause;
        if (cause instanceof Error && 'code' in cause && (cause as { code?: unknown }).code === 'MOD-004' && cause.message.includes('maximum ReAct turns')) throw cause;
        lastFailure = cause instanceof Error ? cause.message : String(cause);
        previousFailure = lastFailure;
        await appendReflection(task.workspace_path, task.task_id, retries + 1, previousFailure).catch(() => undefined);
      }
      // Rewinding and replanning would discard the interruption history and could repeat an unknown effect.
      if (this.options.resume || retries >= maxRetries) {
        const document = await this.handoff(task, goal, { completed_steps: [`Verification failed after ${retries + 1} attempt(s): ${lastFailure}`], next_steps: ['Review the failed checks and resume from the handoff checkpoint.'] });
        this.options.onHandoff?.(document);
        return { handoff: document, usedTokens: 0 };
      }
      retries += 1;
      this.transitionState(AgentState.Rewind);
      await this.options.rewind?.();
      this.transitionState(AgentState.Plan);
    }
  }
  /** Runs each DAG task through the executor, passing dependency outputs as context. Evidence is merged across tasks. */
  /**
   * Builds the per-batch hook for Exec. It only runs Verify when a write tool succeeded since the last check,
   * so read-only batches cost nothing. Returns feedback for the model when a check fails.
   */
  private stepVerifier(task: TaskContract): ((evidence: readonly EvidenceRecord[]) => Promise<string | undefined>) | undefined {
    if (!this.options.stepVerify) return undefined;
    let checked = 0;
    return async (evidence) => {
      const fresh = evidence.slice(checked);
      checked = evidence.length;
      if (!fresh.some((record) => record.success && WRITE_TOOL_NAMES.has(record.tool_name))) return undefined;
      const verify = this.options.verify ?? ((t: TaskContract) => runVerification({ workspacePath: t.workspace_path, acceptanceCriteria: t.acceptance_criteria, permissionMode: t.permission_mode }));
      const result = await verify(task);
      this.options.onVerification?.(result);
      if (result.verified !== false) return undefined;
      const failed = result.checks.filter((check) => check.status === 'failed');
      return `Step verification failed. Fix the workspace before continuing:\n${failed.map((check) => `- ${check.criterion}: ${check.errorSummary ?? check.reason ?? 'failed'}`).join('\n')}`;
    };
  }

  private async execDag(task: TaskContract, dag: PlanDag, tools: readonly ModelToolDefinition[]): Promise<ReActResult> {
    const evidence: ReActResult['evidence'] = [];
    const messages: ReActResult['messages'] = [];
    const outputText = new Map<string, string>();
    let last: ReActResult | undefined;
    await runPlanDag(dag, async (planTask: PlanTask) => {
      const upstream = planTask.depends_on.map((dep) => `${dep}: ${outputText.get(dep) ?? ''}`).join('\n');
      const goal = upstream ? `${planTask.goal}\n\nResults of prerequisite tasks:\n${upstream}` : planTask.goal;
      const report = (status: DagTaskEvent['status'], error?: string) => this.options.onDagTask?.({
        task_id: planTask.id,
        goal: planTask.goal,
        read_only: planTask.read_only,
        status,
        ...(error ? { error } : {}),
      });
      report('running');
      let result: ReActResult;
      try {
        result = await this.executor.exec(task, goal, tools, { readOnly: planTask.read_only });
      } catch (cause) {
        report('failed', cause instanceof Error ? cause.message : String(cause));
        throw cause;
      }
      report('completed');
      evidence.push(...result.evidence);
      messages.push(...result.messages);
      last = result;
      const text = result.response.content ?? '';
      outputText.set(planTask.id, text);
      return text;
    }, this.options.maxParallel === undefined ? {} : { maxParallel: this.options.maxParallel });
    if (!last) throw new Error('Plan DAG contained no tasks.');
    return { ...last, evidence, messages };
  }

  public async handoff(task: TaskContract, goal: string, request: HandoffRequest = {}): Promise<HandoffDocument> {
    const document: HandoffDocument = {
      checkpoint_id: `${task.task_id}-${Date.now()}`, task_goal: goal,
      completed_steps: request.completed_steps ?? [], current_state: AgentState.Handoff,
      decisions_and_rationale: request.decisions_and_rationale ?? [], next_steps: request.next_steps ?? ['Resume from the handoff checkpoint.'],
      active_mcp_servers: request.active_mcp_servers ?? [], deferred_tool_subset: request.deferred_tool_subset ?? [],
      mrtr_pending: request.mrtr_pending ?? false, human_modified_files: request.human_modified_files ?? [],
    };
    await new ContextManager(task.workspace_path).save(document);
    if (this.machine.state !== AgentState.Handoff) this.transitionState(AgentState.Handoff);
    return document;
  }
}
