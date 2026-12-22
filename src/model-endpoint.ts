export type ModelProtocol = 'openai' | 'openai-responses' | 'anthropic' | 'gemini';
export type ModelEndpointMode = 'base' | 'exact';

export function parseModelEndpointMode(value: unknown): ModelEndpointMode {
  if (value === undefined || value === 'base') return 'base';
  if (value === 'exact') return value;
  throw new Error('地址模式无效：请选择基础地址或完整端点。');
}

function parseEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('请输入有效的 HTTP(S) 地址。');
  }
  if (!/^https?:\/\//i.test(raw) || /[\s\\#]/.test(raw) || url.username || url.password) {
    throw new Error('地址必须使用 HTTP(S)，且不能包含空白、反斜线、片段或内嵌账号凭据。');
  }
  return url;
}

export function resolveModelEndpoint(raw: string, protocol: ModelProtocol, mode: ModelEndpointMode, gemini?: { model: string; stream: boolean }): string {
  const input = raw.trim();
  if (!input) return '';
  const url = parseEndpoint(input);
  if (mode === 'exact') return url.href;

  const path = url.pathname.replace(/\/+$/, '');
  if (protocol === 'gemini') {
    url.pathname = /\/v1(beta|alpha)?$/.test(path) ? path : `${path}/v1beta`;
    if (gemini) {
      url.pathname += `/models/${encodeURIComponent(gemini.model)}:${gemini.stream ? 'streamGenerateContent' : 'generateContent'}`;
      if (gemini.stream && url.searchParams.getAll('alt').join(',') !== 'sse') {
        const query = url.search.slice(1).split('&').filter((entry) => entry && !new URLSearchParams(entry).has('alt'));
        url.search = [...query, 'alt=sse'].join('&');
      }
    }
  } else {
    const suffix = protocol === 'openai' ? '/chat/completions' : protocol === 'openai-responses' ? '/responses' : '/messages';
    const base = protocol === 'openai' || path.endsWith('/v1') ? path : `${path}/v1`;
    url.pathname = path.endsWith(suffix) ? path : `${base}${suffix}`;
  }
  return url.href;
}

export function resolveModelCatalogEndpoint(raw: string, protocol: ModelProtocol, mode: ModelEndpointMode): string {
  if (mode === 'exact' || protocol === 'anthropic' || protocol === 'gemini') {
    throw new Error('此连接不推导 OpenAI 模型目录，请手动填写模型 ID。');
  }
  if (!raw.trim()) return '';
  const url = new URL(resolveModelEndpoint(raw, protocol, mode));
  url.pathname = url.pathname.replace(/\/(?:chat\/completions|responses)$/, '/models');
  return url.href;
}
