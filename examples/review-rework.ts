import { runCollaboration, type CollaborationTurn } from '../src/collaboration.js';

type Role = 'author' | 'reviewer';
type ExportSpec = { delimiter: ',' | ';'; columns: string[] };
type Review = { approved: true } | { approved: false; feedback: string };
type View = { brief: string; draft?: ExportSpec; feedback?: string };
type Reply = { draft: ExportSpec } | Review;

const brief = 'Configure a comma-separated task export with title and status columns, in that order.';

export function runExportReview(
  author: (view: View, signal?: AbortSignal) => Promise<{ draft: ExportSpec }>,
  reviewer: (view: View, signal?: AbortSignal) => Promise<Review>,
  signal?: AbortSignal,
) {
  const roles = new Map<Role, (view: View, signal?: AbortSignal) => Promise<Reply>>([
    ['author', author], ['reviewer', reviewer],
  ]);
  return runCollaboration(exportReviewFlow(), roles, { turnLimit: 6, ...(signal && { signal }) });
}

function* exportReviewFlow(): Generator<CollaborationTurn<Role, View>, { draft: ExportSpec; reviews: Review[] }, Reply> {
  const reviews: Review[] = [];
  let feedback: string | undefined;
  while (true) {
    const proposal = yield { role: 'author', view: { brief, ...(feedback !== undefined && { feedback }) } };
    if (!('draft' in proposal)) throw new Error('Author did not submit an export configuration.');
    const { draft } = proposal;
    const review = yield { role: 'reviewer', view: { brief, draft } };
    if (!('approved' in review)) throw new Error('Reviewer did not submit a verdict.');
    reviews.push(review);
    if (!review.approved) {
      if (!review.feedback.trim()) throw new Error('A rejection must explain what to revise.');
      feedback = review.feedback;
      continue;
    }
    if (draft.delimiter !== ',' || draft.columns.length !== 2 || draft.columns[0] !== 'title' || draft.columns[1] !== 'status') {
      throw new Error('Approved draft does not satisfy the export contract.');
    }
    return { draft, reviews };
  }
}
