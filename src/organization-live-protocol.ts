import type { OrganizationRunTrace } from './organization-run-trace.js';

export const MAX_ORGANIZATION_RUN_BYTES = 16_384;

export type OrganizationProfileSummary = { id: string; route: 'default' | 'local'; model: string; tools: string[]; assign: string[] };

export type OrganizationLiveReply = { request_id: string } & (
  | { status: 'running' }
  | { status: 'profiles'; profiles: OrganizationProfileSummary[] }
  | { status: 'rejected'; message: string }
  | { status: 'finished'; trace: OrganizationRunTrace; report?: string }
);
