import { spawn, execFile, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { OfficeRelease, UpdateState } from '@land/protocol';
import { maskSecrets } from './mcp.ts';

export const APP_ROOT = resolve(import.meta.dirname, '../../..');
export const REPO_URL = 'https://github.com/team-ph4r0s/land.inc';
export const RELEASES_URL = `${REPO_URL}/releases`;
export const QUICK_COMMAND_TIMEOUT_MS = 30_000;
export const UPDATE_TIMEOUT_MS = 300_000;
export const UPDATE_IPC_WATCHDOG_MS = 300_000;
export const MAX_KEPT_VERSIONS = 3;
export const MAX_KEPT_BACKUPS = 3;

const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_VERSION_LENGTH = 64;
const MAX_URL_LENGTH = 2_048;
const MAX_RELEASE_NOTES_LENGTH = 12_000;
const VERSION_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:\.(0|[1-9]\d{0,3}))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;
const SHA_RE = /^[a-f0-9]{40,64}$/;
const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
]);
const NPM_RELATIVE_PATHS = [
  'node_modules/npm/bin/npm-cli.js',
  '../lib/node_modules/npm/bin/npm-cli.js',
  '../share/nodejs/npm/bin/npm-cli.js',
  '../share/npm/bin/npm-cli.js',
] as const;
const POSIX_SYSTEM_DIRS = [
  '/usr/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/opt/local/bin',
  '/usr/share/nodejs/npm/bin',
  '/usr/local/lib/node_modules/npm/bin',
  '/opt/homebrew/lib/node_modules/npm/bin',
] as const;

interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly hasPatch: boolean;
  readonly prerelease: readonly string[];
}

export interface FindNpmOptions {
  node?: string;
  path?: string;
  appData?: string;
  localAppData?: string;
  home?: string;
  voltaHome?: string;
  nvmDir?: string;
  fnmDir?: string;
  systemDirs?: string[];
  platform?: NodeJS.Platform;
}

export interface UpdatesServiceOptions {
  root?: string;
  fake?: boolean;
  runner?: Runner;
  managed?: boolean;
  watchdogMs?: number;
}

export type Runner = (command: string, args: string[], cwd: string) => Promise<string>;

export const version = (root = APP_ROOT): string => readFileSync(join(root, 'VERSION'), 'utf8').trim();

function parseVersion(value: unknown): ParsedVersion | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VERSION_LENGTH) return null;
  const match = VERSION_RE.exec(value);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  for (const part of prerelease) {
    if (/^\d+$/.test(part) && !NUMERIC_ID_RE.test(part)) return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    hasPatch: match[3] !== undefined,
    prerelease,
  };
}

export const validVersion = (value: unknown): value is string => parseVersion(value) !== null;

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    const leftNum = NUMERIC_ID_RE.test(left);
    const rightNum = NUMERIC_ID_RE.test(right);
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1;
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error('Некорректный формат версии для сравнения');
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

export function newer(a: string, b: string): boolean {
  if (!validVersion(a) || !validVersion(b)) return false;
  return compareVersions(a, b) > 0;
}

export function validateReleaseUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_URL_LENGTH) {
    throw new Error('Некорректный адрес релиза');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('Некорректный адрес релиза');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Адрес релиза должен использовать HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Адрес релиза не должен содержать учётные данные');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Адрес релиза использует недопустимый порт');
  }
  if (!ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Адрес релиза должен вести на разрешённый хост GitHub');
  }
  return parsed.toString();
}

export function githubRepo(remote: string): string {
  const match = remote.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  if (!match) throw new Error('Обновление поддерживает origin на github.com без токена в URL');
  const repo = match[1];
  const [owner, name] = repo.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..' || owner.startsWith('-') || name.startsWith('-')) {
    throw new Error('Обновление поддерживает origin на github.com без токена в URL');
  }
  return repo;
}

function killProcessTree(child: ChildProcess, platform = process.platform): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* process already exited */ }
      }
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* process already exited */ }
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* process already exited */ }
    }
  }, KILL_GRACE_MS);
  forceTimer.unref?.();
}

function runWithTimeout(command: string, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let totalStdout = 0;
    let totalStderr = 0;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const finish = (err?: Error, stdout = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (err) rejectPromise(err);
      else resolvePromise(stdout.trim());
    };

    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      fallbackTimer = setTimeout(() => {
        finish(new Error(`Операция обновления превысила лимит ожидания (${Math.round(timeoutMs / 1000)} с) и была остановлена`));
      }, KILL_GRACE_MS);
      fallbackTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      totalStdout += chunk.length;
      if (totalStdout > MAX_BUFFER_BYTES) {
        overflowed = true;
        killProcessTree(child);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      totalStderr += chunk.length;
      if (totalStderr > MAX_BUFFER_BYTES) {
        overflowed = true;
        killProcessTree(child);
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once('error', (error) => {
      finish(new Error(`Не удалось запустить процесс обновления: ${maskSecrets(error.message)}`));
    });

    child.once('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = maskSecrets(Buffer.concat(stderrChunks).toString('utf8').trim());
      if (timedOut) {
        finish(new Error(`Операция обновления превысила лимит ожидания (${Math.round(timeoutMs / 1000)} с) и была остановлена`));
        return;
      }
      if (overflowed) {
        finish(new Error('Вывод процесса обновления превысил допустимый размер'));
        return;
      }
      if (code !== 0) {
        const err = new Error(stderr || `Процесс обновления завершился с кодом ${code ?? 'unknown'}`) as Error & { stderr?: string; code?: number | null };
        err.stderr = stderr;
        err.code = code;
        finish(err);
        return;
      }
      finish(undefined, stdout);
    });
  });
}

export const run: Runner = async (command, args, cwd) => {
  const timeoutMs = command === 'gh' || args[0] === 'ls-remote' ? QUICK_COMMAND_TIMEOUT_MS : UPDATE_TIMEOUT_MS;
  return runWithTimeout(command, args, cwd, timeoutMs);
};

export async function clean(root: string, runner = run): Promise<void> {
  if (await runner('git', ['status', '--porcelain', '--untracked-files=normal'], root)) {
    throw new Error('В установленной версии есть локальные изменения. Сохраните их коммитом или уберите вручную перед обновлением; офис их не перезаписывает');
  }
}

function isNpmCliFile(candidate: string | undefined): candidate is string {
  if (!candidate || !isAbsolute(candidate) || basename(candidate).toLowerCase() !== 'npm-cli.js') return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function listSubdirsDesc(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  } catch {
    return [];
  }
}

function candidatesFromDir(dir: string): string[] {
  const results = NPM_RELATIVE_PATHS.map((rel) => join(dir, rel));
  for (const shimName of ['npm', 'npm.cmd']) {
    const shimPath = join(dir, shimName);
    try {
      const resolved = realpathSync(shimPath);
      if (basename(resolved).toLowerCase() === 'npm-cli.js') results.push(resolved);
      const resolvedDir = dirname(resolved);
      if (resolvedDir !== dir) {
        results.push(...NPM_RELATIVE_PATHS.map((rel) => join(resolvedDir, rel)));
      }
    } catch {
      /* shim absent or unreadable */
    }
  }
  return results;
}

function collectManagerDirs(
  home: string | undefined,
  localAppData: string | undefined,
  appData: string | undefined,
  options: FindNpmOptions,
  includeDefaults: boolean,
): string[] {
  const dirs: string[] = [];
  const voltaRoots = new Set<string>();
  if (options.voltaHome) voltaRoots.add(options.voltaHome);
  else if (includeDefaults && process.env.VOLTA_HOME) voltaRoots.add(process.env.VOLTA_HOME);
  if (home) voltaRoots.add(join(home, '.volta'));
  if (localAppData && includeDefaults) voltaRoots.add(join(localAppData, 'Volta'));
  for (const volta of voltaRoots) {
    if (!isAbsolute(volta)) continue;
    dirs.push(join(volta, 'bin'));
    for (const sub of ['tools/image/npm', 'tools/image/node']) {
      const parent = join(volta, sub);
      for (const ver of listSubdirsDesc(parent)) {
        dirs.push(join(parent, ver), join(parent, ver, 'bin'));
      }
    }
  }

  const nvmRoots = new Set<string>();
  if (options.nvmDir) nvmRoots.add(options.nvmDir);
  else if (includeDefaults && process.env.NVM_DIR) nvmRoots.add(process.env.NVM_DIR);
  if (includeDefaults && process.env.NVM_HOME) nvmRoots.add(process.env.NVM_HOME);
  if (includeDefaults && process.env.NVM_SYMLINK) dirs.push(process.env.NVM_SYMLINK);
  if (home) nvmRoots.add(join(home, '.nvm'));
  for (const nvm of nvmRoots) {
    if (!isAbsolute(nvm)) continue;
    const versionsRoot = join(nvm, 'versions/node');
    const versions = listSubdirsDesc(versionsRoot);
    const currentIdx = versions.indexOf(process.version);
    if (currentIdx > 0) {
      const [current] = versions.splice(currentIdx, 1);
      versions.unshift(current);
    }
    for (const ver of versions) {
      dirs.push(join(versionsRoot, ver), join(versionsRoot, ver, 'bin'));
    }
    for (const ver of listSubdirsDesc(nvm)) {
      if (/^v?\d+\./.test(ver)) dirs.push(join(nvm, ver));
    }
  }

  const fnmRoots = new Set<string>();
  if (options.fnmDir) fnmRoots.add(options.fnmDir);
  else if (includeDefaults && process.env.FNM_DIR) fnmRoots.add(process.env.FNM_DIR);
  if (home) {
    fnmRoots.add(join(home, '.fnm'));
    fnmRoots.add(join(home, '.local/share/fnm'));
  }
  if (appData && includeDefaults) fnmRoots.add(join(appData, 'fnm'));
  if (localAppData && includeDefaults) fnmRoots.add(join(localAppData, 'fnm'));
  for (const fnm of fnmRoots) {
    if (!isAbsolute(fnm)) continue;
    const defaultAlias = join(fnm, 'aliases/default');
    dirs.push(defaultAlias, join(defaultAlias, 'bin'));
    const versionsRoot = join(fnm, 'node-versions');
    for (const ver of listSubdirsDesc(versionsRoot)) {
      const installDir = join(versionsRoot, ver, 'installation');
      dirs.push(installDir, join(installDir, 'bin'));
    }
  }
  return dirs;
}

/** npm_execpath is absent when an office is started with node or a desktop shortcut. */
export function findNpmCli(hint = process.env.npm_execpath, options: FindNpmOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const explicitEnv =
    options.path !== undefined ||
    options.home !== undefined ||
    options.systemDirs !== undefined ||
    options.voltaHome !== undefined ||
    options.nvmDir !== undefined ||
    options.fnmDir !== undefined;
  const node = options.node ?? process.execPath;
  const probeDirs: string[] = [dirname(node)];
  try { probeDirs.push(dirname(realpathSync(node))); } catch { /* probe the supplied installation path */ }

  const rawPath = options.path ?? process.env.PATH ?? '';
  probeDirs.push(
    ...rawPath
      .split(delimiter)
      .map((p) => p.replace(/^"|"$/g, '').trim())
      .filter((p) => isAbsolute(p)),
  );

  const appData = options.appData ?? process.env.APPDATA;
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  const home = options.home ?? (explicitEnv ? undefined : homedir());

  if (options.systemDirs !== undefined) {
    probeDirs.push(...options.systemDirs.filter((d) => isAbsolute(d)));
  } else if (!explicitEnv && platform !== 'win32') {
    probeDirs.push(...POSIX_SYSTEM_DIRS);
  }

  probeDirs.push(...collectManagerDirs(home, localAppData, appData, options, !explicitEnv));

  const candidates: (string | undefined)[] = [];
  if (hint && isAbsolute(hint)) {
    candidates.push(hint);
  }

  const seenDirs = new Set<string>();
  for (const dir of probeDirs) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    candidates.push(...candidatesFromDir(dir));
  }

  if (appData && isAbsolute(appData)) {
    candidates.push(join(appData, 'npm/node_modules/npm/bin/npm-cli.js'));
  }

  for (const candidate of candidates) {
    if (isNpmCliFile(candidate)) return candidate;
  }
  throw new Error('Не найден npm CLI рядом с Node.js или в PATH. Установите Node.js с npm и перезапустите офис');
}

function isStrictlyInside(childPath: string, parentPath: string): boolean {
  const rel = relative(parentPath, childPath);
  return Boolean(rel) && !isAbsolute(rel) && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function normalizeKey(targetPath: string): string {
  return process.platform === 'win32' ? resolve(targetPath).toLowerCase() : resolve(targetPath);
}

function readProtectedPaths(base: string, extraProtect: readonly string[]): Set<string> {
  const protectedSet = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string' || !value) return;
    try {
      protectedSet.add(normalizeKey(realpathSync(value)));
    } catch {
      protectedSet.add(normalizeKey(value));
    }
  };
  for (const item of extraProtect) add(item);
  const statePath = join(base, 'active.json');
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      add(parsed.active);
      add(parsed.previous);
    } catch {
      /* ignore unreadable active.json during cleanup */
    }
  }
  return protectedSet;
}

function pruneContainer(
  realBase: string,
  subdir: 'versions' | 'backups',
  keepCount: number,
  protectedSet: Set<string>,
): string[] {
  const container = join(realBase, subdir);
  if (!existsSync(container)) return [];
  let containerStat;
  try {
    containerStat = lstatSync(container);
  } catch {
    return [];
  }
  if (!containerStat.isDirectory() || containerStat.isSymbolicLink()) return [];
  let realContainer: string;
  try {
    realContainer = realpathSync(container);
  } catch {
    return [];
  }
  if (!isStrictlyInside(realContainer, realBase)) return [];

  const entries: { path: string; name: string; mtimeMs: number }[] = [];
  for (const dirent of readdirSync(realContainer, { withFileTypes: true })) {
    const fullPath = join(realContainer, dirent.name);
    let entryStat;
    try {
      entryStat = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) continue;
    let realEntry: string;
    try {
      realEntry = realpathSync(fullPath);
    } catch {
      continue;
    }
    if (!isStrictlyInside(realEntry, realContainer)) continue;
    entries.push({ path: realEntry, name: dirent.name, mtimeMs: entryStat.mtimeMs });
  }

  entries.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name, 'en'));
  const removed: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (i < keepCount || protectedSet.has(normalizeKey(entry.path))) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
      removed.push(entry.path);
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}

/** Remove stale update checkouts and backups strictly contained inside the update root. */
export function pruneUpdateDirs(
  base: string,
  options: { keepVersions?: number; keepBackups?: number; protect?: readonly string[] } = {},
): string[] {
  if (!base || !existsSync(base)) return [];
  let realBase: string;
  try {
    const baseStat = lstatSync(base);
    if (!baseStat.isDirectory()) return [];
    realBase = realpathSync(base);
  } catch {
    return [];
  }
  const keepVersions = Math.max(1, Math.floor(options.keepVersions ?? MAX_KEPT_VERSIONS));
  const keepBackups = Math.max(1, Math.floor(options.keepBackups ?? MAX_KEPT_BACKUPS));
  const protectedSet = readProtectedPaths(realBase, options.protect ?? []);
  return [
    ...pruneContainer(realBase, 'versions', keepVersions, protectedSet),
    ...pruneContainer(realBase, 'backups', keepBackups, protectedSet),
  ];
}

function safeRemoveFailedCheckout(base: string, target: string): void {
  try {
    if (!existsSync(target) || !existsSync(base)) return;
    const versionsDir = realpathSync(join(base, 'versions'));
    const stat = lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const realTarget = realpathSync(target);
    if (!isStrictlyInside(realTarget, versionsDir)) return;
    rmSync(realTarget, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup of failed checkout */
  }
}

/** Prepare a complete independent installation. The running checkout and node_modules are untouched. */
export async function prepareRelease(
  source: string,
  base: string,
  release: OfficeRelease,
  npm: string | undefined,
  report: (message: string) => void,
  runner = run,
): Promise<string> {
  if (!validVersion(release.version) || release.tag !== `v${release.version}` || !SHA_RE.test(release.sha)) {
    throw new Error('Некорректный релиз');
  }
  if (release.url) validateReleaseUrl(release.url);
  await clean(source, runner);
  const origin = await runner('git', ['remote', 'get-url', 'origin'], source);
  githubRepo(origin);
  const npmPath = findNpmCli(npm);
  const target = join(base, 'versions', `${release.version}-${randomUUID()}`);
  mkdirSync(dirname(target), { recursive: true });
  try {
    report('Получаем отдельную копию релиза…');
    await runner('git', ['clone', '--no-hardlinks', '--no-checkout', '--', source, target], base);
    await runner('git', ['remote', 'set-url', 'origin', origin], target);
    await runner('git', ['fetch', '--no-tags', 'origin', `refs/tags/${release.tag}`], target);
    const sha = await runner('git', ['rev-parse', 'FETCH_HEAD^{commit}'], target);
    if (sha !== release.sha) throw new Error('Тег релиза изменился после проверки. Проверьте обновления заново');
    await runner('git', ['checkout', '--detach', sha], target);
    if (version(target) !== release.version) throw new Error('VERSION не соответствует тегу релиза');
    report('Устанавливаем зависимости в новой папке…');
    await runner(process.execPath, [npmPath, 'ci', '--engine-strict', '--ignore-scripts'], target);
    report('Проверяем TypeScript и тесты…');
    await runner(process.execPath, [npmPath, 'run', 'typecheck'], target);
    await runner(process.execPath, [npmPath, 'test'], target);
    report('Собираем новую версию…');
    await runner(process.execPath, [npmPath, 'run', 'build'], target);
    await clean(source, runner);
    await clean(target, runner);
  } catch (error) {
    safeRemoveFailedCheckout(base, target);
    throw error;
  }
  pruneUpdateDirs(base, { protect: [source, target] });
  return target;
}

function nextSimulatedVersion(current: string): string {
  const parsed = parseVersion(current);
  if (!parsed) throw new Error('Текущая версия офиса имеет некорректный формат');
  if (parsed.hasPatch) {
    return parsed.patch < 9999
      ? `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
      : `${parsed.major}.${parsed.minor + 1}.0`;
  }
  return parsed.minor < 9999
    ? `${parsed.major}.${parsed.minor + 1}`
    : `${parsed.major + 1}.0`;
}

export class UpdatesService {
  state: UpdateState;
  private root: string;
  private notify: (state: UpdateState) => void;
  private idle: () => boolean;
  private runner: Runner;
  private checking?: Promise<void>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private watchdogPhase?: UpdateState['phase'];
  private watchdogMs: number;

  constructor(notify: (state: UpdateState) => void, idle: () => boolean, options: UpdatesServiceOptions = {}) {
    this.root = options.root ?? APP_ROOT;
    this.notify = notify;
    this.idle = idle;
    this.runner = options.runner ?? run;
    this.watchdogMs = options.watchdogMs ?? UPDATE_IPC_WATCHDOG_MS;
    this.state = {
      current: version(this.root),
      phase: process.env.LAND_UPDATE_BOOTING ? 'switching' : 'idle',
      managed: options.managed ?? Boolean(process.send),
      simulated: Boolean(options.fake),
      message: 'Проверить, не приехала ли новая версия офиса',
    };
  }

  get busy(): boolean {
    return this.state.phase === 'preparing' || this.state.phase === 'switching';
  }

  dispose(): void {
    this.clearWatchdog();
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
    this.watchdogPhase = undefined;
  }

  private syncWatchdog(): void {
    if (!this.busy || this.state.simulated) {
      this.clearWatchdog();
      return;
    }
    if (this.watchdog && this.watchdogPhase === this.state.phase) return;
    this.clearWatchdog();
    this.watchdogPhase = this.state.phase;
    this.watchdog = setTimeout(() => {
      this.clearWatchdog();
      this.set({
        phase: 'failed',
        message: 'Обновление не ответило за 5 минут и было отменено. Прежняя версия сохранена.',
      });
    }, this.watchdogMs);
    this.watchdog.unref?.();
  }

  set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.syncWatchdog();
    this.notify(this.state);
  }

  async check(): Promise<void> {
    if (this.busy) return;
    if (this.checking) return this.checking;
    this.checking = this.checkNow().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async checkNow(): Promise<void> {
    this.set({ phase: 'checking', message: 'Проверяем GitHub Releases…' });
    try {
      let release: OfficeRelease;
      if (this.state.simulated) {
        const next = nextSimulatedVersion(this.state.current);
        release = {
          version: next,
          tag: `v${next}`,
          sha: 'a'.repeat(40),
          url: validateReleaseUrl(RELEASES_URL),
          notes: 'Демонстрация доставки обновления. Код и зависимости не меняются.',
        };
      } else {
        const repo = githubRepo(await this.runner('git', ['remote', 'get-url', 'origin'], this.root));
        const apiUrl = validateReleaseUrl(`https://api.github.com/repos/${repo}/releases/latest`);
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(await this.runner('gh', ['api', `repos/${repo}/releases/latest`], this.root));
        } catch {
          const response = await fetch(apiUrl, {
            redirect: 'error',
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': `land.inc/${this.state.current} (+${REPO_URL})`,
              'X-GitHub-Api-Version': '2022-11-28',
            },
            signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
          });
          if (response.status === 404) {
            throw new Error('Опубликованных релизов нет или репозиторий закрыт. Для закрытого репозитория выполните gh auth login');
          }
          if (!response.ok) throw new Error(`GitHub недоступен (${response.status}). Повторите позже`);
          const payload: unknown = await response.json();
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('Некорректный ответ GitHub');
          }
          data = payload as Record<string, unknown>;
        }
        const next = typeof data.tag_name === 'string' ? data.tag_name.replace(/^v/, '') : '';
        if (!validVersion(next) || data.draft || data.prerelease) {
          throw new Error('Последний релиз не соответствует формату версии (например, 1.5 или 2.0.0)');
        }
        const refs = await this.runner('git', ['ls-remote', 'origin', `refs/tags/v${next}`, `refs/tags/v${next}^{}`], this.root);
        const lines = refs.split('\n').map((s) => s.trim().split(/\s+/));
        const sha = (lines.find(([, ref]) => ref?.endsWith('^{}')) ?? lines.find(([, ref]) => ref === `refs/tags/v${next}`))?.[0];
        if (!sha || !SHA_RE.test(sha)) throw new Error('Не удалось проверить тег релиза через Git');
        release = {
          version: next,
          tag: `v${next}`,
          sha,
          url: validateReleaseUrl(`https://github.com/${repo}/releases/tag/v${next}`),
          notes: String(data.body ?? '').slice(0, MAX_RELEASE_NOTES_LENGTH),
        };
      }
      const available = newer(release.version, this.state.current) ? release : undefined;
      this.set({
        phase: available ? 'available' : 'idle',
        available,
        checkedAt: Date.now(),
        message: available ? `В офис приехала версия ${release.version}` : 'У вас свежая версия офиса',
      });
    } catch (error) {
      this.set({ phase: 'failed', available: undefined, message: maskSecrets((error as Error).message), checkedAt: Date.now() });
    }
  }

  async install(wantedVersion: string, sha: string): Promise<void> {
    if (this.busy || this.checking) throw new Error('Другая операция обновления ещё выполняется');
    const release = this.state.available;
    if (!release || release.version !== wantedVersion || release.sha !== sha) {
      throw new Error('Список релизов изменился. Проверьте обновления заново');
    }
    if (!validVersion(release.version) || !SHA_RE.test(release.sha)) {
      throw new Error('Некорректные данные релиза');
    }
    if (release.url) validateReleaseUrl(release.url);
    if (!this.idle()) throw new Error('Дождитесь завершения задач, совместной работы и изменения DNS');
    if (!this.state.simulated) {
      if (!this.state.managed) throw new Error('Для обновления запустите офис через npm run dev, затем повторите');
      await clean(this.root, this.runner);
      // Recheck after the async Git operation: no task may slip into the preparation window.
      if (!this.idle() || this.busy) throw new Error('Появилась активная операция. Дождитесь её завершения');
      if (!process.send) {
        throw new Error('Канал связи с запускающим процессом недоступен. Перезапустите офис через npm run dev');
      }
    }
    this.set({
      phase: 'preparing',
      message: this.state.simulated
        ? 'Демонстрация: посылка распакована, файлы не менялись.'
        : 'Подготавливаем отдельную копию новой версии…',
    });
    if (this.state.simulated) {
      this.set({
        phase: 'done',
        available: undefined,
        message: 'Демонстрация обновления завершена. Установленная версия не менялась.',
      });
      return;
    }
    try {
      process.send?.({ type: 'office.update', release });
    } catch (error) {
      this.set({
        phase: 'failed',
        message: `Не удалось передать задачу обновления: ${maskSecrets((error as Error).message)}`,
      });
    }
  }
}
