import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripAnsi } from '../ansi.ts';
import { killTree } from '../process-supervisor.ts';
import type { Command } from './types.ts';

/** Small file and CLI-discovery helpers shared across executors. */

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BUFFER = 128 * 1024;
const LOGIN_SHELL_TIMEOUT_MS = 2_000;
const LOGIN_SHELL_MAX_BUFFER = 64 * 1024;
const SHIM_MAX_BYTES = 16 * 1024;
const SHEBANG_MAX_BYTES = 128;

const HEAD_CWD_PATTERN = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/;
const VERSION_PATTERN = /(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/i;
const JS_EXT_PATTERN = /\.(?:[cm]?js)$/i;
const WIN_EXE_PATTERN = /\.(?:exe|com)$/i;
const SHIM_EXT_PATTERN = /\.(?:cmd|bat|ps1)$/i;
const NODE_SHEBANG_PATTERN = /^#![ \t]*(?:\/usr\/bin\/env[ \t]+node|\/usr\/bin\/node)(?:[ \t]|$)/;
const WINDOWS_APPS_PATTERN = /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i;
const NUMERIC_PATTERN = /^\d+$/;

const SHIM_SCRIPT_PATTERNS = [
  /"%(?:~dp0|dp0%)[\\/]?([^"%!$`<>|?*;&\r\n\0]+?\.(?:[cm]?js))"/gi,
  /"\$basedir[\\/]?([^"%!$`<>|?*;&\r\n\0]+?\.(?:[cm]?js))"/gi,
] as const;

const STRIPPED_ENV_KEYS = new Set(['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']);
const AGY_PACKAGES = ['agy', '@google/agy', '@google/antigravity'] as const;
const GEMINI_PACKAGES = ['@google/gemini-cli', 'gemini-cli', 'gemini'] as const;
const OLLAMA_PACKAGES = ['ollama'] as const;
const DEVIN_PACKAGES = ['devin'] as const;

type VersionProbe = (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;
type CommandProbe = (cmd: Command) => { ok: boolean; version?: string };

export interface FindCliOptions {
  /** When true and `pathOverride` is non-empty, fail instead of falling back to PATH or standard folders. */
  strictOverride?: boolean;
  /** Explicit executable override provided by configuration. */
  pathOverride?: string;
}

let cachedLoginShellDirs: string[] = [];
let loginShellPromise: Promise<string[]> | undefined;

export function safeDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function mtime(p: string): number {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** The first bytes of a file, enough for the metadata line of a transcript. */
export function head(path: string, bytes = 64 * 1024): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** The `"cwd":"…"` value in a transcript's first lines. */
export function headCwd(path: string): string | undefined {
  const match = head(path).match(HEAD_CWD_PATTERN);
  if (!match) return undefined;
  try {
    const parsed: unknown = JSON.parse(`"${match[1]}"`);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function blockedWindowsApps(path: string): boolean {
  return WINDOWS_APPS_PATTERN.test(path);
}

function realFile(path: string): string | undefined {
  try {
    if (blockedWindowsApps(path) || !statSync(path).isFile()) return undefined;
    const real = realpathSync.native(path);
    return blockedWindowsApps(real) ? undefined : real;
  } catch {
    return undefined;
  }
}

function isRealDir(dir: string): boolean {
  try {
    if (blockedWindowsApps(dir) || !statSync(dir).isDirectory()) return false;
    return !blockedWindowsApps(realpathSync.native(dir));
  } catch {
    return false;
  }
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
}

function hasNodeShebang(filePath: string): boolean {
  const firstLine = head(filePath, SHEBANG_MAX_BYTES).split(/\r?\n/, 1)[0] ?? '';
  return NODE_SHEBANG_PATTERN.test(firstLine);
}

function stripQuotes(value: string): string {
  return value.replace(/^"|"$/g, '').trim();
}

function dedupePaths(dirs: readonly (string | undefined)[], requireAbsolute: boolean): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const win = process.platform === 'win32';
  for (const raw of dirs) {
    if (!raw) continue;
    const clean = stripQuotes(raw);
    if (!clean || (requireAbsolute && !isAbsolute(clean))) continue;
    const key = win ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }
  return result;
}

function parsePathDirs(raw: string): string[] {
  const lastLine = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() ?? '';
  return dedupePaths(lastLine.split(delimiter), true);
}

function probeShellPath(shell: string): Promise<string[] | undefined> {
  return new Promise((done) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let child: ChildProcess;
    const finish = (dirs?: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(dirs);
    };
    try {
      child = spawn(shell, ['-lc', 'printf "%s" "$PATH"'], {
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      done(undefined);
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.stdout?.destroy();
      killTree(child, false, () => finish(undefined));
    }, LOGIN_SHELL_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < LOGIN_SHELL_MAX_BUFFER) {
        stdout += chunk.slice(0, LOGIN_SHELL_MAX_BUFFER - stdout.length);
      }
    });
    child.once('error', () => {
      if (timedOut) return;
      finish(undefined);
    });
    child.once('close', (code) => {
      if (timedOut) return;
      if (code !== 0) return finish(undefined);
      const dirs = parsePathDirs(stdout);
      finish(dirs.length > 0 ? dirs : undefined);
    });
  });
}

/** Returns cached absolute directories discovered from the user's POSIX login shell PATH. */
export function extraSearchDirs(): string[] {
  return [...cachedLoginShellDirs];
}

/** Reads the user's login-shell PATH once on macOS/Linux without mutating `process.env.PATH`. */
export async function ensureLoginShellPath(): Promise<string[]> {
  if (process.platform === 'win32') return [];
  if (loginShellPromise) return [...(await loginShellPromise)];
  loginShellPromise = (async () => {
    const candidates = [process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'];
    const seen = new Set<string>();
    for (const shell of candidates) {
      if (!shell || !isAbsolute(shell) || seen.has(shell) || !realFile(shell)) continue;
      seen.add(shell);
      const dirs = await probeShellPath(shell);
      if (dirs && dirs.length > 0) {
        cachedLoginShellDirs = dirs;
        return dirs;
      }
    }
    cachedLoginShellDirs = [];
    return [];
  })();
  return [...(await loginShellPromise)];
}

/** Returns a cloned child environment with nested-session markers stripped and PATH normalized. */
export function sanitizedChildEnv(extraDirs?: string[]): NodeJS.ProcessEnv {
  const win = process.platform === 'win32';
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_ENV_KEYS.has(upper)) continue;
    if (win && upper === 'PATH') continue;
    env[key] = value;
  }
  const currentPath = (process.env.PATH ?? process.env.Path ?? '').split(delimiter);
  const pathEntries = dedupePaths([
    dirname(process.execPath),
    ...dedupePaths(extraDirs ?? [], true),
    ...cachedLoginShellDirs,
    ...currentPath,
  ], false);
  env.PATH = pathEntries.join(delimiter);
  env.NO_COLOR = '1';
  env.PYTHONUTF8 = '1';
  env.TERM = 'dumb';
  return env;
}

function searchExtensions(): string[] {
  return process.platform === 'win32' ? ['.exe', '.com', '.cmd', '.bat', '.ps1', ''] : [''];
}

function paths(name: string): string[] {
  const extensions = searchExtensions();
  const dirs = dedupePaths((process.env.PATH ?? process.env.Path ?? '').split(delimiter), true);
  return dirs.flatMap((dir) => extensions.map((ext) => join(dir, name + ext)).filter(existsSync));
}

export function onPath(name: string): string | undefined {
  return paths(name).find((path) => !blockedWindowsApps(path));
}

function extractVersion(stdout?: string | null, stderr?: string | null): string | undefined {
  const combined = stripAnsi([stdout ?? '', stderr ?? ''].filter(Boolean).join('\n'));
  return combined.match(VERSION_PATTERN)?.[1];
}

export function verifyExecutableRunnable(cmd: Command, probe: VersionProbe = spawnSync): { ok: boolean; version?: string } {
  if (blockedWindowsApps(cmd.command) || cmd.args.some(blockedWindowsApps)) return { ok: false };
  const result = probe(cmd.command, [...cmd.args, '--version'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    env: sanitizedChildEnv(),
  });
  if (result.error || result.status !== 0) return { ok: false };
  return { ok: true, version: extractVersion(result.stdout, result.stderr) };
}

export function verifyExecutableRunnableAsync(
  cmd: Command,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  if (blockedWindowsApps(cmd.command) || cmd.args.some(blockedWindowsApps)) {
    return Promise.resolve({ ok: false, error: 'Заблокированный путь WindowsApps' });
  }
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : PROBE_TIMEOUT_MS;
  return new Promise((done) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child: ChildProcess;
    const finish = (result: { ok: boolean; version?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    try {
      child = spawn(cmd.command, [...cmd.args, '--version'], {
        detached: process.platform !== 'win32',
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizedChildEnv(),
      });
    } catch (error) {
      done({ ok: false, error: error instanceof Error ? error.message : 'Не удалось запустить процесс' });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      killTree(child, false, () => finish({ ok: false, error: `Превышено время ожидания (${limitMs} мс)` }));
    }, limitMs);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < PROBE_MAX_BUFFER) stdout += chunk.slice(0, PROBE_MAX_BUFFER - stdout.length);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < PROBE_MAX_BUFFER) stderr += chunk.slice(0, PROBE_MAX_BUFFER - stderr.length);
    });
    child.once('error', (error) => {
      if (timedOut) return;
      finish({ ok: false, error: error.message });
    });
    child.once('close', (code, signal) => {
      if (timedOut) return;
      if (code === 0) {
        finish({ ok: true, version: extractVersion(stdout, stderr) });
        return;
      }
      const detail = stripAnsi(stderr || stdout).trim().slice(0, 200);
      const fallback = signal ? `Процесс завершён по сигналу ${signal}` : `Код выхода ${code ?? 'неизвестен'}`;
      finish({ ok: false, error: detail || fallback });
    });
  });
}

function packageRoots(bin: string, pkgName: string, isShim: boolean): string[] {
  const binDir = dirname(bin);
  const roots = [join(binDir, 'node_modules', pkgName)];
  if (process.platform === 'win32') {
    if (isShim) {
      roots.push(
        join(binDir, 'global', '5', 'node_modules', pkgName),
        join(binDir, '..', 'Data', 'global', 'node_modules', pkgName),
        join(homedir(), '.bun', 'install', 'global', 'node_modules', pkgName),
      );
    }
  } else {
    roots.push(join(binDir, '..', 'lib', 'node_modules', pkgName));
  }
  return [...new Set(roots)];
}

function resolvePackageBin(bin: string, name: string, pkgName: string, isShim: boolean): Command | undefined {
  for (const root of packageRoots(bin, pkgName, isShim)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      const pkg = parsed as { bin?: string | Record<string, unknown> };
      const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[name];
      if (typeof entry !== 'string' || !entry.trim()) continue;
      const script = resolve(root, entry);
      if (!isInsideDir(root, script) || !realFile(script)) continue;
      if (!JS_EXT_PATTERN.test(script) && !hasNodeShebang(script)) continue;
      return { command: process.execPath, args: [script] };
    } catch {
      /* Try the next package root. */
    }
  }
  return undefined;
}

function parseShimJsTarget(bin: string): Command | undefined {
  const content = head(bin, SHIM_MAX_BYTES);
  if (!content) return undefined;
  const baseDir = dirname(bin);
  for (const pattern of SHIM_SCRIPT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of content.matchAll(pattern)) {
      const relPath = match[1]?.trim();
      if (!relPath) continue;
      const candidate = resolve(baseDir, relPath.replace(/[\\/]+/g, sep));
      const real = realFile(candidate);
      if (real && isRealDir(dirname(real))) {
        return { command: process.execPath, args: [real] };
      }
    }
  }
  return undefined;
}

/** Package shims are never interpreted by a shell; only verified JS targets or native binaries run. */
export function cliCommand(bin: string, name: string, packageName: string | readonly string[]): Command | undefined {
  const real = isAbsolute(bin) ? realFile(bin) : undefined;
  if (!real) return undefined;
  if (JS_EXT_PATTERN.test(bin)) return { command: process.execPath, args: [bin] };
  if (process.platform === 'win32' && WIN_EXE_PATTERN.test(bin)) return { command: bin, args: [] };

  const isShim = SHIM_EXT_PATTERN.test(bin);
  const candidates = typeof packageName === 'string' ? [packageName] : packageName;
  for (const pkgName of candidates) {
    const resolved = resolvePackageBin(bin, name, pkgName, isShim);
    if (resolved) return resolved;
  }

  if (isShim) return parseShimJsTarget(bin);
  if (process.platform !== 'win32' || !WIN_EXE_PATTERN.test(bin)) {
    if (JS_EXT_PATTERN.test(real)) return { command: process.execPath, args: [real] };
    if (hasNodeShebang(real)) return { command: process.execPath, args: [bin] };
  }
  return process.platform === 'win32' ? undefined : { command: bin, args: [] };
}

function localAppDataDir(): string {
  return envAbsoluteDir(process.env.LOCALAPPDATA) ?? join(homedir(), 'AppData', 'Local');
}

function versionedBins(root: string, suffix: readonly string[]): string[] {
  if (!isAbsolute(root)) return [];
  return safeDir(root)
    .sort((a, b) => compareVersions(b.replace(/^v/i, ''), a.replace(/^v/i, '')))
    .map((version) => join(root, version, ...suffix));
}

function envAbsoluteDir(value?: string): string | undefined {
  if (!value) return undefined;
  const clean = stripQuotes(value);
  return clean && isAbsolute(clean) ? clean : undefined;
}

/** Global package-manager and toolchain bin folders across Windows, macOS, and Linux. */
export function npmGlobalBins(name: string): string[] {
  const home = homedir();
  let dirs: (string | undefined)[];
  if (process.platform === 'win32') {
    const local = localAppDataDir();
    const userProfile = process.env.USERPROFILE || home;
    dirs = [
      process.env.APPDATA && join(process.env.APPDATA, 'npm'),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'npm'),
      join(home, 'AppData', 'Roaming', 'npm'),
      envAbsoluteDir(process.env.NVM_SYMLINK),
      envAbsoluteDir(process.env.PNPM_HOME),
      join(local, 'pnpm'),
      envAbsoluteDir(process.env.VOLTA_HOME) && join(envAbsoluteDir(process.env.VOLTA_HOME)!, 'bin'),
      join(local, 'Volta', 'bin'),
      join(userProfile, '.volta', 'bin'),
      join(userProfile, '.bun', 'bin'),
      join(userProfile, 'scoop', 'shims'),
      join(userProfile, '.local', 'bin'),
      join(userProfile, '.cargo', 'bin'),
      join(local, 'Microsoft', 'WinGet', 'Links'),
      ...cachedLoginShellDirs,
    ];
  } else {
    const xdgData = envAbsoluteDir(process.env.XDG_DATA_HOME);
    const voltaHome = envAbsoluteDir(process.env.VOLTA_HOME);
    const nvmRoots = dedupePaths([envAbsoluteDir(process.env.NVM_DIR), join(home, '.nvm')], true);
    const fnmRoots = dedupePaths([
      envAbsoluteDir(process.env.FNM_DIR),
      join(home, '.fnm'),
      join(home, '.local', 'share', 'fnm'),
      xdgData && join(xdgData, 'fnm'),
      process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'fnm') : undefined,
    ], true);
    dirs = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/snap/bin',
      '/var/lib/flatpak/exports/bin',
      join(home, '.local', 'share', 'flatpak', 'exports', 'bin'),
      xdgData && join(xdgData, 'flatpak', 'exports', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.local', 'bin'),
      voltaHome && join(voltaHome, 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      envAbsoluteDir(process.env.PNPM_HOME),
      join(home, 'Library', 'pnpm'),
      join(home, '.local', 'share', 'pnpm'),
      xdgData && join(xdgData, 'pnpm'),
      ...nvmRoots.flatMap((root) => [
        join(root, 'current', 'bin'),
        ...versionedBins(join(root, 'versions', 'node'), ['bin']),
      ]),
      ...fnmRoots.flatMap((root) => versionedBins(join(root, 'node-versions'), ['installation', 'bin'])),
      join(home, '.local', 'share', 'mise', 'shims'),
      xdgData && join(xdgData, 'mise', 'shims'),
      join(home, '.asdf', 'shims'),
      ...cachedLoginShellDirs,
    ];
  }
  const extensions = searchExtensions();
  return dedupePaths(dirs, true).flatMap((dir) => extensions.map((ext) => join(dir, name + ext)).filter(existsSync));
}

export function resolveOverride(
  pathOverride: string | undefined,
  name: string,
  packageName: string | readonly string[],
  probe: CommandProbe = verifyExecutableRunnable,
): Command | undefined {
  const trimmed = pathOverride?.trim();
  if (!trimmed) return undefined;
  const cmd = cliCommand(trimmed, name, packageName);
  return cmd && probe(cmd).ok ? cmd : undefined;
}

export function findCli(
  name: string,
  packageName: string | readonly string[],
  candidates: string[] = [],
  probe: CommandProbe = verifyExecutableRunnable,
  options: FindCliOptions = {},
): Command | undefined {
  const override = options.pathOverride?.trim();
  if (override) {
    const resolved = resolveOverride(override, name, packageName, probe);
    if (resolved || options.strictOverride) return resolved;
  }
  for (const bin of new Set([...candidates, ...paths(name), ...npmGlobalBins(name)])) {
    if (!bin) continue;
    const cmd = cliCommand(bin, name, packageName);
    if (cmd && probe(cmd).ok) return cmd;
  }
  return undefined;
}

export function cliOnPath(name: string, packageName: string): Command | undefined {
  return findCli(name, packageName);
}

export function findAgy(pathOverride?: string, options: Omit<FindCliOptions, 'pathOverride'> = {}): Command | undefined {
  const localAgyBin = join(localAppDataDir(), 'agy', 'bin');
  const installed = process.platform === 'win32'
    ? [
        join(localAgyBin, 'agy.exe'),
        join(localAgyBin, 'agy.cmd'),
        join(localAgyBin, 'agy'),
      ]
    : [join(homedir(), '.local', 'bin', 'agy')];
  const candidates = [process.env.LAND_AGY_BIN, ...installed].filter((value): value is string => !!value);
  return findCli('agy', AGY_PACKAGES, candidates, verifyExecutableRunnable, {
    strictOverride: options.strictOverride ?? true,
    pathOverride,
  });
}

export function findGemini(pathOverride?: string, options: Omit<FindCliOptions, 'pathOverride'> = {}): Command | undefined {
  const candidates = [process.env.LAND_GEMINI_BIN].filter((value): value is string => !!value);
  return findCli('gemini', GEMINI_PACKAGES, candidates, verifyExecutableRunnable, {
    strictOverride: options.strictOverride ?? true,
    pathOverride,
  });
}

export function findOllama(pathOverride?: string, options: Omit<FindCliOptions, 'pathOverride'> = {}): Command | undefined {
  const installed = process.platform === 'win32'
    ? [
        join(localAppDataDir(), 'Programs', 'Ollama', 'ollama.exe'),
        join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Ollama', 'ollama.exe'),
      ]
    : [
        '/Applications/Ollama.app/Contents/Resources/ollama',
        '/opt/homebrew/bin/ollama',
        '/usr/local/bin/ollama',
        '/usr/bin/ollama',
      ];
  const candidates = [process.env.LAND_OLLAMA_BIN, ...installed].filter((value): value is string => !!value);
  return findCli('ollama', OLLAMA_PACKAGES, candidates, verifyExecutableRunnable, {
    strictOverride: options.strictOverride ?? true,
    pathOverride,
  });
}

export function findDevin(pathOverride?: string, options: Omit<FindCliOptions, 'pathOverride'> = {}): Command | undefined {
  const home = homedir();
  const installed = process.platform === 'win32'
    ? [
        join(localAppDataDir(), 'Programs', 'Devin', 'devin.exe'),
        join(localAppDataDir(), 'devin', 'devin.exe'),
        join(localAppDataDir(), 'devin', 'bin', 'devin.exe'),
        join(home, '.local', 'bin', 'devin.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/opt/homebrew/bin/devin',
          '/usr/local/bin/devin',
          '/Applications/Devin.app/Contents/Resources/bin/devin',
          join(home, '.local', 'bin', 'devin'),
        ]
      : [
          join(home, '.local', 'bin', 'devin'),
          '/usr/local/bin/devin',
          '/usr/bin/devin',
        ];
  const candidates = [process.env.LAND_DEVIN_BIN, ...installed].filter((value): value is string => !!value);
  return findCli('devin', DEVIN_PACKAGES, candidates, verifyExecutableRunnable, {
    strictOverride: options.strictOverride ?? true,
    pathOverride,
  });
}

interface ParsedSemver {
  core: (number | string)[];
  pre: string[];
}

function parseSemver(raw: string): ParsedSemver {
  const withoutMeta = raw.trim().replace(/^v/i, '').split('+', 1)[0] ?? '';
  const dash = withoutMeta.indexOf('-');
  const corePart = dash === -1 ? withoutMeta : withoutMeta.slice(0, dash);
  const prePart = dash === -1 ? '' : withoutMeta.slice(dash + 1);
  const core = corePart
    .split('.')
    .filter((segment) => segment.length > 0)
    .map((segment) => (NUMERIC_PATTERN.test(segment) ? Number(segment) : segment));
  const pre = prePart ? prePart.split('.').filter((segment) => segment.length > 0) : [];
  return { core, pre };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = NUMERIC_PATTERN.test(a);
  const bNum = NUMERIC_PATTERN.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.core.length === 0 && pb.core.length === 0) return 0;
  if (pa.core.length === 0) return -1;
  if (pb.core.length === 0) return 1;

  const maxCore = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < maxCore; i++) {
    const av = pa.core[i] ?? 0;
    const bv = pb.core[i] ?? 0;
    if (typeof av === 'number' && typeof bv === 'number') {
      if (av !== bv) return av - bv;
    } else if (typeof av === 'number') {
      return 1;
    } else if (typeof bv === 'number') {
      return -1;
    } else if (av !== bv) {
      return av < bv ? -1 : 1;
    }
  }

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const minPre = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < minPre; i++) {
    const diff = compareIdentifiers(pa.pre[i], pb.pre[i]);
    if (diff !== 0) return diff;
  }
  return pa.pre.length - pb.pre.length;
}
