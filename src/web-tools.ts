import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RegisteredTool } from './tool-gateway.js';
import { createWebEvidenceTools } from './web-evidence.js';

export const webSearchInput = z.object({
  query: z.string().trim().min(1).max(300),
  count: z.number().int().min(1).max(10).default(5),
  after: z.iso.date().optional(),
  before: z.iso.date().optional(),
});

export const webFetchInput = z.object({
  url: z.string().trim().min(1).max(2000),
});

const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_TEXT_CHARS = 20_000;
const MAX_REDIRECTS = 5;
const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

/** Returns true for addresses a model-chosen URL must never reach (loopback, private, link-local, unspecified). */
export function isBlockedAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const version = isIP(host);
  if (version === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (version === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true;
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) return isBlockedAddress(mapped[1]);
  }
  return false;
}

/** Validates a URL before any request is made. Throws with a human-readable reason when it is not allowed. */
export function assertFetchableUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs can be fetched.');
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed.');
  if (isBlockedAddress(url.hostname)) throw new Error(`Fetching private or local address "${url.hostname}" is not allowed.`);
  return url;
}

/** Resolves a hostname and rejects it if any returned address is private or local (guards against DNS pointing at internal hosts). */
export async function assertPublicHost(url: URL, lookup: typeof dnsLookup = dnsLookup): Promise<void> {
  if (isIP(url.hostname)) return;
  const addresses = await lookup(url.hostname, { all: true });
  const blocked = addresses.find((entry) => isBlockedAddress(entry.address));
  if (blocked) throw new Error(`Host "${url.hostname}" resolves to a private or local address and cannot be fetched.`);
}

/** Converts HTML to readable plain text: drops scripts/styles, strips tags, decodes common entities, collapses whitespace. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, code: string) => {
      const point = code.toLowerCase().startsWith('x') ? parseInt(code.slice(1), 16) : Number(code);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

async function readLimitedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_RESPONSE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value.subarray(0, Math.max(0, MAX_RESPONSE_BYTES - (total - value.byteLength))));
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).subarray(0, MAX_RESPONSE_BYTES).toString('utf8');
}

export interface WebFetchResult {
  url: string;
  status: number;
  content_type: string;
  text: string;
  truncated: boolean;
  published_at?: string;
  modified_at?: string;
}

async function withSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

function pageDate(html: string, property: string): string | undefined {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1];
    const value = tag.match(/content\s*=\s*["']([^"']+)["']/i)?.[1];
    if (name !== property || !value || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) continue;
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) return new Date(timestamp).toISOString();
  }
  return undefined;
}

/** Fetches a public web page and returns readable text. Redirects are followed manually so every hop is validated. */
export async function fetchWebPage(raw: string, fetcher: typeof fetch = fetch, lookup: typeof dnsLookup = dnsLookup, signal: AbortSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)): Promise<WebFetchResult> {
  let url = assertFetchableUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await withSignal(assertPublicHost(url, lookup), signal);
    const response = await withSignal(fetcher(url, {
      redirect: 'manual',
      headers: { 'user-agent': 'Hiero/0.2 (+personal agent workbench)', accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5' },
      signal,
    }), signal);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new Error(`Redirect from ${url.href} has no Location header.`);
      url = assertFetchableUrl(new URL(location, url).href);
      continue;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !/^(?:text\/|application\/(?:json|xml|xhtml\+xml))/i.test(contentType)) {
      await response.body?.cancel();
      throw new Error(!response.ok ? `Page fetch failed with HTTP ${response.status}: ${url.href}` : `Unsupported page content type: ${contentType || '(missing)'}`);
    }
    const body = await withSignal(readLimitedText(response), signal);
    const main = body.match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i)?.[1] ?? body;
    const text = /html/i.test(contentType) ? htmlToText(main.replace(/<(nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')) : body;
    const published = pageDate(body, 'article:published_time');
    const modified = pageDate(body, 'article:modified_time');
    return {
      url: url.href,
      status: response.status,
      content_type: contentType,
      text: text.slice(0, MAX_TEXT_CHARS),
      truncated: text.length > MAX_TEXT_CHARS || body.length >= MAX_RESPONSE_BYTES,
      ...(published ? { published_at: published } : {}),
      ...(modified ? { modified_at: modified } : {}),
    };
  }
  throw new Error(`Too many redirects (limit ${MAX_REDIRECTS}).`);
}

export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
  search_warnings?: string[];
}

const DUCKDUCKGO_ENDPOINT = 'https://html.duckduckgo.com/html/';

/** Extracts results from DuckDuckGo's HTML endpoint. Redirect links (uddg=) are unwrapped to the real target URL. */
export function parseDuckDuckGoHtml(html: string, count: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1);
  for (const block of blocks) {
    const link = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link?.[1]) continue;
    const snippet = block.match(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    const href = link[1].replace(/&amp;/g, '&');
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    const target = uddg?.[1] ? decodeURIComponent(uddg[1]) : href.startsWith('//') ? `https:${href}` : href;
    if (!/^https?:\/\//.test(target)) continue;
    results.push({
      title: htmlToText(link[2] ?? ''),
      url: target,
      description: htmlToText(snippet?.[1] ?? ''),
    });
    if (results.length >= count) break;
  }
  return results;
}

const BING_ENDPOINT = 'https://www.bing.com/search';
const SEARCH_CACHE_TTL_MS = 10 * 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 200;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Extracts results from Bing's HTML page. Each result is an `li.b_algo` with an `h2 > a` link and a `.b_caption` snippet. */
export function parseBingHtml(html: string, count: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blocks = html.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"/).slice(1);
  for (const block of blocks) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link?.[1] || !/^https?:\/\//.test(link[1])) continue;
    const caption = block.match(/<div[^>]+class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/);
    results.push({
      title: htmlToText(link[2] ?? ''),
      url: unwrapBingUrl(link[1].replace(/&amp;/g, '&')),
      description: htmlToText(caption?.[1] ?? ''),
    });
    if (results.length >= count) break;
  }
  return results;
}

function unwrapBingUrl(raw: string): string {
  const url = new URL(raw);
  const encoded = url.searchParams.get('u');
  if (/(^|\.)bing\.com$/.test(url.hostname) && url.pathname === '/ck/a' && encoded?.startsWith('a1')) {
    const target = Buffer.from(encoded.slice(2), 'base64url').toString('utf8');
    if (/^https?:\/\//.test(target)) return target;
  }
  return raw;
}

async function searchBing(query: string, count: number, fetcher: typeof fetch, signal: AbortSignal): Promise<WebSearchResult[]> {
  const url = new URL(BING_ENDPOINT);
  url.searchParams.set('q', query);
  const chinese = /\p{Script=Han}/u.test(query);
  url.searchParams.set('setlang', chinese ? 'zh-Hans' : 'en');
  const response = await fetcher(url, {
    headers: { 'user-agent': BROWSER_USER_AGENT, 'accept-language': chinese ? 'zh-CN,zh;q=0.9,en;q=0.7' : 'en-US,en;q=0.9', accept: 'text/html' },
    signal,
  });
  if (!response.ok) throw new Error(`Bing search failed with HTTP ${response.status}.`);
  const results = parseBingHtml(await readLimitedText(response), count);
  if (results.length === 0) throw new Error('Bing returned no parseable results for this query.');
  return results;
}

/** Collects an additional source briefly after first success, then cancels outstanding work. */
async function searchKeyless(query: string, count: number, fetcher: typeof fetch): Promise<WebSearchResult[]> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  const collected: WebSearchResult[][] = [];
  const warnings: string[] = [];
  const completed = new Set<number>();
  const sources = [searchBing(query, count, fetcher, signal), searchDuckDuckGo(query, count, fetcher, signal)]
    .map((source, index) => withSignal(source, signal).then((items) => { collected.push(items); return items; }, (error: unknown) => {
      warnings.push(`${index === 0 ? 'Bing' : 'DuckDuckGo'}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }).finally(() => { completed.add(index); }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.any(sources);
    await Promise.race([Promise.allSettled(sources), new Promise<void>((resolve) => { timer = setTimeout(resolve, 200); })]);
    const merged = new Map<string, { item: WebSearchResult; score: number }>();
    for (const items of collected) items.forEach((item, rank) => {
      const key = canonicalSearchUrl(item.url);
      const existing = merged.get(key);
      if (existing) existing.score += 1 / (60 + rank);
      else merged.set(key, { item: { ...item, url: key }, score: 1 / (60 + rank) });
    });
    for (let index = 0; index < sources.length; index += 1) if (!completed.has(index)) warnings.push(`${index === 0 ? 'Bing' : 'DuckDuckGo'}: cancelled after source collection deadline.`);
    const results = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, count).map(({ item }) => item);
    if (results[0] && warnings.length > 0) results[0].search_warnings = [...warnings];
    return results;
  } catch (error) {
    const reasons = error instanceof AggregateError ? error.errors.map(String).join('; ') : String(error);
    throw new Error(`All keyless search sources failed: ${reasons}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function canonicalSearchUrl(raw: string): string {
  const url = assertFetchableUrl(raw);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (/^utm_|^(?:fbclid|gclid|msclkid)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}

async function searchDuckDuckGo(query: string, count: number, fetcher: typeof fetch, signal: AbortSignal): Promise<WebSearchResult[]> {
  const url = new URL(DUCKDUCKGO_ENDPOINT);
  url.searchParams.set('q', query);
  const response = await fetcher(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; Hiero/0.2)', accept: 'text/html' },
    signal,
  });
  if (!response.ok) throw new Error(`Web search failed with HTTP ${response.status}.`);
  const html = await readLimitedText(response);
  if (/anomaly-modal|\bchallenge\b/i.test(html) && !/class="[^"]*\bresult__a\b/.test(html)) {
    throw new Error('DuckDuckGo returned a bot-challenge page instead of results. Try later or use web_fetch on a known URL.');
  }
  const results = parseDuckDuckGoHtml(html, count);
  if (results.length === 0) throw new Error('DuckDuckGo returned no parseable results for this query.');
  return results;
}

/** Uses optional Brave credentials, otherwise public Bing/DDG HTML. */
export async function searchWeb(query: string, count: number, apiKey: string | undefined, fetcher: typeof fetch = fetch): Promise<WebSearchResult[]> {
  if (!apiKey?.trim()) return searchKeyless(query, count, fetcher);
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const url = new URL(BRAVE_ENDPOINT);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(count));
  const response = await withSignal(fetcher(url, {
    headers: { accept: 'application/json', 'x-subscription-token': apiKey.trim() },
    signal,
  }), signal);
  if (!response.ok) throw new Error(`Web search failed with HTTP ${response.status}.`);
  const data = JSON.parse(await withSignal(readLimitedText(response), signal)) as { web?: { results?: Array<{ title?: unknown; url?: unknown; description?: unknown }> } };
  return (data.web?.results ?? []).slice(0, count).map((item) => ({
    title: typeof item.title === 'string' ? htmlToText(item.title) : '',
    url: typeof item.url === 'string' ? item.url : '',
    description: typeof item.description === 'string' ? htmlToText(item.description) : '',
  })).filter((item) => item.url);
}

interface CacheEntry {
  expiresAt: number;
  results: Promise<WebSearchResult[]>;
}

const searchCaches = new WeakMap<typeof fetch, Map<string, CacheEntry>>();

/** Memoises results per query and count for a short TTL. Only successful lookups are cached, so failures are retried. */
export async function searchWebCached(query: string, count: number, apiKey: string | undefined, fetcher: typeof fetch = fetch, ttl = SEARCH_CACHE_TTL_MS): Promise<WebSearchResult[]> {
  let searchCache = searchCaches.get(fetcher);
  if (!searchCache) { searchCache = new Map(); searchCaches.set(fetcher, searchCache); }
  const provider = apiKey?.trim() ? `brave:${createHash('sha256').update(apiKey.trim()).digest('hex')}` : 'keyless';
  const key = `${provider}\n${count}\n${ttl}\n${query.trim()}`;
  const hit = searchCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return structuredClone(await hit.results);
  const results = searchWeb(query, count, apiKey, fetcher);
  if (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) searchCache.delete(searchCache.keys().next().value as string);
  const entry = { expiresAt: Date.now() + ttl, results };
  searchCache.set(key, entry);
  try { return structuredClone(await results); }
  catch (error) { if (searchCache.get(key) === entry) searchCache.delete(key); throw error; }
}

const ENRICH_TOP_N = 3;

/** Compatibility helper: failed pages retain snippets and expose an error. */
export async function enrichWithPageText(results: WebSearchResult[], fetcher: typeof fetch = fetch, lookup: typeof dnsLookup = dnsLookup): Promise<Array<WebSearchResult & { content?: string; error?: string }>> {
  return Promise.all(results.map(async (result, index) => {
    if (index >= ENRICH_TOP_N) return result;
    try {
      const page = await fetchWebPage(result.url, fetcher, lookup);
      return { ...result, content: page.text.slice(0, 4000) };
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

/** Network tools are always marked `networkAccess`, so the gateway asks for approval outside auto mode. */
export function createWebSearchTool(apiKey: string | undefined): ReturnType<typeof createWebEvidenceTools>['search'] {
  return createWebEvidenceTools(apiKey).search;
}

export function createWebFetchTool(): RegisteredTool<z.infer<typeof webFetchInput>, WebFetchResult> {
  return {
    name: 'web_fetch',
    inputSchema: webFetchInput,
    effect: 'external',
    networkAccess: true,
    execute: async ({ url }) => fetchWebPage(url),
  };
}
