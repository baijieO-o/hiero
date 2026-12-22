import { randomUUID } from 'node:crypto';
import { MAX_HANDOFFS_PER_TASK, type OrganizationPolicy, type SeatGrant } from './organization-policy.js';
import type { OrganizationResourceAccess, OrganizationResourcePermission, OrganizationResources } from './organization-resources.js';
import type { OrganizationTaskStore } from './organization-task-store.js';

export type OrganizationTaskInput = Readonly<{
  seat: string; goal: string; context: readonly string[]; capabilities: readonly string[];
  resources?: readonly OrganizationResourcePermission[];
}>;
type Outcome = Readonly<{ status: 'completed'; result: string } | { status: 'failed' | 'cancelled'; reason: string }>;
export type OrganizationTaskState = Readonly<{
  id: string; parentId: string | null; seat: string; role: string;
} & (Outcome | { status: 'running' })>;
type TaskHandle = Readonly<{ id: string; done: Promise<Outcome> }>;
type Review = Readonly<{ verdict: 'approve' | 'request-changes'; note: string }>;
type Handoff = Readonly<{ id: string; authorId: string; reviewerId: string; text: string; review?: Review }>;
type Submission = Readonly<{ versionId: string; authorId: string; recipientId: string; text: string; reviewIds: readonly string[] }>;
const MAX_HANDOFF_TEXT_BYTES = 16_384;
type Execute = (task: Readonly<{
  id: string; seat: string; role: string; goal: string; context: readonly string[];
  capabilities: readonly string[]; signal: AbortSignal; spawn: (input: OrganizationTaskInput) => TaskHandle;
  addSeat: (templateId: string) => string;
  resources?: OrganizationResourceAccess;
  handoffs: Readonly<{
    send: (reviewers: string | readonly string[], text: string) => string;
    list: () => readonly Handoff[];
    review: (id: string, review: Review) => void;
    submit: (versionId: string, recipientId: string) => void;
  }>;
}>) => Promise<string>;

type Task = {
  id: string;
  runId: string;
  parentId: string | null;
  grant: SeatGrant;
  controller: AbortController;
  resources?: { scope: ReadonlySet<string>; controller: AbortController };
  children: Task[];
  sentHandoffs: number;
  outcome?: Outcome;
  settle: (outcome: Outcome) => void;
};

export class OrganizationRun {
  private readonly policy: OrganizationPolicy;
  private readonly tasks = new Map<string, Task>();
  private readonly handoffs = new Map<string, Handoff>();
  private readonly versions = new Map<string, readonly string[]>();
  private readonly submissions = new Map<string, Submission>();

  public constructor(policy: OrganizationPolicy, private readonly maxTasks: number, private readonly execute: Execute, private readonly store?: OrganizationTaskStore, private readonly resources?: OrganizationResources) {
    if (!Number.isSafeInteger(maxTasks) || maxTasks < 1) throw new Error('Organization task limit must be a positive safe integer.');
    this.policy = policy.forRun();
  }

  public start(input: OrganizationTaskInput, instanceCapabilities: ReadonlySet<string>): TaskHandle {
    if (this.tasks.size !== 0) throw new Error('Organization run already started.');
    return this.launch(input, this.policy.authorizeRoot(input.seat, instanceCapabilities, new Set(input.capabilities)));
  }

  public snapshot(): OrganizationTaskState[] {
    return [...this.tasks.values()].map(({ id, parentId, grant, outcome }) => ({ id, parentId, seat: grant.seat, role: grant.role, ...(outcome ?? { status: 'running' }) }));
  }

  public handoffSnapshot(): readonly Handoff[] {
    return [...this.handoffs.values()];
  }

  public submissionSnapshot(): readonly Submission[] {
    return [...this.submissions.values()];
  }

  public cancel(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown organization task: ${id}`);
    if (task.outcome) return false;
    const failure = this.finish(this.cancellations([task], 'Cancelled by the host or an ancestor.'));
    if (failure) throw failure;
    return true;
  }

  private launch(input: OrganizationTaskInput, grant: SeatGrant, parent?: Task): TaskHandle {
    if (!input.goal.trim()) throw new Error('Organization task requires a non-empty goal.');
    if (this.tasks.size >= this.maxTasks) throw new Error('Organization task budget exhausted.');
    const id = randomUUID();
    const controller = new AbortController();
    let settle!: Task['settle'];
    const done = new Promise<Outcome>((resolve) => { settle = resolve; });
    const task: Task = { id, runId: parent?.runId ?? id, parentId: parent?.id ?? null, grant, controller, children: [], sentHandoffs: 0, settle };
    const resources = this.resources && {
      scope: this.resources.scope(grant, input.resources ?? [], parent?.resources?.scope), controller: new AbortController(),
    };
    if (resources) task.resources = resources;
    const brief = Object.freeze({
      id, seat: grant.seat, role: grant.role, goal: input.goal, context: Object.freeze([...input.context]),
      capabilities: grant.capabilities, signal: controller.signal, spawn: (request: OrganizationTaskInput) => this.spawn(task, request),
      addSeat: (templateId: string) => {
        if (task.outcome) throw new Error('A settled task cannot add a seat.');
        return this.policy.addSeat(task.grant, templateId);
      },
      handoffs: Object.freeze({
        send: (reviewers: string | readonly string[], text: string) => this.sendHandoff(task, reviewers, text),
        list: () => {
          if (task.outcome) throw new Error('A settled task cannot list handoffs.');
          return this.handoffSnapshot().filter(({ authorId, reviewerId }) => task.id === authorId || task.id === reviewerId);
        },
        review: (id: string, review: Review) => this.reviewHandoff(task, id, review),
        submit: (versionId: string, recipientId: string) => this.submitHandoff(task, versionId, recipientId),
      }),
      ...(this.resources && resources ? { resources: this.resources.access(id, resources.scope, resources.controller.signal, () => !task.outcome) } : {}),
    });
    this.store?.start({ id, runId: task.runId, parentId: task.parentId, seat: grant.seat, role: grant.role });
    this.tasks.set(id, task);
    parent?.children.push(task);
    void this.run(task, brief);
    return Object.freeze({ id, done });
  }

  private spawn(parent: Task, input: OrganizationTaskInput): TaskHandle {
    if (parent.outcome) throw new Error('A settled task cannot spawn a child.');
    // This first executor accepts no external grants: descendants can only narrow the parent grant.
    const requested = new Set(input.capabilities);
    const decision = this.policy.decideSpawn(parent.grant, input.seat, requested, requested);
    if (!decision.allowed) throw new Error(`Organization spawn denied: ${decision.reason}.`);
    return this.launch(input, decision.grant, parent);
  }

  private sendHandoff(author: Task, reviewers: string | readonly string[], text: string): string {
    if (author.outcome) throw new Error('A settled task cannot send a handoff.');
    const reviewerIds = typeof reviewers === 'string' ? [reviewers] : reviewers;
    if (!Array.isArray(reviewerIds) || reviewerIds.length === 0) throw new Error('Handoff requires at least one reviewer.');
    if (reviewerIds.length > MAX_HANDOFFS_PER_TASK - author.sentHandoffs) throw new Error('Handoff budget exhausted.');
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_HANDOFF_TEXT_BYTES || !text.trim()) {
      throw new Error('Handoff requires non-empty text of at most 16384 UTF-8 bytes.');
    }
    const seats = new Set<string>();
    const handoffs = Array.from(reviewerIds, (reviewerId: string): Handoff => {
      const reviewer = this.tasks.get(reviewerId);
      if (!reviewer || reviewer.outcome || reviewer === author || !this.policy.hasRelation(author.grant.seat, reviewer.grant.seat, 'review')) {
        throw new Error('Handoff requires a distinct running reviewer on an allowed review relation.');
      }
      if (seats.has(reviewer.grant.seat)) throw new Error('A version can only be sent to one reviewer per seat.');
      seats.add(reviewer.grant.seat);
      return Object.freeze({ id: randomUUID(), authorId: author.id, reviewerId, text });
    });
    const versionId = handoffs[0]?.id;
    if (!versionId) throw new Error('Handoff requires at least one reviewer.');
    for (const handoff of handoffs) this.handoffs.set(handoff.id, handoff);
    this.versions.set(versionId, handoffs.map(({ id }) => id));
    author.sentHandoffs += handoffs.length;
    return versionId;
  }

  private reviewHandoff(reviewer: Task, id: string, decision: Review): void {
    if (reviewer.outcome) throw new Error('A settled task cannot review a handoff.');
    const handoff = this.handoffs.get(id);
    if (!handoff || handoff.reviewerId !== reviewer.id) throw new Error('Handoff is not assigned to this reviewer.');
    if (handoff.review) throw new Error('Handoff already reviewed.');
    const author = this.tasks.get(handoff.authorId);
    if (!author || author.outcome) throw new Error('A settled author cannot receive a review.');
    const { verdict, note } = decision ?? {};
    if ((verdict !== 'approve' && verdict !== 'request-changes') ||
        typeof note !== 'string' || Buffer.byteLength(note) > MAX_HANDOFF_TEXT_BYTES || !note.trim()) {
      throw new Error('Review requires a valid verdict and non-empty note of at most 16384 UTF-8 bytes.');
    }

    this.handoffs.set(id, Object.freeze({ ...handoff, review: Object.freeze({ verdict, note }) }));
  }

  private submitHandoff(author: Task, versionId: string, recipientId: string): void {
    if (author.outcome) throw new Error('A settled task cannot submit a version.');
    const version = this.handoffs.get(versionId);
    const ids = this.versions.get(versionId);
    if (!version || !ids || version.authorId !== author.id) throw new Error('Version is not owned by this author.');
    if (this.submissions.has(versionId)) throw new Error('Version already submitted.');
    const recipient = this.tasks.get(recipientId);
    const required = recipient && this.policy.requiredReviewers(author.grant.seat, recipient.grant.seat);
    if (!recipient || recipient.outcome || !required) throw new Error('Submission requires a running recipient on an allowed submit relation.');

    const approvals = new Map<string, string>();
    for (const id of ids) {
      const handoff = this.handoffs.get(id);
      if (!handoff) throw new Error('Missing handoff for version.');
      const reviewer = this.tasks.get(handoff.reviewerId);
      if (reviewer?.outcome?.status === 'completed' && handoff.review?.verdict === 'approve') {
        approvals.set(reviewer.grant.seat, id);
      }
    }
    const reviewIds = required.map((seat) => {
      const id = approvals.get(seat);
      if (!id) throw new Error(`Submission requires a completed approval for this version from seat: ${seat}`);
      return id;
    });
    this.submissions.set(versionId, Object.freeze({ versionId, authorId: author.id, recipientId, text: version.text, reviewIds: Object.freeze(reviewIds) }));
  }

  private async run(task: Task, brief: Parameters<Execute>[0]): Promise<void> {
    await Promise.resolve();
    if (task.outcome) return;
    let outcome: Outcome;
    try {
      const result = await this.execute(brief);
      outcome = task.children.some((child) => !child.outcome)
        ? { status: 'failed', reason: 'Executor returned with unsettled child tasks.' }
        : { status: 'completed', result };
    } catch (cause) {
      outcome = { status: 'failed', reason: cause instanceof Error ? cause.message : String(cause) };
    }
    if (task.outcome) return;
    this.finish([{ task, outcome }, ...this.cancellations(outcome.status === 'failed' ? task.children : [], 'Parent task failed.')]);
  }

  private settle(task: Task, outcome: Outcome): void {
    task.outcome = Object.freeze(outcome);
    task.settle(task.outcome);
  }

  private cancellations(roots: readonly Task[], reason: string): { task: Task; outcome: Outcome }[] {
    const pending = [...roots];
    const cancelled: { task: Task; outcome: Outcome }[] = [];
    while (pending.length) {
      const task = pending.pop();
      if (!task || task.outcome) continue;
      cancelled.push({ task, outcome: { status: 'cancelled', reason } });
      for (const child of task.children) pending.push(child);
    }
    return cancelled;
  }

  private finish(updates: readonly { task: Task; outcome: Outcome }[]): Error | undefined {
    try {
      this.store?.finish(updates.map(({ task, outcome }) => ({ id: task.id, status: outcome.status })));
    } catch (cause) {
      const reason = `Organization task state could not be persisted: ${cause instanceof Error ? cause.message : String(cause)}`;
      const active = [...this.tasks.values()].filter((task) => !task.outcome);
      for (const task of active) this.settle(task, { status: 'failed', reason });
      for (const task of active) task.resources?.controller.abort(new Error(reason));
      for (const task of active) task.controller.abort(reason);
      return new Error(reason, { cause });
    }
    for (const { task, outcome } of updates) this.settle(task, outcome);
    // Abort listeners run synchronously; settle the whole batch before notifying any executor.
    for (const { task } of updates) task.resources?.controller.abort(new Error('Organization resource access ended with the task.'));
    for (const { task, outcome } of updates) if (outcome.status === 'cancelled') task.controller.abort(outcome.reason);
  }
}
