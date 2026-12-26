import { spawn } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import type { Executor, ScanCandidate } from '@land/protocol';
import { stripAnsi } from './ansi.ts';
import { blockedWindowsApps, cliCommand, compareVersions, sanitizedChildEnv } from './executors/files.ts';
import { readBoundedText, validateOllamaBaseUrl } from './model-catalog.ts';
import { killTree } from './process-supervisor.ts';

/**
 * «Сканер»: finds agent CLIs and local model endpoints across common OS install locations.
 * Static paths break when desktop bundles, nvm, fnm, scoop, or custom folders move binaries.
 */

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const CASE_INSENSITIVE_FS = win || mac;
const PROBE_TIMEOUT_MS = 5_000;
const OLLAMA_HTTP_TIMEOUT_MS = 1_500;
const OLLAMA_HTTP_ORIGIN = 'http://127.0.0.1:11434';
const OLLAMA_HTTP_MAX_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_OUTPUT_CHARS = 128 * 1024;
const MAX_CANDIDATES = 20;
const SKIP = new Set(['node_modules', '.git', '$recycle.bin', 'windowsapps', 'cache', 'code cache', 'gpucache']);
const VERSION_RE = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?/;
const SEMVER_DIR_RE = /^v?(\d+\.\d+(?:\.\d+)?)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/i;
const DESKTOP_AGY_DIR_RE = /[\\/](?:Programs[\\/]Antigravity(?: IDE)?|Antigravity(?: IDE)?\.app)(?:[\\/]|$)/i;
const AGY_BIN_RE = /^agy(?:\.(?:exe|com|cmd|bat|ps1))?$/i;
const DESKTOP_IDE_HELP_RE = /--new-window\b|--reuse-window\b|--install-extension\b|--disable-extensions\b|--user-data-dir\b/i;
const AGY_HELP_RE = /--input-format\b|^\s*models(?:\s|$)|\bagy\s+models\b/im;
const AGY_MODELS_HELP_RE = /--input-format\b|^\s*models(?:\s|$)|\bagy\s+models\b|\bavailable models\b|\blist(?:s|ing)?\s+(?:available\s+)?models\b/im;

function safeRealpath(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

function normalizeFsKey(path: string): string {
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

function parseSemver(raw: string): { core: string; prerelease: string } | undefined {
  const match = raw.match(SEMVER_DIR_RE);
  return match ? { core: match[1], prerelease: match[2] ?? '' } : undefined;
}

/** Descending semver comparison: newer versions first, stable ahead of prerelease. */
function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  return compareVersions(b, a);
}

function extractPathVersion(path: string): string | undefined {
  const segments = path.split(/[\\/]+/);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (parseSemver(segments[i])) return segments[i];
  }
  return undefined;
}

function sortDirEntries<T extends { name: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    const aCurrent = a.name.toLowerCase() === 'current';
    const bCurrent = b.name.toLowerCase() === 'current';
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
    const pa = parseSemver(a.name);
    const pb = parseSemver(b.name);
    if (!!pa !== !!pb) return pa ? -1 : 1;
    if (pa && pb) return compareSemverDesc(a.name, b.name);
    return 0;
  });
}

function canEnterDir(name: string, fullPath: string, visitedDirs: Set<string>): boolean {
  if (SKIP.has(name.toLowerCase())) return false;
  const real = safeRealpath(fullPath);
  if (!real || blockedWindowsApps(real)) return false;
  const key = normalizeFsKey(real);
  if (visitedDirs.has(key)) return false;
  visitedDirs.add(key);
  return true;
}

/** Breadth-first search for files named `names`, following symlinked folders safely within a budget. */
export async function findFiles(root: string, names: readonly string[], maxDepth: number, limit = 50, maxDirs = 20_000): Promise<string[]> {
  const rootReal = safeRealpath(root);
  if (!rootReal || blockedWindowsApps(rootReal)) return [];
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const visitedDirs = new Set<string>([normalizeFsKey(rootReal)]);
  const results: string[] = [];
  const queue: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
  let visited = 0;
  while (queue.length && results.length < limit && visited < maxDirs) {
    const { path, depth } = queue.shift()!;
    visited++;
    let rawEntries;
    try { rawEntries = await readdir(path, { withFileTypes: true }); } catch { continue; }
    for (const entry of sortDirEntries(rawEntries)) {
      const full = join(path, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try { target = await stat(full); } catch { continue; }
        if (target.isFile()) {
          if (wanted.has(entry.name.toLowerCase())) results.push(full);
          if (results.length >= limit) break;
        } else if (target.isDirectory() && depth < maxDepth && canEnterDir(entry.name, full, visitedDirs)) {
          queue.push({ path: full, depth: depth + 1 });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (depth < maxDepth && canEnterDir(entry.name, full, visitedDirs)) queue.push({ path: full, depth: depth + 1 });
      } else if (entry.isFile() && wanted.has(entry.name.toLowerCase())) {
        results.push(full);
        if (results.length >= limit) break;
      }
    }
  }
  return results;
}

interface ProbeOutput { ok: boolean; output: string; timedOut: boolean }

function runProbe(command: string, args: readonly string[], extraArgs: readonly string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeOutput> {
  if (blockedWindowsApps(command) || args.some(blockedWindowsApps)) {
    return Promise.resolve({ ok: false, output: '', timedOut: false });
  }
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let done = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const finish = (result: ProbeOutput) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args, ...extraArgs], {
        shell: false,
        windowsHide: true,
        detached: !win,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizedChildEnv(),
      });
    } catch {
      resolve({ ok: false, output: '', timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      killTree(child, false, () => finish({ ok: false, output: '', timedOut: true }));
    }, limitMs);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_PROBE_OUTPUT_CHARS) stdout += chunk.slice(0, MAX_PROBE_OUTPUT_CHARS - stdout.length);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_PROBE_OUTPUT_CHARS) stderr += chunk.slice(0, MAX_PROBE_OUTPUT_CHARS - stderr.length);
    });
    child.once('error', () => {
      if (timedOut) return;
      finish({ ok: false, output: '', timedOut: false });
    });
    child.once('close', (code) => {
      if (timedOut) return;
      const output = stripAnsi([stdout, stderr].filter(Boolean).join('\n'));
      finish({ ok: code === 0, output, timedOut: false });
    });
  });
}

/** `<cmd> --version` without blocking the daemon. */
export async function probeVersion(command: string, args: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<{ ok: boolean; version?: string }> {
  const result = await runProbe(command, args, ['--version'], timeoutMs);
  if (!result.ok) return { ok: false };
  const version = result.output.match(VERSION_RE)?.[0];
  return version ? { ok: true, version } : { ok: true };
}

function isDesktopAntigravityPath(path: string): boolean {
  return DESKTOP_AGY_DIR_RE.test(path);
}

/** Confirms an Antigravity binary is the `agy` CLI rather than the desktop IDE launcher. */
async function probeAntigravityCapability(command: string, args: readonly string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const help = await runProbe(command, args, ['--help'], timeoutMs);
  if (help.timedOut || DESKTOP_IDE_HELP_RE.test(help.output)) return false;
  if (help.ok && AGY_HELP_RE.test(help.output)) return true;
  const modelsHelp = await runProbe(command, args, ['models', '--help'], timeoutMs);
  return modelsHelp.ok && AGY_MODELS_HELP_RE.test(modelsHelp.output);
}

/** `run` over `items`, at most `width` at a time. */
async function pool<T, R>(items: T[], width: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await run(items[i], i); }
  }));
  return out;
}

interface Spec { name: string; names: readonly string[]; packages: readonly string[] }
export const SPECS: Record<Executor, Spec> = {
  claude: { name: 'claude', names: ['claude', 'claude.exe', 'claude.cmd', 'claude.bat', 'claude.com', 'claude.ps1'], packages: ['@anthropic-ai/claude-code'] },
  codex: { name: 'codex', names: ['codex', 'codex.exe', 'codex.cmd', 'codex.bat', 'codex.com', 'codex.ps1'], packages: ['@openai/codex'] },
  antigravity: { name: 'agy', names: ['agy', 'agy.exe', 'agy.cmd', 'agy.bat', 'agy.com', 'agy.ps1'], packages: ['agy', '@google/agy', '@google/antigravity'] },
  gemini: { name: 'gemini', names: ['gemini', 'gemini.exe', 'gemini.cmd', 'gemini.bat', 'gemini.com', 'gemini.ps1'], packages: ['@google/gemini-cli'] },
  ollama: { name: 'ollama', names: ['ollama', 'ollama.exe', 'ollama.com'], packages: [] },
  devin: { name: 'devin', names: ['devin', 'devin.exe', 'devin.cmd', 'devin.bat', 'devin.com', 'devin.ps1'], packages: [] },
};

/** A folder to look in: `depth` 0 checks only the folder itself. */
interface Place { dir: string; depth: number; source: string }

function msixClaudeDirs(local: string): string[] {
  if (!win) return [];
  try {
    return readdirSync(join(local, 'Packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^claude_/i.test(entry.name))
      .map((entry) => join(local, 'Packages', entry.name, 'LocalCache', 'Roaming', 'Claude', 'claude-code'));
  } catch {
    return [];
  }
}

function cleanEnvDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const unquoted = trimmed.length >= 2 && (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) ? trimmed.slice(1, -1).trim() : trimmed;
  return unquoted || undefined;
}

export function places(executor: Executor, env: NodeJS.ProcessEnv = process.env, home = homedir()): Place[] {
  const local = cleanEnvDir(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local');
  const roaming = cleanEnvDir(env.APPDATA) ?? join(home, 'AppData', 'Roaming');
  const programFiles = cleanEnvDir(env.ProgramFiles);
  const voltaHome = cleanEnvDir(env.VOLTA_HOME);
  const nvmHome = cleanEnvDir(env.NVM_HOME);
  const nvmDir = cleanEnvDir(env.NVM_DIR);
  const fnmDir = cleanEnvDir(env.FNM_DIR);
  const asdfDataDir = cleanEnvDir(env.ASDF_DATA_DIR);
  const list: Place[] = [];
  const seen = new Set<string>();
  const add = (source: string, depth: number, ...dirs: (string | undefined)[]) => {
    for (const raw of dirs) {
      const dir = cleanEnvDir(raw);
      if (!dir || !(isAbsolute(dir) || (win && /^[A-Za-z]:[\\/]/.test(dir)))) continue;
      const key = `${depth}\0${normalizeFsKey(dir)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ dir, depth, source });
    }
  };
  add('PATH', 0, ...(env.PATH ?? env.Path ?? '').split(delimiter));
  if (win) {
    add('npm', 0,
      join(roaming, 'npm'), join(local, 'npm'), env.NVM_SYMLINK,
      voltaHome && join(voltaHome, 'bin'), join(home, '.volta', 'bin'), join(local, 'Volta', 'bin'),
      env.PNPM_HOME, join(local, 'pnpm'), join(home, '.bun', 'bin'),
      join(home, 'scoop', 'shims'), join(local, 'Microsoft', 'WinGet', 'Links'),
      join(home, '.cargo', 'bin'), programFiles && join(programFiles, 'nodejs'));
    add('nvm', 1, nvmHome ?? join(roaming, 'nvm'));
    add('scoop', 2, join(home, 'scoop', 'apps', SPECS[executor].name));
  } else {
    const rawXdgData = cleanEnvDir(env.XDG_DATA_HOME);
    const xdgData = rawXdgData && isAbsolute(rawXdgData) ? rawXdgData : undefined;
    const nvmRoots = [...new Set([nvmDir, join(home, '.nvm')].filter((dir): dir is string => !!dir))];
    const fnmRoots = [...new Set([
      fnmDir,
      join(home, '.fnm'),
      join(home, '.local', 'share', 'fnm'),
      xdgData && join(xdgData, 'fnm'),
      mac ? join(home, 'Library', 'Application Support', 'fnm') : undefined,
    ].filter((dir): dir is string => !!dir))];
    add('npm', 0,
      join(home, '.npm-global', 'bin'), join(home, '.local', 'bin'),
      env.PNPM_HOME, mac ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
      xdgData && join(xdgData, 'pnpm'),
      voltaHome && join(voltaHome, 'bin'), join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'), join(home, '.cargo', 'bin'),
      join(home, '.local', 'share', 'mise', 'shims'), xdgData && join(xdgData, 'mise', 'shims'),
      asdfDataDir && join(asdfDataDir, 'shims'), join(home, '.asdf', 'shims'),
      ...(mac
        ? ['/opt/homebrew/bin', '/usr/local/bin']
        : ['/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', '/var/lib/flatpak/exports/bin', join(home, '.local', 'share', 'flatpak', 'exports', 'bin'), xdgData && join(xdgData, 'flatpak', 'exports', 'bin')]));
    for (const root of nvmRoots) {
      add('nvm', 0, join(root, 'current', 'bin'));
      add('nvm', 3, join(root, 'versions', 'node'));
    }
    add('fnm', 4, ...fnmRoots);
  }
  if (executor === 'claude') {
    if (win) {
      add('Claude Desktop', 4,
        join(roaming, 'Claude', 'claude-code'), ...msixClaudeDirs(local),
        join(local, 'Claude-Data'), join(local, 'AnthropicClaude'), join(local, 'Claude'));
      add('Claude Code', 1, join(home, '.claude', 'local'), join(home, '.local', 'bin'));
    } else {
      add('Claude Code', 1, join(home, '.claude', 'local'));
      if (mac) add('Claude Desktop', 5, join(home, 'Library', 'Application Support', 'Claude', 'claude-code'), join(home, 'Library', 'Application Support', 'Claude'));
    }
  } else if (executor === 'codex') {
    // Only the vendors' own folders are searched deeply: a file merely named codex.exe elsewhere is not run.
    if (win) add('Codex Desktop', 2, join(local, 'OpenAI', 'Codex', 'bin'), join(local, 'Programs', 'Codex'));
    else if (mac) add('Codex Desktop', 3, '/Applications/Codex.app/Contents/Resources');
  } else if (executor === 'antigravity') {
    if (win) {
      add('Antigravity', 2, join(local, 'agy'), join(local, 'Programs', 'Antigravity'), join(local, 'Programs', 'Antigravity IDE'));
      add('Antigravity', 0, join(home, '.local', 'bin'));
    } else if (mac) {
      add('Antigravity', 3, '/Applications/Antigravity.app/Contents/Resources', '/Applications/Antigravity IDE.app/Contents/Resources');
    } else {
      add('Antigravity', 2, join(home, '.local', 'share', 'agy'));
    }
  } else if (executor === 'gemini') {
    if (win) {
      add('Gemini CLI', 2, join(local, 'gemini'), join(local, 'Programs', 'Gemini'), join(home, '.gemini', 'bin'));
      add('Gemini CLI', 0, join(home, '.local', 'bin'));
    } else {
      add('Gemini CLI', 1, join(home, '.gemini', 'bin'));
    }
  } else if (executor === 'ollama') {
    if (win) add('Ollama', 2, join(local, 'Programs', 'Ollama'), programFiles && join(programFiles, 'Ollama'));
    else if (mac) add('Ollama', 2, '/Applications/Ollama.app/Contents/Resources');
    if (!win) add('Ollama', 0, '/usr/local/bin', '/opt/homebrew/bin');
  } else if (executor === 'devin') {
    if (win) {
      add('Devin CLI', 2, join(local, 'Programs', 'Devin'), join(local, 'devin'));
      add('Devin CLI', 0, join(home, '.local', 'bin'));
    } else if (mac) {
      add('Devin CLI', 3, '/Applications/Devin.app/Contents/Resources/bin');
      add('Devin CLI', 0, '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'));
    } else {
      add('Devin CLI', 0, join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin');
    }
  }
  return list;
}

function executableNames(spec: Spec): string[] {
  if (!win) return spec.names.filter((n) => !/\.(?:exe|cmd|bat|com|ps1)$/i.test(n));
  const rank = (n: string) =>
    n.endsWith('.exe') ? 0
      : n.endsWith('.com') ? 1
        : n.endsWith('.cmd') ? 2
          : n.endsWith('.bat') ? 3
            : n.endsWith('.ps1') ? 4
              : 5;
  return [...spec.names].sort((a, b) => rank(a.toLowerCase()) - rank(b.toLowerCase()));
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

interface FoundEntry {
  path: string;
  realPath: string;
  source: string;
  placeIndex: number;
  order: number;
  pathVersion?: string;
}

/** Orders candidates newest-semver-first within each place, then interleaves places before slicing. */
function selectCandidates(entries: readonly FoundEntry[], limit: number): FoundEntry[] {
  const byPlace = new Map<number, FoundEntry[]>();
  for (const entry of entries) {
    const bucket = byPlace.get(entry.placeIndex);
    if (bucket) bucket.push(entry);
    else byPlace.set(entry.placeIndex, [entry]);
  }
  const buckets = [...byPlace.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, list]) => [...list].sort((a, b) => {
      if (!!a.pathVersion !== !!b.pathVersion) return a.pathVersion ? 1 : -1;
      if (a.pathVersion && b.pathVersion) {
        const diff = compareSemverDesc(a.pathVersion, b.pathVersion);
        if (diff !== 0) return diff;
      }
      return a.order - b.order;
    }));
  const ordered: FoundEntry[] = [];
  for (let round = 0; ordered.length < limit; round++) {
    let added = false;
    for (const bucket of buckets) {
      if (round < bucket.length) {
        ordered.push(bucket[round]);
        added = true;
        if (ordered.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return ordered;
}

/** Every copy of the executor's CLI on disk, checked with `--version`; the best one first. */
export async function scanExecutor(executor: Executor, env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<ScanCandidate[]> {
  const spec = SPECS[executor];
  const names = executableNames(spec);
  const allowedNames = new Set(names.map((n) => n.toLowerCase()));
  const found = new Map<string, FoundEntry>();
  let nextOrder = 0;
  const searchPlaces = places(executor, env, home);
  for (let placeIndex = 0; placeIndex < searchPlaces.length; placeIndex++) {
    const place = searchPlaces[placeIndex];
    const files = place.depth === 0
      ? (await Promise.all(names.map(async (file) => (await isFile(join(place.dir, file))) ? join(place.dir, file) : ''))).filter(Boolean)
      : await findFiles(place.dir, names, place.depth, 30, 4_000);
    for (const file of files) {
      if (!allowedNames.has(basename(file).toLowerCase()) || blockedWindowsApps(file)) continue;
      const real = safeRealpath(file);
      if (!real || blockedWindowsApps(real)) continue;
      const key = normalizeFsKey(real);
      if (!found.has(key)) {
        found.set(key, {
          path: file,
          realPath: real,
          source: place.source,
          placeIndex,
          order: nextOrder++,
          pathVersion: extractPathVersion(file),
        });
      }
    }
  }
  const selected = selectCandidates([...found.values()], MAX_CANDIDATES);
  const candidates = await pool(selected, 3, async (entry) => {
    const cmd = cliCommand(entry.path, spec.name, spec.packages);
    const versionProbe = cmd ? await probeVersion(cmd.command, cmd.args) : { ok: false };
    let works = versionProbe.ok;
    if (works && executor === 'antigravity' && cmd) {
      const needsCapability = isDesktopAntigravityPath(entry.path)
        || isDesktopAntigravityPath(entry.realPath)
        || !AGY_BIN_RE.test(basename(entry.path));
      if (needsCapability) works = await probeAntigravityCapability(cmd.command, cmd.args);
    }
    const candidate: ScanCandidate = {
      executor,
      path: entry.path,
      source: entry.source,
      works,
      ...(works && versionProbe.version ? { version: versionProbe.version } : {}),
    };
    return { candidate, order: entry.order };
  });
  // Working first, then the newest version, then the order of `places` (PATH wins a tie).
  candidates.sort((a, b) => Number(b.candidate.works) - Number(a.candidate.works) ||
    compareSemverDesc(a.candidate.version ?? '0.0.0', b.candidate.version ?? '0.0.0') || a.order - b.order);
  return candidates.map((c) => c.candidate);
}

/** Checks whether the local Ollama HTTP daemon is reachable without failing when absent. */
export async function probeOllamaHttp(
  timeoutMs = OLLAMA_HTTP_TIMEOUT_MS,
  baseUrl = OLLAMA_HTTP_ORIGIN,
): Promise<ScanCandidate | undefined> {
  const validated = validateOllamaBaseUrl(baseUrl);
  if (!validated.url) return undefined;
  const origin = validated.url.replace(/\/api\/tags$/, '');
  try {
    const response = await fetch(validated.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > OLLAMA_HTTP_MAX_BYTES) return undefined;
    const raw = await readBoundedText(response, OLLAMA_HTTP_MAX_BYTES);
    if (raw === null) return undefined;
    const body = JSON.parse(raw) as { models?: unknown };
    if (!body || typeof body !== 'object' || !Array.isArray(body.models)) return undefined;
    return { executor: 'ollama', path: origin, source: 'Ollama HTTP', works: true };
  } catch {
    return undefined;
  }
}

export async function scanAgents(env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<ScanCandidate[]> {
  const all: ScanCandidate[] = [];
  // One provider at a time keeps at most three probes running.
  for (const executor of Object.keys(SPECS) as Executor[]) all.push(...await scanExecutor(executor, env, home));
  const ollamaHttp = await probeOllamaHttp();
  if (ollamaHttp) all.push(ollamaHttp);
  return all;
}

/** The path to set for each provider that does not work now and has a working copy on disk. */
export function pickOverrides(candidates: ScanCandidate[], broken: Executor[]): Partial<Record<Executor, string>> {
  const out: Partial<Record<Executor, string>> = {};
  for (const executor of broken) {
    const best = candidates.find((c) => c.executor === executor && c.works && !/^https?:\/\//i.test(c.path));
    if (best) out[executor] = best.path;
  }
  return out;
}
