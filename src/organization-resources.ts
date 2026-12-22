import type { ApprovalBroker } from './approval-broker.js';
import type { SeatGrant } from './organization-policy.js';

export type OrganizationResourcePermission = Readonly<{ operation: 'read' | 'write'; resource: string }>;
type ResourceSnapshot = Readonly<{ version: string; content: string }>;

export interface OrganizationResourceAdapter {
  read(resource: string): ResourceSnapshot;
  // Atomically compare the exact resource's version and replace it, or return false without writing.
  replace?(resource: string, expectedVersion: string, content: string): boolean;
}

export interface OrganizationResourceAccess {
  read(resource: string): ResourceSnapshot;
  write(resource: string, content: string): Promise<void>;
}

type Scope = ReadonlySet<string>;
const key = ({ operation, resource }: OrganizationResourcePermission) => JSON.stringify([operation, resource]);

export class OrganizationResources {
  private readonly instance: Scope;
  private readonly roles: ReadonlyMap<string, Scope>;

  public constructor(
    instance: readonly OrganizationResourcePermission[],
    roles: ReadonlyMap<string, readonly OrganizationResourcePermission[]>,
    private readonly adapter: OrganizationResourceAdapter,
    private readonly approvals: ApprovalBroker,
    private readonly workspace: string,
  ) {
    this.instance = new Set(instance.map(key));
    this.roles = new Map([...roles].map(([role, permissions]) => [role, new Set(permissions.map(key))]));
  }

  public scope(grant: SeatGrant, requested: readonly OrganizationResourcePermission[], parent?: Scope): Scope {
    const role = this.roles.get(grant.role);
    return new Set(requested.filter((permission) => {
      const entry = key(permission);
      return grant.capabilities.includes(permission.operation) && this.instance.has(entry) && role?.has(entry)
        && (parent === undefined || parent.has(entry));
    }).map(key));
  }

  public access(taskId: string, scope: Scope, signal: AbortSignal, isRunning: () => boolean): OrganizationResourceAccess {
    const requirePermission = (operation: OrganizationResourcePermission['operation'], resource: string) => {
      signal.throwIfAborted();
      if (!isRunning()) throw new Error('Organization resource access ended with the task.');
      if (!scope.has(key({ operation, resource }))) throw new Error(`Organization resource ${operation} denied: ${resource}`);
    };
    return Object.freeze({
      read: (resource: string) => {
        requirePermission('read', resource);
        const { version, content } = this.adapter.read(resource);
        return Object.freeze({ version, content });
      },
      write: async (resource: string, content: string) => {
        requirePermission('write', resource);
        if (!this.adapter.replace) throw new Error('Organization resource adapter is read-only.');
        const { version, content: previous } = this.adapter.read(resource);
        const proposal = Object.freeze({ taskId, resource, version, previous, content });
        const decision = await this.approvals.request('organization_resource_write', `Replace organization resource ${resource}`, proposal,
          { request_id: taskId, workspace: this.workspace, signal });
        requirePermission('write', resource);
        if (decision.timed_out) throw new Error('Organization resource write approval timed out.');
        if (!decision.approved || decision.accepted_hunks !== undefined) throw new Error('Organization resource write was not approved in full.');
        if (!this.adapter.replace(resource, version, content)) throw new Error(`Organization resource changed after proposal: ${resource}`);
      },
    });
  }
}
