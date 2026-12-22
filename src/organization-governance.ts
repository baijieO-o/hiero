import { z } from 'zod';
import { ORGANIZATION_MEMBER_ID } from './organization-run-trace.js';

const id = z.string().regex(ORGANIZATION_MEMBER_ID);
const text = z.string().trim().min(1).max(16_384);
const action = z.enum(['recruit', 'stop', 'roster', 'message', 'goal', 'prompt', 'context', 'priority', 'standard']);
const field = z.enum(['goal', 'prompt', 'context', 'priority', 'standard']);
const member = z.strictObject({ id, group: id, goal: text, prompt: text.optional(), context: z.array(text).max(32).optional(), capability: id.optional() });
const scope = z.strictObject({ action, group: id, target: id.optional(), delegable: z.boolean().optional() });
const quorum = z.strictObject({ group: id, field, voters: z.array(id).min(2), required: z.number().int().positive() });
const blueprint = z.strictObject({
  groups: z.array(id).min(1), members: z.array(member).min(1),
  grants: z.array(scope.extend({ id, holder: id })), decisions: z.array(quorum),
});
const change = z.strictObject({ target: id, field, value: z.union([text, z.array(text).max(32)]), revision: z.number().int().nonnegative() });
const recruit = z.strictObject({ type: z.literal('recruit'), member, replyGrant: z.strictObject({ source: id, id }).optional() });
const recruitMember = recruit.extend({ type: z.literal('recruit_member') });
const message = z.strictObject({ type: z.literal('message'), target: id, text });
const waitMessage = z.strictObject({ type: z.literal('wait_message'), from: id });
const assignTask = message.extend({ type: z.literal('assign_task') });
const reportResult = message.extend({ type: z.literal('report_result') });
const waitReport = waitMessage.extend({ type: z.literal('wait_for_report') });
const inbox = z.strictObject({ type: z.literal('inbox') });
const advancedCommands = [
  z.strictObject({ type: z.literal('stop'), target: id }),
  z.strictObject({ type: z.literal('roster'), group: id }),
  z.strictObject({ type: z.literal('profile') }),
  z.strictObject({ type: z.literal('permissions') }),
  z.strictObject({ type: z.literal('update'), change }),
  z.strictObject({ type: z.literal('propose'), change }),
  z.strictObject({ type: z.literal('proposals') }),
  z.strictObject({ type: z.literal('vote'), proposal: z.number().int().positive(), approve: z.boolean() }),
  z.strictObject({ type: z.literal('grant'), source: id, id, holder: id, scope }),
  z.strictObject({ type: z.literal('revoke'), grant: id }),
] as const;
export const organizationCommand = z.discriminatedUnion('type', [
  recruit, recruitMember, message, waitMessage, assignTask, reportResult, waitReport, inbox, ...advancedCommands,
]);
export const organizationAdvancedCommand = z.discriminatedUnion('type', advancedCommands);
export const organizationCollaborationArgs = {
  assign_task: z.strictObject({ to: message.shape.target, task: message.shape.text }),
  report_result: z.strictObject({ to: message.shape.target, result: message.shape.text }),
  wait_for_report: waitMessage.omit({ type: true }),
  read_messages: inbox.omit({ type: true }),
  recruit_member: member.extend({ replyFromGrant: id.optional() }),
};

type Change = z.infer<typeof change>;
type Field = Change['field'];
type Action = z.infer<typeof action>;
type Grant = z.infer<typeof scope> & { id: string; holder: string; source?: string; issuer?: string };
type Member = { id: string; group: string; active: boolean; capability?: string; fields: Map<Field, { revision: number; value: Change['value'] }> };
export type OrganizationCapabilityPolicy = ReadonlyMap<string, { local: boolean; assign: readonly string[] }>;
type Message = { from: string; text: string; seen: boolean; kind?: 'assignment' | 'report' };
type Delegation = { assignment: Message; report?: Message };
type Proposal = { author: string; change: Change; rule: z.infer<typeof quorum>; votes: Map<string, boolean>; closed: boolean };

export class OrganizationGovernance {
  private readonly groups: Set<string>;
  private readonly members = new Map<string, Member>();
  private readonly grants = new Map<string, Grant>();
  private readonly decisions = new Map<string, z.infer<typeof quorum>>();
  private readonly revoked = new Set<string>();
  private readonly inboxes = new Map<string, Message[]>();
  private readonly delegations = new Map<string, Delegation>();
  private readonly proposals = new Map<number, Proposal>();

  public constructor(input: unknown, private readonly memberLimit: number, private readonly capabilities?: OrganizationCapabilityPolicy) {
    const config = blueprint.parse(input);
    if (!Number.isSafeInteger(memberLimit) || memberLimit < config.members.length) throw new Error('Invalid organization member budget.');
    this.groups = new Set(config.groups);
    if (this.groups.size !== config.groups.length) throw new Error('Duplicate organization group.');
    for (const entry of config.members) this.addMember(entry);
    for (const grant of config.grants) this.addGrant(grant);
    for (const rule of config.decisions) {
      const key = `${rule.group}:${rule.field}`;
      if (rule.field === 'context' || !this.groups.has(rule.group) || this.decisions.has(key) || new Set(rule.voters).size !== rule.voters.length ||
          rule.voters.some((voter) => !this.members.has(voter)) || rule.required > rule.voters.length || rule.required <= rule.voters.length / 2) {
        throw new Error(`Invalid or duplicate majority rule: ${key}.`);
      }
      this.decisions.set(key, rule);
    }
  }

  // The host binds authenticated role identity; it is not a field in the command.
  public bind(actor: string) {
    this.active(actor);
    return (input: unknown) => this.execute(actor, organizationCommand.parse(input));
  }

  public profile(actor: string) {
    const self = this.active(actor);
    const assign = self.capability === undefined ? [] : this.capabilities!.get(self.capability)!.assign;
    return { id: self.id, group: self.group, ...(self.capability === undefined ? {} : { capability: self.capability, assignableCapabilities: [...assign] }), fields: structuredClone(Object.fromEntries(self.fields)) };
  }

  public communication(actor: string) {
    const self = this.active(actor);
    const isLocal = (entry: Member) => entry.capability !== undefined && this.capabilities!.get(entry.capability)!.local;
    const local = isLocal(self);
    const permissions = this.permissions(actor);
    const visible = new Set(permissions.flatMap(({ target }) => target === undefined ? [] : [target]));
    const groups = new Set(permissions.filter(({ action }) => action === 'roster').map(({ group }) => group));
    const messages = this.inboxes.get(actor)!;
    for (const { from } of messages) visible.add(from);
    const peers = [...this.members.values()].filter((entry) => entry.active && entry.id !== actor && (visible.has(entry.id) || groups.has(entry.group)));
    const pendingReports = [...this.delegations].filter(([key]) => key.startsWith(`${actor}:`)).map(([key]) => key.slice(actor.length + 1));
    const assignments = [...this.delegations].flatMap(([key, { assignment, report }]) =>
      !report && key === `${assignment.from}:${actor}` ? [{ from: assignment.from, task: assignment.text }] : []);
    return {
      recipients: peers.filter((entry) => (!local || isLocal(entry)) && this.permits(actor, 'message', entry.group, entry.id)).map(({ id }) => id),
      reportSenders: peers.filter((entry) => (local || !isLocal(entry)) && this.permits(entry.id, 'message', self.group, actor)).map(({ id }) => id),
      unreadFrom: [...new Set(messages.filter(({ seen }) => !seen).map(({ from }) => from))],
      pendingReports, assignments,
    };
  }

  public permissions(actor: string) {
    this.active(actor);
    return [...this.grants.values()].filter((grant) => grant.holder === actor && this.isLive(grant)).map(({ id, action, group, target, delegable }) => ({ id, action, group, target, delegable: delegable ?? false }));
  }

  public canVote(actor: string) {
    return [...this.decisions.values()].some(({ voters }) => voters.includes(actor));
  }

  public activeVoters(proposal: number): string[] {
    return this.proposals.get(proposal)?.rule.voters.filter((id) => this.members.get(id)?.active) ?? [];
  }

  public proposalTarget(proposal: number): string | undefined {
    return this.proposals.get(proposal)?.change.target;
  }

  private execute(actor: string, command: z.infer<typeof organizationCommand>) {
    const self = this.active(actor);
    const profile = self.capability === undefined ? undefined : this.capabilities!.get(self.capability)!;
    if (profile?.local && !['profile', 'inbox', 'permissions', 'wait_message', 'wait_for_report'].includes(command.type)) {
      // Private model output may enter only another private inbox, never shared governance state.
      if (command.type !== 'message' && command.type !== 'assign_task' && command.type !== 'report_result') throw new Error('Local-only members cannot modify organization state.');
      const target = this.active(command.target);
      if (target.capability === undefined || !this.capabilities!.get(target.capability)!.local) throw new Error('Local-only messages cannot leave the local capability boundary.');
    }
    switch (command.type) {
      case 'recruit':
      case 'recruit_member': {
        this.require(actor, 'recruit', command.member.group);
        if (command.member.capability !== undefined && !profile?.assign.includes(command.member.capability)) {
          throw new Error(profile?.assign.length
            ? `Capability assignment denied. Choose a capability ID from assignableCapabilities (${profile.assign.join(', ')}), not a group ID, or omit capability.`
            : 'Capability assignment denied. No capability profiles are assignable; omit capability. The group ID belongs in group.');
        }
        let reply: Grant | undefined;
        if (command.replyGrant !== undefined) {
          if (command.member.capability !== undefined && this.capabilities!.get(command.member.capability)!.local) {
            throw new Error('Local-only messages cannot leave the local capability boundary.');
          }
          reply = this.delegatedGrant(actor, command.replyGrant.source, command.replyGrant.id, command.member.id,
            { action: 'message', group: self.group, target: actor });
          this.validateGrant(reply);
        }
        this.addMember(command.member);
        if (reply) {
          this.grants.set(reply.id, reply);
          if (command.type === 'recruit_member') this.addDelegation(actor, command.member.id, command.member.goal);
        }
        return { id: command.member.id, ...(reply && { grant: reply.id }) };
      }
      case 'stop': {
        const target = this.active(command.target);
        this.require(actor, 'stop', target.group, target.id);
        target.active = false;
        return { stopped: target.id };
      }
      case 'roster':
        this.require(actor, 'roster', command.group);
        return [...this.members.values()].filter(({ group }) => group === command.group).map(({ id, active }) => ({ id, active }));
      case 'message':
      case 'assign_task':
      case 'report_result': {
        const target = this.active(command.target);
        this.require(actor, 'message', target.group, target.id);
        if (command.type === 'assign_task') {
          this.addDelegation(actor, target.id, command.text);
        } else if (command.type === 'report_result') {
          const delegation = this.delegations.get(`${target.id}:${actor}`);
          if (!delegation || delegation.report) throw new Error('No unanswered assignment from this member. Report only to the sender of an open assignment.');
          delegation.report = { from: actor, text: command.text, seen: false, kind: 'report' };
          this.inboxes.get(target.id)!.push(delegation.report);
        } else {
          this.inboxes.get(target.id)!.push({ from: actor, text: command.text, seen: false });
        }
        return { delivered: true };
      }
      case 'inbox':
        return this.inboxes.get(actor)!.map((message) => {
          message.seen = true;
          return { from: message.from, text: message.text, ...(message.kind && { kind: message.kind }) };
        });
      case 'wait_message':
      case 'wait_for_report': {
        if (command.from === actor) throw new Error('Cannot wait for a message from yourself.');
        const key = `${actor}:${command.from}`;
        const tracked = command.type === 'wait_for_report';
        const delegation = tracked ? this.delegations.get(key) : undefined;
        if (tracked && !delegation) throw new Error('No pending assignment to this member. Assign a task or recruit with a reply grant first.');
        // Already delivered messages remain readable after their sender loses permission.
        const messages = tracked ? (delegation?.report ? [delegation.report] : []) :
          this.inboxes.get(actor)!.filter((message) => !message.seen && message.from === command.from);
        if (messages.length) {
          for (const message of messages) message.seen = true;
          if (tracked) this.delegations.delete(key);
          return { status: 'received', messages: messages.map(({ from, text }) => ({ from, text })) } as const;
        }

        const sender = this.members.get(command.from);
        const senderLocal = sender?.capability !== undefined && this.capabilities!.get(sender.capability)!.local;
        if (!sender?.active || (senderLocal && !profile?.local)) throw new Error('Cannot wait: sender is unavailable or cannot report to this member.');
        if (!this.permits(sender.id, 'message', self.group, actor)) throw new Error('Cannot wait: sender is unavailable or cannot report to this member.');
        return { status: 'waiting' } as const;
      }
      case 'profile':
        return this.profile(actor);
      case 'permissions':
        return this.permissions(actor);
      case 'proposals':
        return [...this.proposals].filter(([, proposal]) => proposal.author === actor || proposal.rule.voters.includes(actor))
          .map(([id, { author, change, closed, votes }]) => ({ id, author, change: structuredClone(change), closed, voted: votes.has(actor) }));
      case 'grant': {
        this.addGrant(this.delegatedGrant(actor, command.source, command.id, command.holder, command.scope));
        return { grant: command.id };
      }
      case 'revoke': {
        const grant = this.grants.get(command.grant);
        if (!grant || grant.issuer !== actor || this.revoked.has(grant.id)) throw new Error('Only the issuing member can revoke a live delegated grant.');
        this.revoked.add(grant.id);
        return { revoked: grant.id };
      }
      case 'update':
      case 'propose': {
        const update = command.change;
        const target = this.active(update.target);
        this.require(actor, update.field, target.group, target.id);
        this.checkChange(target, update);
        const rule = this.decisions.get(`${target.group}:${update.field}`);
        if (command.type === 'update') {
          if (rule) throw new Error('This field requires a vote.');
          return this.apply(target, update);
        }
        if (!rule) throw new Error('This field does not have a voting rule.');
        const proposal = this.proposals.size + 1;
        this.proposals.set(proposal, { author: actor, change: update, rule, votes: new Map(), closed: false });
        return { proposal };
      }
      case 'vote': {
        const proposal = this.proposals.get(command.proposal);
        if (!proposal || proposal.closed || !proposal.rule.voters.includes(actor) || proposal.votes.has(actor)) {
          throw new Error('Vote denied: proposal is closed or unknown, or voter is ineligible or already voted.');
        }
        const target = this.active(proposal.change.target);
        this.require(proposal.author, proposal.change.field, target.group, target.id);
        this.checkChange(target, proposal.change);
        proposal.votes.set(actor, command.approve);
        const yes = [...proposal.votes.values()].filter(Boolean).length;
        if (yes >= proposal.rule.required) {
          proposal.closed = true;
          return { status: 'adopted', ...this.apply(target, proposal.change) };
        }
        if (yes + proposal.rule.voters.length - proposal.votes.size < proposal.rule.required) {
          proposal.closed = true;
          return { status: 'rejected' };
        }
        return { status: 'pending' };
      }
    }
  }

  private addDelegation(from: string, to: string, task: string) {
    if (from === to) throw new Error('Cannot assign a task to yourself.');
    const key = `${from}:${to}`;
    if (this.delegations.has(key)) throw new Error('An assignment to this member is already pending. Receive its report before assigning another task.');
    const assignment: Message = { from, text: task, seen: false, kind: 'assignment' };
    this.delegations.set(key, { assignment });
    this.inboxes.get(to)!.push(assignment);
  }

  private addMember(entry: z.infer<typeof member>) {
    if (!this.groups.has(entry.group) || this.members.has(entry.id) || this.members.size >= this.memberLimit) {
      throw new Error('Recruitment denied: unknown group, duplicate member, or lifetime member budget exhausted.');
    }
    if (entry.capability !== undefined && !this.capabilities?.has(entry.capability)) throw new Error('Unknown organization capability profile.');
    const fields: Member['fields'] = new Map([['goal', { revision: 0, value: entry.goal }]]);
    if (entry.prompt !== undefined) fields.set('prompt', { revision: 0, value: entry.prompt });
    if (entry.context !== undefined) fields.set('context', { revision: 0, value: entry.context });
    this.members.set(entry.id, { id: entry.id, group: entry.group, active: true, ...(entry.capability === undefined ? {} : { capability: entry.capability }), fields });
    this.inboxes.set(entry.id, []);
  }

  private addGrant(grant: Grant) {
    this.active(grant.holder);
    this.validateGrant(grant);
    this.grants.set(grant.id, grant);
  }

  private validateGrant(grant: Grant) {
    if (this.grants.has(grant.id) || !this.groups.has(grant.group) ||
        (grant.target !== undefined && (this.members.get(grant.target)?.group !== grant.group || grant.action === 'recruit' || grant.action === 'roster'))) {
      throw new Error('Invalid or duplicate grant.');
    }
  }

  private delegatedGrant(actor: string, sourceId: string, id: string, holder: string, next: z.infer<typeof scope>): Grant {
    const source = this.grants.get(sourceId);
    if (!source || !this.isLive(source) || source.holder !== actor || !source.delegable || next.delegable ||
        source.group !== next.group || source.action !== next.action || (source.target !== undefined && source.target !== next.target)) {
      throw new Error('Delegation denied: source does not cover the requested scope or redelegation.');
    }
    return { ...next, id, holder, source: source.id, issuer: actor };
  }

  private active(id: string) {
    const member = this.members.get(id);
    if (!member?.active) throw new Error(`Unknown or stopped member: ${id}.`);
    return member;
  }

  private isLive(grant: Grant): boolean {
    if (this.revoked.has(grant.id) || !this.members.get(grant.holder)?.active) return false;
    return grant.source === undefined || this.isLive(this.grants.get(grant.source)!);
  }

  private require(actor: string, action: Action, group: string, target?: string) {
    if (!this.permits(actor, action, group, target)) throw new Error(`Permission denied: ${action}.`);
  }

  private permits(actor: string, action: Action, group: string, target?: string) {
    return [...this.grants.values()].some((grant) => grant.holder === actor && grant.action === action && grant.group === group &&
      (grant.target === undefined || grant.target === target) && this.isLive(grant));
  }

  private checkChange(target: Member, change: Change) {
    if ((change.field === 'context') !== Array.isArray(change.value)) throw new Error('Context requires a list; other fields require text.');
    if (change.revision !== (target.fields.get(change.field)?.revision ?? 0)) throw new Error('Conflict: field revision changed.');
  }

  private apply(target: Member, change: Change) {
    const revision = change.revision + 1;
    target.fields.set(change.field, { revision, value: change.value });
    return { revision };
  }
}
