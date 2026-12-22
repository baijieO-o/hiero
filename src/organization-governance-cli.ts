import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { normalizeEndpoint } from './llm-env.js';
import { ModelGateway, OpenAICompatibleTransport, parseTokenList } from './model-gateway.js';
import { runGovernedOrganization } from './organization-governance-model.js';
import { buildOrganizationCapabilities } from './organization-capabilities.js';
import { ORGANIZATION_TRACE_MAX_BYTES } from './organization-run-trace.js';

const input = z.strictObject({ root: z.string(), blueprint: z.unknown(), memberLimit: z.number().int().positive(), turnLimit: z.number().int().positive(), capabilities: z.unknown().optional() });
const [file, ...extra] = process.argv.slice(2);
const publicTraceOnly = extra.length === 1 && extra[0] === '--public-trace';
if (!file || (extra.length && !publicTraceOnly)) {
  console.error('Usage: node dist\\src\\organization-governance-cli.js <run.json> [--public-trace]');
  process.exitCode = 2;
} else {
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once('SIGINT', interrupt);
  try {
    const { HIERO_LLM_ENDPOINT: endpoint, HIERO_LLM_MODEL: model, HIERO_LLM_TOKENS: tokens } = process.env;
    if (!endpoint || !model || model === 'auto') throw new Error('Set HIERO_LLM_ENDPOINT and an explicit HIERO_LLM_MODEL.');
    const config = input.parse(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
    const gateway = new ModelGateway(new OpenAICompatibleTransport(normalizeEndpoint(endpoint)), parseTokenList(tokens));
    const { capabilities, ...run } = config;
    const workspace = process.cwd();
    const catalog = capabilities === undefined ? undefined : buildOrganizationCapabilities(capabilities, workspace, { gateway, model }, process.env.HIERO_BRAVE_API_KEY);
    try {
      const { publicTrace, ...result } = await runGovernedOrganization({ ...run, gateway, model, workspace, signal: stop.signal, ...(catalog ? { capabilities: catalog.profiles } : {}) });
      const json = JSON.stringify(publicTraceOnly ? publicTrace : result, null, 2);
      if (publicTraceOnly && Buffer.byteLength(json + '\r\n', 'utf8') > ORGANIZATION_TRACE_MAX_BYTES) throw new Error('Public organization trace exceeds 1 MiB.');
      console.log(json);
      if (result.status !== 'settled') process.exitCode = 1;
    } finally {
      await catalog?.close();
    }
  } catch (cause) {
    console.error(`Organization run failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
}
