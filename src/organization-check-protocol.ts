export const MAX_ORGANIZATION_JSON_BYTES = 16_384;

export type OrganizationCheckAction = 'validate' | 'run';
export type OrganizationCheckResult = Readonly<{
  status: 'passed';
  tasks: readonly Readonly<{
    id: string; parentId: string | null; seat: string; role: string;
  } & ({ status: 'completed'; result: string } | { status: 'failed' | 'cancelled'; reason: string } | { status: 'running' })>[];
  handoffs: readonly Readonly<{
    id: string; authorId: string; reviewerId: string; text: string;
    review?: Readonly<{ verdict: 'approve' | 'request-changes'; note: string }>;
  }>[];
  submissions: readonly Readonly<{ versionId: string; authorId: string; recipientId: string; text: string; reviewIds: readonly string[] }>[];
}>;
export type OrganizationCheckReply = { request_id: string } & (
  | { error: string }
  | { action: 'validate'; seat_count: number }
  | { action: 'run'; result: OrganizationCheckResult }
);
