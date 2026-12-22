import { MAX_DOCUMENT_BYTES, type KnowledgeResult } from './knowledge-protocol.js';
import { KnowledgeStore } from './knowledge-store.js';

export function handleKnowledgeRequest(message: Record<string, unknown>, storeFor: () => KnowledgeStore): KnowledgeResult {
  const request_id = typeof message.request_id === 'string' ? message.request_id : '';
  const { action, id, version, name, base64, query, start_line, end_line } = message;
  try {
    if (!request_id || request_id.length > 128) throw new Error('缺少有效的请求 ID。');
    if (action === 'list') return { request_id, action, documents: storeFor().list() };
    if (action === 'search' && typeof query === 'string') return { request_id, action, ...storeFor().search(query) };
    if (action === 'import' || action === 'replace') {
      if (typeof name !== 'string' || name.length > 255 || typeof base64 !== 'string' || base64.length > Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4) {
        throw new Error('请选择不超过 1 MiB 的 TXT 或 Markdown 文件。');
      }
      const bytes = Buffer.from(base64, 'base64');
      if (bytes.toString('base64') !== base64) throw new Error('资料编码无效。');
      if (action === 'import') {
        const store = storeFor();
        store.importDocument(name, bytes);
        return { request_id, action, documents: store.list() };
      }
      if (typeof id === 'string' && typeof version === 'number' && Number.isSafeInteger(version) && version > 0) {
        const store = storeFor();
        store.replaceDocument(id, name, bytes, version);
        return { request_id, action, documents: store.list() };
      }
    }
    if (typeof id === 'string' && typeof version === 'number' && Number.isSafeInteger(version) && version > 0) {
      if (action === 'remove') {
        const store = storeFor();
        store.removeDocument(id, version);
        return { request_id, action, documents: store.list() };
      }
      if (action === 'read' && typeof start_line === 'number' && typeof end_line === 'number') {
        return { request_id, action, ...storeFor().read(id, version, start_line, end_line) };
      }
    }
    throw new Error('知识库请求参数无效。');
  } catch (cause) {
    return { request_id, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
