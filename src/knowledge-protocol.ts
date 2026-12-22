export const MAX_DOCUMENT_BYTES = 1024 * 1024;

export type KnowledgeDocument = {
  id: string;
  name: string;
  version: number;
  imported_at: string;
  updated_at: string;
};

export type KnowledgeCitation = Pick<KnowledgeDocument, 'id' | 'name' | 'version'> & { start_line: number; end_line: number };
export type KnowledgeSearch = { hits: Array<KnowledgeCitation & { excerpt: string }>; truncated: boolean };
export type KnowledgeRead = KnowledgeCitation & { text: string };
export type KnowledgeQuestion = { question: string; model?: string | undefined } & ({ mode: 'manual'; query: string } | { mode: 'auto' });
export type KnowledgeAnswer = { queries: string[] } & (
  | { status: 'insufficient'; limited: boolean }
  | { status: 'answered'; limited: boolean; sources: KnowledgeRead[]; points: Array<{ text: string; refs: number[] }> }
);
export type KnowledgeAnswerResult = { request_id: string } & ({ answer: KnowledgeAnswer } | { error: string });

export type KnowledgeAction =
  | { action: 'list' }
  | { action: 'import'; name: string; base64: string }
  | { action: 'replace'; id: string; version: number; name: string; base64: string }
  | { action: 'remove'; id: string; version: number }
  | { action: 'search'; query: string }
  | { action: 'read'; id: string; version: number; start_line: number; end_line: number };

export type KnowledgeResult = { request_id: string } & (
  | { error: string }
  | { action: 'list' | 'import' | 'replace' | 'remove'; documents: KnowledgeDocument[] }
  | ({ action: 'search' } & KnowledgeSearch)
  | ({ action: 'read' } & KnowledgeRead)
);
