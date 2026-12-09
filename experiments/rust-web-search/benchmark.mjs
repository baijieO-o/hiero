import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { selectEvidence, createWebEvidenceTools } from '../../dist/src/web-evidence.js';

const binary = fileURLToPath(new URL('./target/release/hiero-search-experiment.exe', import.meta.url));
const started = performance.now();
const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let communicationFailure;
child.on('error', (error) => { communicationFailure = error; });
async function request(input) {
  if (communicationFailure) throw communicationFailure;
  child.stdin.write(`${JSON.stringify(input)}\n`);
  const line = await lines.next();
  if (line.done) throw new Error(`Rust process terminated: ${child.exitCode}`);
  const result = JSON.parse(line.value);
  if (result.error) throw new Error(result.error);
  // Rust returns UTF-16 [offset, length] ranges; slice locally so no excerpt content
  // crosses the pipe. `slice` counts UTF-16 units, matching the Rust side exactly.
  result.excerpts = result.excerpts.map(([offset, length]) => input.text.slice(offset, offset + length));
  return result;
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const summary = (values) => ({ median_ms: median(values), min_ms: Math.min(...values), max_ms: Math.max(...values) });
const report = { scope: 'Evidence selection only; not a full Rust web_search replacement', recorded_at: new Date().toISOString(), node: process.version, cpu: [], network: [] };
const cases = [
  { name: 'English 20k', query: 'Node.js release support schedule', text: Array.from({ length: 300 }, (_, i) => `Paragraph ${i}: ${i % 7 === 0 ? 'Node.js release support schedule and maintenance details.' : 'Background information with other details and surrounding conditions.'}`).join('\n').slice(0, 20_000) },
  { name: 'Chinese 20k', query: '最新版本 发布时间', text: Array.from({ length: 900 }, (_, i) => `段落${i}：${i % 9 === 0 ? '最新版本发布时间及维护支持条件。' : '其他背景信息以及需要保留的限制与上下文。'}`).join('\n').slice(0, 20_000) },
  { name: 'Long paragraph', query: 'release', text: ('release support details 中文说明 '.repeat(800)).slice(0, 20_000) },
];
try {
  await request({ text: '', query: '' });
  report.process_start_and_first_reply_ms = performance.now() - started;
  const edgeCases = [
    { text: '', query: 'query', budget: 1200 },
    { text: 'same\nsame\n target \nafter', query: 'target', budget: 12 },
    { text: '无关\n发布版本\n后文', query: '版本', budget: 6 },
    { text: 'word', query: 'word', budget: 0 },
    { text: 'a'.repeat(599) + '😀after\nnext', query: 'after', budget: 1200 },
    { text: 'background\n𠀀𠀁版本\nnext', query: '𠀀𠀁版本', budget: 1200 },
  ];
  for (let i = 0; i < 100; i++) {
    edgeCases.push({ text: Array.from({ length: 15 }, (_, j) => `${j % 4 === 0 ? '发布 target' : 'context'} ${'x'.repeat((i * 31 + j * 17) % 700)}`).join('\n'), query: i % 2 ? '发布' : 'target', budget: (i * 73) % 1500 });
  }
  for (const item of [...edgeCases, ...cases]) {
    const actual = await request(item);
    assert.deepEqual(actual.excerpts, selectEvidence(item.text, item.query, item.budget), `Parity: ${item.name ?? JSON.stringify(item)}`);
  }
  report.parity_cases_passed = edgeCases.length + cases.length;
  for (const item of cases) {
    const iterations = 1000;
    for (let i = 0; i < 100; i++) selectEvidence(item.text, item.query);
    await request({ ...item, iterations: 100 });
    const ts = [], rust = [], ipc = [];
    for (let round = 0; round < 7; round++) {
      const measureTs = () => {
        const start = performance.now();
        for (let i = 0; i < iterations; i++) selectEvidence(item.text, item.query);
        ts.push((performance.now() - start) / iterations);
      };
      if (round % 2 === 0) measureTs();
      const response = await request({ ...item, iterations });
      rust.push(response.elapsed_ns / 1e6 / iterations);
      if (round % 2 !== 0) measureTs();
      const start = performance.now();
      for (let i = 0; i < 30; i++) await request(item);
      ipc.push((performance.now() - start) / 30);
    }
    report.cpu.push({ name: item.name, input_utf16_chars: item.text.length, iterations_per_round: iterations, rounds: 7, typescript: summary(ts), rust_internal: summary(rust), rust_with_ipc: summary(ipc), internal_speedup: median(ts) / median(rust), integrated_speedup: median(ts) / median(ipc) });
  }
  if (process.argv.includes('--network')) {
    for (const query of ['Node.js release schedule official', 'Rust stable release official', 'TypeScript release notes official']) {
      // Unique fetch identity isolates both existing caches without changing the query.
      const fetcher = (...args) => fetch(...args);
      const tools = createWebEvidenceTools(undefined, fetcher);
      for (const cache of ['cold', 'warm']) {
        const start = performance.now();
        try {
          const output = await tools.search.execute({ query, count: 5 });
          report.network.push({ query, cache, elapsed_ms: performance.now() - start, json_utf16_chars: JSON.stringify(output).length, status: output.status, results: output.results.map(({ url, status, excerpts }) => ({ url, status, excerpt_chars: excerpts.join('\n').length })), warnings: output.source_warnings });
        } catch (error) {
          report.network.push({ query, cache, elapsed_ms: performance.now() - start, error: String(error) });
        }
      }
    }
  }
  await writeFile(new URL('./results.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  child.stdin.end();
  if (child.exitCode === null) await once(child, 'exit');
  await lines.return();
}
