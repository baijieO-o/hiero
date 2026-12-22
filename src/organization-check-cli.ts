import { readFile } from 'node:fs/promises';
import { checkOrganization } from './organization-check.js';

const [file, ...extra] = process.argv.slice(2);
if (!file || extra.length > 0) {
  console.error('Usage: node dist\\src\\organization-check-cli.js <organization.json>');
  process.exitCode = 2;
} else {
  try {
    const input: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    const result = await checkOrganization(input);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Organization check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
