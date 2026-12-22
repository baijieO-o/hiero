import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const identifier = z.string().min(1).max(80).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const roleRef = z.string().max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*@\d+\.\d+\.\d+$/);
const capabilities = z.array(identifier);
const relationKind = z.enum(['spawn', 'message', 'review', 'submit']);
export const MAX_HANDOFFS_PER_TASK = 16;
const organizationSchema = z.object({
  capabilities,
  maxDepth: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  roles: z.array(z.object({ ref: roleRef, capabilities }).strict()).min(1),
  seats: z.array(z.object({ id: identifier, role: roleRef }).strict()).min(1),
  seatTemplates: z.array(z.object({ id: identifier, role: roleRef, activatedBy: identifier, limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict()).optional(),
  relations: z.array(z.union([
    z.object({ from: identifier, to: identifier, kind: relationKind.exclude(['submit']) }).strict(),
    z.object({ from: identifier, to: identifier, kind: z.literal('submit'), requiredReviewers: z.array(identifier).min(1).max(MAX_HANDOFFS_PER_TASK) }).strict(),
  ])),
}).strict();

type RelationKind = z.infer<typeof relationKind>;

// The host supplies this from its decision or root authorization, never from a role proposal.
export type SeatGrant = Readonly<{ seat: string; role: string; depth: number; capabilities: readonly string[] }>;
export type SpawnDecision = { allowed: true; grant: SeatGrant } | { allowed: false; reason: 'invalid-parent-grant' | 'unknown-seat' | 'missing-spawn-relation' | 'depth-limit' };

export class OrganizationPolicy {
  private readonly config: z.infer<typeof organizationSchema>;
  private readonly roles: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly seats: ReadonlyMap<string, string>;
  private readonly templates = new Map<string, { role: string; activatedBy: string; limit: number; created: number }>();
  private readonly addedSeats = new Map<string, string>();
  private readonly relations = new Set<string>();
  private readonly submissionReviewers = new Map<string, readonly string[]>();
  private readonly issuedGrants = new WeakSet<SeatGrant>();
  private readonly capabilities: ReadonlySet<string>;
  private readonly maxDepth: number;

  public constructor(input: unknown) {
    const config = this.config = organizationSchema.parse(input);
    this.capabilities = new Set(config.capabilities);
    this.maxDepth = config.maxDepth;
    const roles = new Map<string, ReadonlySet<string>>();
    for (const role of config.roles) {
      if (roles.has(role.ref)) throw new Error(`Duplicate role contract: ${role.ref}`);
      roles.set(role.ref, new Set(role.capabilities));
    }
    this.roles = roles;
    const seats = new Map<string, string>();
    for (const seat of config.seats) {
      if (seats.has(seat.id)) throw new Error(`Duplicate seat: ${seat.id}`);
      if (!roles.has(seat.role)) throw new Error(`Unknown role contract for seat ${seat.id}: ${seat.role}`);
      seats.set(seat.id, seat.role);
    }
    this.seats = seats;
    for (const { id, role, activatedBy, limit } of config.seatTemplates ?? []) {
      if (seats.has(id) || this.templates.has(id)) throw new Error(`Duplicate seat or template: ${id}`);
      if (!roles.has(role) || !seats.has(activatedBy)) throw new Error(`Unknown role or activating seat for template: ${id}`);
      this.templates.set(id, { role, activatedBy, limit, created: 0 });
    }
    for (const { from, to, kind } of config.relations) {
      if ((!seats.has(from) && !this.templates.has(from)) || (!seats.has(to) && !this.templates.has(to))) {
        throw new Error(`Unknown seat in ${kind} relation: ${from} -> ${to}`);
      }
      const key = `${kind}:${from}:${to}`;
      if (this.relations.has(key)) throw new Error(`Duplicate relation: ${key}`);
      this.relations.add(key);
    }
    for (const relation of config.relations) {
      if (relation.kind !== 'submit') continue;
      const { from, to, requiredReviewers } = relation;
      if (from === to || new Set(requiredReviewers).size !== requiredReviewers.length ||
          requiredReviewers.some((seat) => seat === from || !seats.has(seat) || !this.relations.has(`review:${from}:${seat}`))) {
        throw new Error(`Invalid required review seats for submit relation: ${from} -> ${to}`);
      }
      this.submissionReviewers.set(`${from}:${to}`, Object.freeze(requiredReviewers));
    }
  }

  public hasRelation(from: string, to: string, kind: RelationKind): boolean {
    if (this.templates.has(from) || this.templates.has(to)) return false;
    return this.relations.has(`${kind}:${this.addedSeats.get(from) ?? from}:${this.addedSeats.get(to) ?? to}`);
  }

  public requiredReviewers(from: string, to: string): readonly string[] | undefined {
    if (!this.hasRelation(from, to, 'submit')) return undefined;
    return this.submissionReviewers.get(`${this.addedSeats.get(from) ?? from}:${this.addedSeats.get(to) ?? to}`);
  }

  public forRun(): OrganizationPolicy {
    return new OrganizationPolicy(this.config);
  }

  public addSeat(actor: SeatGrant, templateId: string): string {
    const template = this.templates.get(templateId);
    if (!this.issuedGrants.has(actor) || !template || template.activatedBy !== actor.seat) {
      throw new Error('Seat activation requires an allowed template and activating seat.');
    }
    if (template.created >= template.limit) throw new Error('Seat template activation limit exhausted.');
    const id = `dynamic.${randomUUID()}`;
    if (this.seats.has(id) || this.templates.has(id) || this.addedSeats.has(id)) throw new Error('Generated seat ID already exists.');
    this.addedSeats.set(id, templateId);
    template.created++;
    return id;
  }

  public authorizeRoot(seat: string, instanceCapabilities: ReadonlySet<string>, taskCapabilities: ReadonlySet<string>): SeatGrant {
    const role = this.seats.get(seat);
    if (role === undefined) throw new Error(`Unknown root seat: ${seat}`);
    return this.grant(seat, role, 0, instanceCapabilities, taskCapabilities);
  }

  public decideSpawn(parent: SeatGrant, target: string, delegatedCapabilities: ReadonlySet<string>, taskCapabilities: ReadonlySet<string>): SpawnDecision {
    if (!this.issuedGrants.has(parent)) return { allowed: false, reason: 'invalid-parent-grant' };
    const templateId = this.addedSeats.get(target);
    const role = templateId === undefined ? this.seats.get(target) : this.templates.get(templateId)?.role;
    if (role === undefined) return { allowed: false, reason: 'unknown-seat' };
    if (!this.hasRelation(parent.seat, target, 'spawn')) return { allowed: false, reason: 'missing-spawn-relation' };
    if (parent.depth >= this.maxDepth) return { allowed: false, reason: 'depth-limit' };
    return { allowed: true, grant: this.grant(target, role, parent.depth + 1, new Set(parent.capabilities), delegatedCapabilities, taskCapabilities) };
  }

  private grant(seat: string, role: string, depth: number, ...ceilings: ReadonlySet<string>[]): SeatGrant {
    const requested = this.roles.get(role);
    if (requested === undefined) throw new Error(`Unknown role contract: ${role}`);
    const capabilities = [...requested].filter((capability) => this.capabilities.has(capability) && ceilings.every((ceiling) => ceiling.has(capability)));
    const grant = Object.freeze({ seat, role, depth, capabilities: Object.freeze(capabilities) });
    this.issuedGrants.add(grant);
    return grant;
  }
}
