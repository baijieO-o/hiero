import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { instanceDataDir } from './instance-data.js';
import { MAX_DOCUMENT_BYTES, type KnowledgeDocument, type KnowledgeRead, type KnowledgeSearch } from './knowledge-protocol.js';

const MAX_SEARCH_HITS = 50;
const MAX_READ_LINES = 100;
const DOCUMENT_FIELDS = 'id, name, version, imported_at, updated_at';

type StoredDocument = KnowledgeDocument & { body: string };

function documentText(name: string, bytes: Uint8Array): string {
  if (!['.md', '.txt'].includes(extname(name).toLowerCase()) || /[:/\\\x00-\x1f]/.test(name)) {
    throw new Error('Only .md and .txt document names without paths are supported.');
  }
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('Knowledge documents must not exceed 1 MiB.');
  let body: string;
  try { body = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (cause) { throw new Error('Knowledge documents must be valid UTF-8.', { cause }); }
  if (body.includes('\0') || !body.trim()) throw new Error('Knowledge documents must contain non-empty text without NUL characters.');
  return body;
}

function documentLines(body: string): string[] {
  return body.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

export class KnowledgeStore {
  private readonly db: DatabaseSync;

  public constructor(path = join(instanceDataDir(), 'knowledge.db')) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL,
      imported_at TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL
    )`);
  }

  public close(): void { this.db.close(); }

  public list(): KnowledgeDocument[] {
    return this.db.prepare(`SELECT ${DOCUMENT_FIELDS} FROM documents ORDER BY updated_at DESC, id`).all() as KnowledgeDocument[];
  }

  public importDocument(name: string, bytes: Uint8Array): KnowledgeDocument {
    const body = documentText(name, bytes);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO documents VALUES (?, ?, 1, ?, ?, ?)').run(id, name, now, now, body);
    return { id, name, version: 1, imported_at: now, updated_at: now };
  }

  public replaceDocument(id: string, name: string, bytes: Uint8Array, expectedVersion?: number): KnowledgeDocument {
    const body = documentText(name, bytes);
    const updated = this.db.prepare(`UPDATE documents SET name = ?, body = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND version = coalesce(?, version) RETURNING ${DOCUMENT_FIELDS}`).get(name, body, new Date().toISOString(), id, expectedVersion ?? null) as KnowledgeDocument | undefined;
    if (!updated) throw new Error('资料不存在或版本已变化，请刷新后重试。');
    return updated;
  }

  public removeDocument(id: string, expectedVersion?: number): void {
    if (!this.db.prepare('DELETE FROM documents WHERE id = ? AND version = coalesce(?, version)').run(id, expectedVersion ?? null).changes) {
      throw new Error('资料不存在或版本已变化，请刷新后重试。');
    }
  }

  public search(query: string): KnowledgeSearch {
    const term = query.trim();
    if (!term || term.length > 256 || /[\r\n]/.test(term)) throw new Error('Search requires a single-line query of 1 to 256 characters.');
    const matcher = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const hits: KnowledgeSearch['hits'] = [];
    const rows = this.db.prepare('SELECT id, name, version, body FROM documents ORDER BY updated_at DESC, id').iterate();
    for (const row of rows) {
      const { id, name, version, body } = row as Pick<StoredDocument, 'id' | 'name' | 'version' | 'body'>;
      const lines = documentLines(body);
      for (const [index, line] of lines.entries()) {
        const match = matcher.exec(line);
        if (!match) continue;
        if (hits.length === MAX_SEARCH_HITS) return { hits, truncated: true };
        const text = line.replace(/[\r\n]+$/, '');
        let start = Math.max(0, match.index - 40);
        let end = Math.min(text.length, match.index + match[0].length + 40);
        if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
        if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
        const excerpt = `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
        hits.push({ id, name, version, start_line: index + 1, end_line: index + 1, excerpt });
      }
    }
    return { hits, truncated: false };
  }

  public read(id: string, version: number, startLine: number, endLine: number): KnowledgeRead {
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || endLine - startLine >= MAX_READ_LINES) {
      throw new Error('Read requires an ordered, 1-based range of at most 100 lines.');
    }
    const row = this.db.prepare('SELECT id, name, version, body FROM documents WHERE id = ?').get(id) as StoredDocument | undefined;
    if (!row) throw new Error('Knowledge document no longer exists.');
    if (row.version !== version) throw new Error('The cited knowledge document version is no longer available.');
    const lines = documentLines(row.body);
    if (startLine > lines.length) throw new Error('The requested line does not exist.');
    const last = Math.min(endLine, lines.length);
    return { id, name: row.name, version, start_line: startLine, end_line: last, text: lines.slice(startLine - 1, last).join('') };
  }
}
