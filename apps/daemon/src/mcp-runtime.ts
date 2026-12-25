import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PACKAGE_NAME = '@land/mcp-tools';
const APP_ROOT = resolve(import.meta.dirname, '../../..');
const FALLBACK_VERSION = '2.0.0';
const SEMVER_SHORT_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const SEMVER_FULL_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ASYNC_RETRY_DELAYS_MS = [25, 50, 100] as const;
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WRITE_OPTIONS = { encoding: 'utf8', flag: 'wx', mode: 0o644 } as const;
const LEGACY_ARTIFACT_NAMES = new Set(['mcp-configs', 'daemon.token']);

function normalizeVersion(raw: string): string {
  const cleaned = raw.trim().replace(/^v/i, '');
  if (SEMVER_FULL_RE.test(cleaned)) return cleaned;
  if (SEMVER_SHORT_RE.test(cleaned)) return `${cleaned}.0`;
  return '';
}

function readPackageVersion(root: string): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).version;
      if (typeof value === 'string') return normalizeVersion(value);
    }
  } catch { /* Fall back to default version below. */ }
  return '';
}

export function resolveMcpVersion(root = APP_ROOT): string {
  try {
    const normalized = normalizeVersion(readFileSync(join(root, 'VERSION'), 'utf8'));
    if (normalized) return normalized;
  } catch { /* Try package.json before falling back. */ }
  return readPackageVersion(root) || FALLBACK_VERSION;
}

export const MCP_VERSION = resolveMcpVersion();

export const mcpEntry = (runtime: string): string => join(runtime, 'node_modules', PACKAGE_NAME, 'server.mjs');

function mcpPackageDir(runtime: string): string {
  return join(validateRuntimePath(runtime), 'node_modules', PACKAGE_NAME);
}

function validateRuntimePath(runtime: string): string {
  if (typeof runtime !== 'string' || !runtime.trim() || runtime.includes('\0')) {
    throw new Error('Некорректный путь среды MCP');
  }
  return resolve(runtime);
}

function resolveStdioEntry(): string {
  const compiled = resolve(import.meta.dirname, 'mcp-stdio.js');
  if (existsSync(compiled)) return compiled;
  return resolve(import.meta.dirname, 'mcp-stdio.ts');
}

function buildPackageJson(runtime: string, entry: string): string {
  return JSON.stringify(
    {
      name: PACKAGE_NAME,
      version: MCP_VERSION,
      private: true,
      type: 'module',
      main: 'server.mjs',
      exports: './server.mjs',
      files: ['server.mjs'],
      landRuntime: {
        node: process.execPath,
        runtime,
        entry,
      },
    },
    null,
    2,
  ) + '\n';
}

function buildLauncherScript(runtime: string, entry: string): string {
  return [
    "import { spawn } from 'node:child_process';",
    "import { existsSync } from 'node:fs';",
    '',
    `const RUNTIME_DIR = ${JSON.stringify(runtime)};`,
    `const DAEMON_ENTRY = ${JSON.stringify(entry)};`,
    `const FALLBACK_NODE = ${JSON.stringify(process.execPath)};`,
    'const nodeBin = process.execPath || FALLBACK_NODE;',
    '',
    'if (!existsSync(DAEMON_ENTRY)) {',
    '  process.stderr.write(`MCP server entry not found: ${DAEMON_ENTRY}\\n`);',
    '  process.exit(1);',
    '}',
    '',
    'const child = spawn(',
    '  nodeBin,',
    "  ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, ...process.argv.slice(2)],",
    '  {',
    "    stdio: 'inherit',",
    '    shell: false,',
    '    windowsHide: true,',
    '    env: { ...process.env, LAND_MCP_RUNTIME: RUNTIME_DIR },',
    '  },',
    ');',
    '',
    "child.on('error', (error) => {",
    '  process.stderr.write(`Failed to launch MCP server: ${error.message}\\n`);',
    '  process.exit(1);',
    '});',
    '',
    "for (const signal of ['SIGINT', 'SIGTERM']) {",
    '  process.on(signal, () => {',
    '    if (!child.killed) child.kill(signal);',
    '  });',
    '}',
    '',
    "child.on('exit', (code, signal) => {",
    '  if (signal) process.kill(process.pid, signal);',
    '  else process.exit(code ?? 1);',
    '});',
    '',
  ].join('\n');
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const waitMs = ASYNC_RETRY_DELAYS_MS[attempt];
      const code = errorCode(error);
      if (waitMs === undefined || !code || !RETRYABLE_FS_CODES.has(code)) throw error;
      await delay(waitMs);
    }
  }
}

async function atomicWriteFile(target: string, content: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let created = false;
  let renamed = false;
  try {
    await writeFile(tmp, content, WRITE_OPTIONS);
    created = true;
    await renameWithRetry(tmp, target);
    renamed = true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') created = true;
    throw error;
  } finally {
    if (created && !renamed) {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}

export async function bundledInstalled(runtime: string): Promise<boolean> {
  try {
    const resolvedRuntime = validateRuntimePath(runtime);
    const entry = resolveStdioEntry();
    const pkgDir = mcpPackageDir(resolvedRuntime);
    const [actualScript, actualPkg] = await Promise.all([
      readFile(join(pkgDir, 'server.mjs'), 'utf8'),
      readFile(join(pkgDir, 'package.json'), 'utf8'),
    ]);
    return actualScript === buildLauncherScript(resolvedRuntime, entry) &&
      actualPkg === buildPackageJson(resolvedRuntime, entry);
  } catch {
    return false;
  }
}

export async function installBundledMcp(runtime: string): Promise<string> {
  const resolvedRuntime = validateRuntimePath(runtime);
  if (await bundledInstalled(resolvedRuntime)) return MCP_VERSION;
  const entry = resolveStdioEntry();
  const pkgDir = mcpPackageDir(resolvedRuntime);
  await mkdir(pkgDir, { recursive: true });
  await atomicWriteFile(join(pkgDir, 'package.json'), buildPackageJson(resolvedRuntime, entry));
  await atomicWriteFile(join(pkgDir, 'server.mjs'), buildLauncherScript(resolvedRuntime, entry));
  if (!(await bundledInstalled(resolvedRuntime))) {
    throw new Error('Не удалось записать локальный MCP runtime');
  }
  return MCP_VERSION;
}

function normalizePathKey(value: string): string {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSafeLegacyTarget(target: string, allowedParents: Map<string, Set<string>>): boolean {
  if (!target || target.includes('\0')) return false;
  const name = basename(target);
  if (!LEGACY_ARTIFACT_NAMES.has(name)) return false;
  const parent = dirname(target);
  if (parent === target) return false;
  const parents = allowedParents.get(name);
  return !!parents && parents.has(normalizePathKey(parent));
}

export async function cleanupLegacyMcpArtifacts(cwd?: string): Promise<string[]> {
  const home = resolve(homedir());
  const homeLandDir = join(home, '.land');
  const envLandHome = process.env.LAND_HOME?.trim();
  const validEnvLandHome = envLandHome && !envLandHome.includes('\0') ? resolve(envLandHome) : undefined;
  const validCwd = typeof cwd === 'string' && cwd.trim() && !cwd.includes('\0') ? resolve(cwd) : undefined;

  const configParents = new Set<string>([normalizePathKey(homeLandDir)]);
  const tokenParents = new Set<string>([normalizePathKey(homeLandDir)]);
  const candidates: string[] = [
    join(homeLandDir, 'mcp-configs'),
    join(homeLandDir, 'daemon.token'),
  ];

  if (validEnvLandHome) {
    configParents.add(normalizePathKey(validEnvLandHome));
    tokenParents.add(normalizePathKey(validEnvLandHome));
    candidates.push(join(validEnvLandHome, 'mcp-configs'), join(validEnvLandHome, 'daemon.token'));
  }

  if (validCwd) {
    const cwdLandDir = join(validCwd, '.land');
    configParents.add(normalizePathKey(cwdLandDir));
    candidates.push(join(cwdLandDir, 'mcp-configs'));
  }

  const allowedParents = new Map<string, Set<string>>([
    ['mcp-configs', configParents],
    ['daemon.token', tokenParents],
  ]);

  const seen = new Set<string>();
  const removed: string[] = [];

  for (const candidate of candidates) {
    const target = resolve(candidate);
    const key = normalizePathKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isSafeLegacyTarget(target, allowedParents)) continue;

    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(target);
    } catch {
      continue;
    }

    const name = basename(target);
    try {
      if (info.isSymbolicLink()) {
        await rm(target, { force: true });
        removed.push(target);
      } else if (name === 'mcp-configs' && info.isDirectory()) {
        await rm(target, { recursive: true, force: true });
        removed.push(target);
      } else if (name === 'daemon.token' && info.isFile()) {
        await rm(target, { force: true });
        removed.push(target);
      }
    } catch {
      // Skip locked or inaccessible legacy artifacts without failing startup.
    }
  }

  return removed;
}
