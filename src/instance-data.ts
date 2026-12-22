import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';

let startupStorage: { activeDirectory: string; environmentOverride: boolean } | undefined;

function defaultDataRoot(): string {
  return join(homedir(), '.hiero-zero');
}

function storageSettingsPath(): string {
  return join(defaultDataRoot(), 'storage-settings', `${instanceKey()}.json`);
}

function isFullyQualified(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > sep.length);
}

function validateSavedRoot(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !isFullyQualified(value) || value.includes('\0')) {
    throw new Error('请输入完整的绝对目录路径，例如 D:\\HieroData。');
  }
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:*?"<>|]*$/i.test(value)) {
    throw new Error('请选择带盘符的目录，例如 D:\\HieroData；不支持 UNC 或设备路径。');
  }
  const root = normalize(value);
  return root.endsWith(sep) && root !== parse(root).root ? root.slice(0, -1) : root;
}

function readSavedRoot(): string | null {
  const path = storageSettingsPath();
  try {
    return validateSavedRoot(JSON.parse(readFileSync(path, 'utf8')));
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return null;
    throw new Error(`无法读取存储设置 ${path}：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function resolveStartupStorage() {
  const configured = process.env.HIERO_DATA_ROOT;
  if (configured !== undefined && !isFullyQualified(configured)) {
    throw new Error('HIERO_DATA_ROOT must be a fully qualified absolute directory path. Unset it to use the default.');
  }
  return {
    activeDirectory: join(configured ?? readSavedRoot() ?? defaultDataRoot(), 'instances', instanceKey()),
    environmentOverride: configured !== undefined,
  };
}

function directoryKey(path: string): string {
  return createHash('sha256').update(realpathSync.native(path)).digest('hex');
}

export function instanceKey(): string {
  return directoryKey(process.cwd());
}

export function instanceDataDir(): string {
  return (startupStorage ?? resolveStartupStorage()).activeDirectory;
}

export function initializeInstanceDataDir(): string {
  startupStorage ??= resolveStartupStorage();
  return startupStorage.activeDirectory;
}

export function instanceStorageSettings() {
  return { ...(startupStorage ?? resolveStartupStorage()), savedRoot: readSavedRoot(), defaultRoot: defaultDataRoot() };
}

export function saveInstanceStorageRoot(value: unknown): ReturnType<typeof instanceStorageSettings> {
  const active = startupStorage ?? resolveStartupStorage();
  const root = validateSavedRoot(value);
  const directory = join(root ?? defaultDataRoot(), 'instances', instanceKey());
  // Probe the actual instance directory, not just its parent or a path's syntax.
  mkdirSync(directory, { recursive: true });
  const probe = join(directory, `.hiero-write-check-${randomUUID()}`);
  writeFileSync(probe, '', { flag: 'wx' });
  rmSync(probe);

  const path = storageSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(root)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return { ...active, savedRoot: root, defaultRoot: defaultDataRoot() };
}

export function instanceWorkspaceDataDir(workspace: string): string {
  return join(instanceDataDir(), 'workspaces', directoryKey(workspace));
}
