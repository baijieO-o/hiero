import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebEvidenceTools, selectEvidence } from '../src/web-evidence.js';
import { canonicalSearchUrl, fetchWebPage, searchWeb, searchWebCached, webSearchInput } from '../src/web-tools.js';

const lookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as never;
const bing = (urls: string[]) => urls.map((url, i) => `<li class="b_algo"><h2><a href="${url}">Widget version ${i}</a></h2><div class="b_caption"><p>Widget release information</p></div></li>`).join('');

test('selectEvidence selects late relevant text with version and negative context, including Chinese', () => {
  const noise = Array.from({ length: 30 }, (_, i) => `Navigation irrelevant section ${i} ${'misc '.repeat(25)}`).join('\n');
  const text = `${noise}\nOnly version 2.0 is supported.\nWidget configuration is NOT available on version 1.0.\nUse the legacy adapter instead.`;
  const excerpts = selectEvidence(text, 'Widget configuration', 1200).join('\n');
  assert.match(excerpts, /NOT available/);
  assert.match(excerpts, /Only version 2.0/);
  assert.match(excerpts, /legacy adapter/);
  assert.ok(excerpts.length <= 1200);
  assert.match(selectEvidence(`${noise}\n配置不支持旧版本，需要兼容适配器。`, '配置旧版本').join('\n'), /不支持旧版本/);
});

test('search evidence is bounded, cached, locally readable and isolated from other runs', async () => {
  let requests = 0;
  const fetcher = (async (input: string | URL | Request) => {
    requests += 1;
    const url = String(input);
    if (url.includes('bing.com')) return new Response(bing(['https://a.example/one?utm_source=search', 'https://a.example/one', 'https://b.example/two', 'https://c.example/three', 'https://d.example/four']));
    if (url.includes('duckduckgo')) return new Response('challenge anomaly-modal', { status: 202 });
    return new Response(`<meta property="article:published_time" content="2026-12-01"><main><p>Widget release information.</p><p>${'Additional detail. '.repeat(900)}</p></main>`, { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const tools = createWebEvidenceTools(undefined, fetcher, lookup);
  const input = webSearchInput.parse({ query: 'Widget release', count: 5 });
  const [first, concurrent] = await Promise.all([tools.search.execute(input), tools.search.execute(input)]);
  assert.equal(requests, 5, 'two engines plus three unique page fetches, even concurrently');
  assert.ok(JSON.stringify(first).length <= 7000);
  assert.equal(first.results.length, 4);
  assert.equal(first.status, 'partial');
  const entry = first.results.find((item) => item.reference);
  assert.ok(entry?.reference);
  assert.equal(entry.published_at, '2026-12-01T00:00:00.000Z');
  assert.ok(concurrent.results.some((item) => item.cached));
  const read = await tools.read.execute({ reference: entry.reference, offset: 0 });
  assert.equal(read.text.length, 3000);
  assert.equal(read.next_offset, 3000);
  assert.ok(read.text.startsWith('Widget release'));
  const other = createWebEvidenceTools(undefined, fetcher, lookup);
  assert.throws(() => other.read.execute({ reference: entry.reference!, offset: 0 }), /Unknown or expired/);
  assert.throws(() => tools.read.execute({ reference: entry.reference!, offset: 999999 }), /beyond/);
  const again = await tools.search.execute(input);
  assert.equal(requests, 5);
  assert.ok(again.results.filter((item) => item.status === 'read').every((item) => item.cached));
});

test('publication filters do not mistake modified/fetched dates for publication; failed pages remain explicit', async () => {
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('bing.com')) return new Response(bing(['https://old.example/', 'https://unknown.example/', 'https://error.example/']));
    if (url.includes('duckduckgo')) return new Response('nothing');
    if (url.includes('error.example')) return new Response('Widget success-looking error', { status: 503 });
    const date = url.includes('old.example') ? '<meta content="2020-01-01" property="article:published_time">' : '';
    return new Response(`${date}<meta property="article:modified_time" content="2026-12-05"><p>Widget release details.</p>`, { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const tools = createWebEvidenceTools(undefined, fetcher, lookup);
  const result = await tools.search.execute(webSearchInput.parse({ query: 'Widget', after: '2026-01-01' }));
  assert.equal(result.results[0]?.status, 'outside_time_range');
  assert.deepEqual(result.results[0]?.excerpts, []);
  assert.equal(result.results[1]?.status, 'read');
  assert.equal(result.results[1]?.date_basis, 'unknown');
  assert.equal(result.results[2]?.status, 'failed');
  assert.match(result.results[2]?.error ?? '', /HTTP 503/);
  await assert.rejects(async () => tools.search.execute(webSearchInput.parse({ query: 'Widget', after: '2026-12-01', before: '2020-01-01' })), /after/);
});

test('search merges matching URLs, unwraps Bing redirects and aborts unfinished sources', async () => {
  let aborted = false;
  const target = 'https://a.example/doc?utm_campaign=x';
  const redirect = `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64url')}`;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('bing.com')) return new Response(bing([redirect]));
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); }, { once: true }));
  }) as typeof fetch;
  const results = await searchWeb('Widget', 5, undefined, fetcher);
  assert.equal(aborted, true);
  assert.equal(results[0]?.url, 'https://a.example/doc');
  assert.equal(canonicalSearchUrl('https://a.example/doc?b=2&utm_source=s&a=1#part'), 'https://a.example/doc?a=1&b=2');
});

test('cached results are independent copies and failed lookups can retry', async () => {
  let fail = true;
  let requests = 0;
  const fetcher = (async () => { requests += 1; if (fail) throw new Error('offline'); return new Response(bing(['https://a.example/'])); }) as typeof fetch;
  await assert.rejects(searchWebCached('retry query', 2, undefined, fetcher), /offline/);
  fail = false;
  const first = await searchWebCached('retry query', 2, undefined, fetcher);
  first[0]!.title = 'mutated';
  const count = requests;
  const second = await searchWebCached('retry query', 2, undefined, fetcher);
  assert.notEqual(second[0]?.title, 'mutated');
  assert.equal(count, requests);
});

test('two successful sources fuse duplicate URLs ahead of single-source hits', async () => {
  const fetcher = (async (input: string | URL | Request) => {
    if (String(input).includes('bing.com')) return new Response(bing(['https://first.example/', 'https://shared.example/?utm_source=bing']));
    return new Response('<div class="result"><a class="result__a" href="https://other.example/">Other</a></div><div class="result"><a class="result__a" href="https://shared.example/">Shared</a></div>');
  }) as typeof fetch;
  const result = await searchWeb('fusion', 5, undefined, fetcher);
  assert.equal(result.length, 3);
  assert.equal(result[0]?.url, 'https://shared.example/');
  assert.equal(result[0]?.search_warnings, undefined);
});

test('local references expire without silently fetching again', async (t) => {
  let calls = 0;
  const fetcher = (async (input: string | URL | Request) => {
    calls += 1;
    if (String(input).includes('bing.com')) return new Response(bing(['https://expiry.example/']));
    if (String(input).includes('duckduckgo')) return new Response('nothing');
    return new Response('<p>Widget details</p>', { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const tools = createWebEvidenceTools(undefined, fetcher, lookup);
  const result = await tools.search.execute(webSearchInput.parse({ query: 'expiry' }));
  const reference = result.results[0]?.reference;
  assert.ok(reference);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 600001);
  assert.throws(() => tools.read.execute({ reference, offset: 0 }), /expired/);
  assert.equal(calls, 3);
});

test('page fetch uses one deadline for DNS and rejects error and binary pages', async () => {
  const stalledLookup = (() => new Promise(() => undefined)) as typeof lookup;
  await assert.rejects(fetchWebPage('https://a.example/', fetch, stalledLookup, AbortSignal.timeout(20)), /timeout/i);
  await assert.rejects(fetchWebPage('https://a.example/', (async () => new Response('x', { status: 404 })) as typeof fetch, lookup), /HTTP 404/);
  await assert.rejects(fetchWebPage('https://a.example/', (async () => new Response('x', { headers: { 'content-type': 'application/pdf' } })) as typeof fetch, lookup), /Unsupported/);
});
