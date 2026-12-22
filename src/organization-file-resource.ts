import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { OrganizationResourceAdapter } from './organization-resources.js';

const MAX_BYTES = 200_000;

export class OrganizationFileResource implements OrganizationResourceAdapter {
  private readonly root: string;
  private readonly rootIdentity: { dev: bigint; ino: bigint };
  private readonly parts: readonly string[];

  public constructor(workspace: string, private readonly resource: string) {
    this.parts = resource.split('/');
    if (this.parts.some((part) => !part || part === '.' || part === '..' || /[\\:<>"|?*\x00-\x1f]|[. ]$|^(CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))) {
      throw new Error('Organization file requires a workspace-relative resource name.');
    }
    this.root = realpathSync.native(workspace);
    const root = lstatSync(this.root, { bigint: true });
    if (!root.isDirectory() || root.ino === 0n) throw new Error('Organization workspace must be an identifiable directory.');
    this.rootIdentity = { dev: root.dev, ino: root.ino };
  }

  public read(resource: string): { version: string; content: string } {
    if (resource !== this.resource) throw new Error('Organization file resource does not match the configured file.');
    const target = join(this.root, ...this.parts);
    const inspected = this.inspect(target);
    const fd = openSync(target, 'r');
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.dev !== inspected.dev || before.ino !== inspected.ino) {
        throw new Error('Organization file identity changed before reading.');
      }
      if (before.size > MAX_BYTES) throw new Error('Organization file exceeds the text size limit.');
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let count = 0;
      while (count < buffer.length) {
        const bytesRead = readSync(fd, buffer, count, buffer.length - count, null);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const after = this.inspect(target);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || BigInt(count) !== before.size) {
        throw new Error('Organization file changed while reading.');
      }
      const bytes = buffer.subarray(0, count);
      if (bytes.includes(0)) throw new Error('Organization file is not UTF-8 text.');
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch (cause) { throw new Error('Organization file is not UTF-8 text.', { cause }); }
      const version = `${after.dev}:${after.ino}:${createHash('sha256').update(bytes).digest('hex')}`;
      return { version, content };
    } finally {
      closeSync(fd);
    }
  }

  private inspect(target: string) {
    const root = lstatSync(this.root, { bigint: true });
    if (!root.isDirectory() || root.dev !== this.rootIdentity.dev || root.ino !== this.rootIdentity.ino) {
      throw new Error('Organization workspace identity changed.');
    }
    let current = this.root;
    for (const part of this.parts) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Linked organization file paths are not supported.');
    }
    const resolved = realpathSync.native(target);
    if (relative(target, resolved) !== '') throw new Error('Organization file path resolves to a different target.');
    const stat = lstatSync(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n) throw new Error('Organization resources require an identifiable regular file without additional links.');
    return stat;
  }
}
