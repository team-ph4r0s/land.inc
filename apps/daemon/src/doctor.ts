import { execFile } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { DAEMON_PORT, MCP_IDS, type DoctorCheck, type LandSettings, type ProviderAuthState, type ProviderInfo } from '@land/protocol';
import { AntigravityExecutor } from './executors/antigravity.ts';
import { ClaudeExecutor } from './executors/claude.ts';
import { CodexExecutor } from './executors/codex.ts';
import {
  blockedWindowsApps,
  cliCommand,
  onPath,
  sanitizedChildEnv,
  verifyExecutableRunnable,
  verifyExecutableRunnableAsync,
} from './executors/files.ts';
import { GeminiExecutor } from './executors/gemini.ts';
import { OllamaExecutor } from './executors/ollama.ts';
import { DevinExecutor } from './executors/devin.ts';
import type { AuthCheckResult, Command, Executor, ExecutorStatus } from './executors/types.ts';
import { McpService } from './mcp.ts';
import { ModelCatalogService } from './model-catalog.ts';
import { LAND_HOME, SettingsService } from './settings.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_OFFICE_PORT = 5173;
const MIN_NODE_MAJOR = 24;
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 10;
const MIN_DISK_MIB = 512;
const MAX_RSS_MIB = 1_024;
const PROVIDERS_CACHE_TTL_MS = 15_000;
const TOOL_TIMEOUT_MS = 4_000;
const TOOL_MAX_BUFFER = 64 * 1024;
const PORT_PROBE_TIMEOUT_MS = 400;
const NETWORK_TIMEOUT_MS = 1_500;
const NETWORK_HOSTS = [
  'api.anthropic.com',
  'api.openai.com',
  'chatgpt.com',
  'generativelanguage.googleapis.com',
] as const;

const SEMVER_PATTERN = /\b(\d+\.\d+\.\d+)\b/;
const WINDOWS_SHIM_PATTERN = /\.(?:cmd|bat|ps1)$/i;
const STORE_STUB_PATTERN = /python was not found|microsoft store/i;
const PYTHON_VERSION_SCRIPT = 'import sys; print(sys.executable); print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")';

export interface ProviderExecutorsOptions {
  catalogNote?: () => string | undefined;
  ollamaFetch?: typeof fetch;
}

export interface DoctorServiceOptions {
  daemonPort?: number;
  officePort?: number;
  providersCacheTtlMs?: number;
  syntheticPaths?: boolean;
  verifyExecutable?: typeof verifyExecutableRunnable;
  verifyExecutableAsync?: typeof verifyExecutableRunnableAsync;
}

const SYNTHETIC_PROVIDER_PATHS: Readonly<Record<ProviderInfo['executor'], string>> = {
  claude: 'demo://claude',
  codex: 'demo://codex',
  antigravity: 'demo://antigravity',
  gemini: 'demo://gemini',
  ollama: 'http://127.0.0.1:11434',
  devin: 'demo://devin',
};
const SYNTHETIC_LAND_HOME = 'demo://land-home';
const SYNTHETIC_PYTHON_PATH = 'demo://python3';

interface PortSpec {
  readonly port: number;
  readonly valid: boolean;
  readonly raw?: string;
}

export function providerExecutors(
  settings: () => LandSettings,
  options: ProviderExecutorsOptions = {},
): Executor[] {
  return [
    new ClaudeExecutor({ pathOverride: () => settings().providers.claude?.pathOverride }),
    new CodexExecutor({ pathOverride: () => settings().providers.codex?.pathOverride }),
    new AntigravityExecutor({
      pathOverride: () => settings().providers.antigravity?.pathOverride,
      catalogNote: options.catalogNote,
    }),
    new GeminiExecutor({ pathOverride: () => settings().providers.gemini?.pathOverride }),
    new OllamaExecutor({
      baseUrl: () => settings().providers.ollama?.baseUrl,
      ...(options.ollamaFetch ? { fetchImpl: options.ollamaFetch } : {}),
    }),
    new DevinExecutor({ pathOverride: () => settings().providers.devin?.pathOverride }),
  ];
}

function isNodeCompatible(version: string): boolean {
  const [majorStr = '0', minorStr = '0'] = version.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= 0);
}

function parsePort(raw: string | number | undefined, fallback: number): PortSpec {
  if (raw === undefined || raw === '') return { port: fallback, valid: true };
  if (typeof raw === 'number') {
    const valid = Number.isInteger(raw) && raw >= 1 && raw <= 65_535;
    return { port: valid ? raw : fallback, valid, raw: String(raw) };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { port: fallback, valid: false, raw: trimmed };
  const value = Number(trimmed);
  const valid = Number.isInteger(value) && value >= 1 && value <= 65_535;
  return { port: valid ? value : fallback, valid, raw: trimmed };
}

function formatAuthState(state?: ProviderAuthState): string | undefined {
  if (state === 'authenticated') return 'авторизован';
  if (state === 'unauthenticated') return 'требуется вход';
  return undefined;
}

function buildProviderInfo(
  executor: Executor,
  cmd: Command | undefined,
  verified: { ok: boolean; version?: string; error?: string } | undefined,
  status: ExecutorStatus | undefined,
  auth: AuthCheckResult | undefined,
  syntheticPaths = false,
): ProviderInfo {
  const isHttp = executor.id === 'ollama';
  const syntheticAvailable = syntheticPaths && status?.available === true;
  const capabilities = executor.capabilities?.();
  const realPath = cmd ? (cmd.args[0] ?? cmd.command) : undefined;
  const basePath = syntheticPaths
    ? (isHttp ? SYNTHETIC_PROVIDER_PATHS.ollama : (realPath || syntheticAvailable ? SYNTHETIC_PROVIDER_PATHS[executor.id] : undefined))
    : realPath;
  const version = verified?.ok ? verified.version : undefined;

  let available: boolean;
  let note: string | undefined;

  if (!isHttp && !cmd && !syntheticAvailable) {
    available = false;
    note = status?.note ?? 'CLI не найден или не запускается';
  } else if (!isHttp && verified && !verified.ok) {
    available = false;
    note = verified.error
      ? `Не удалось выполнить проверку версии CLI: ${verified.error}`
      : 'Не удалось выполнить проверку версии CLI';
  } else {
    available = status ? status.available : true;
    note = status?.note;
  }

  return {
    executor: executor.id,
    available,
    ...(basePath ? { path: basePath } : {}),
    ...(version ? { version } : {}),
    ...(note ? { note } : {}),
    ...(auth ? { auth: auth.state } : {}),
    ...(auth?.authMode ? { authMode: auth.authMode } : {}),
    ...(auth?.detail ? { authDetail: auth.detail } : {}),
    ...(capabilities ? { capabilities: [...capabilities] } : {}),
  };
}

function inspectProviderSync(
  executor: Executor,
  syntheticPaths = false,
  verifyFn: typeof verifyExecutableRunnable = verifyExecutableRunnable,
): ProviderInfo {
  try {
    const cmd = executor.command();
    const isHttp = executor.id === 'ollama';
    const verified = cmd ? verifyFn(cmd) : undefined;
    const status = isHttp || !cmd || verified?.ok ? executor.status() : undefined;
    return buildProviderInfo(executor, cmd, verified, status, undefined, syntheticPaths);
  } catch {
    return {
      executor: executor.id,
      available: false,
      note: 'Не удалось проверить состояние провайдера',
      ...(executor.capabilities ? { capabilities: [...executor.capabilities()] } : {}),
    };
  }
}

async function inspectProviderAsync(
  executor: Executor,
  syntheticPaths = false,
  verifyAsyncFn: typeof verifyExecutableRunnableAsync = verifyExecutableRunnableAsync,
): Promise<ProviderInfo> {
  try {
    const cmd = executor.command();
    const isHttp = executor.id === 'ollama';
    const [verifiedSettled, statusSettled, authSettled] = await Promise.allSettled([
      cmd ? verifyAsyncFn(cmd, TOOL_TIMEOUT_MS) : Promise.resolve(undefined),
      executor.statusAsync ? executor.statusAsync() : Promise.resolve(executor.status()),
      isHttp || cmd
        ? (executor.checkAuthAsync ? executor.checkAuthAsync() : Promise.resolve(undefined))
        : Promise.resolve(undefined),
    ]);
    const verified = verifiedSettled.status === 'fulfilled' ? verifiedSettled.value : undefined;
    const status = statusSettled.status === 'fulfilled' ? statusSettled.value : undefined;
    let auth = authSettled.status === 'fulfilled' ? authSettled.value : undefined;
    if (!auth && syntheticPaths && status?.available && executor.checkAuthAsync) {
      try {
        auth = await executor.checkAuthAsync();
      } catch {
        // leave auth undefined on synthetic fallback errors
      }
    }
    if (isHttp && !cmd && !status) {
      return buildProviderInfo(
        executor,
        undefined,
        undefined,
        { available: false, models: [], note: 'Не удалось проверить сервер Ollama' },
        auth,
        syntheticPaths,
      );
    }
    return buildProviderInfo(executor, cmd, verified, status, auth, syntheticPaths);
  } catch {
    return {
      executor: executor.id,
      available: false,
      note: 'Не удалось проверить состояние провайдера',
      ...(executor.capabilities ? { capabilities: [...executor.capabilities()] } : {}),
    };
  }
}

function formatProviderDetail(provider: ProviderInfo): string {
  const meta = [provider.path, provider.version, formatAuthState(provider.auth)].filter(Boolean).join(', ');
  const extra = provider.note ?? (provider.auth === 'unauthenticated' ? provider.authDetail : undefined);
  if (meta && extra) return `${meta}. ${extra}`;
  return meta || extra || (provider.available ? 'готов' : 'недоступен');
}

function connectTcpOnce(host: string, port: number, timeoutMs: number): Promise<'open' | 'closed' | 'unsupported'> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (state: 'open' | 'closed' | 'unsupported') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => finish('closed'), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish('open'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const code = error?.code;
      if (code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL' || code === 'ENETUNREACH') {
        finish('unsupported');
        return;
      }
      finish('closed');
    });
  });
}

async function isPortListening(port: number): Promise<boolean> {
  const v4 = await connectTcpOnce('127.0.0.1', port, PORT_PROBE_TIMEOUT_MS);
  if (v4 === 'open') return true;
  const v6 = await connectTcpOnce('::1', port, PORT_PROBE_TIMEOUT_MS);
  return v6 === 'open';
}

async function checkPorts(daemonSpec: PortSpec, officeSpec: PortSpec): Promise<DoctorCheck> {
  if (!daemonSpec.valid || !officeSpec.valid) {
    const bad = [
      !daemonSpec.valid ? `LAND_PORT=${daemonSpec.raw ?? ''}` : undefined,
      !officeSpec.valid ? `LAND_OFFICE_PORT=${officeSpec.raw ?? ''}` : undefined,
    ].filter(Boolean).join(', ');
    return {
      id: 'ports',
      title: 'Порты',
      status: 'fail',
      detail: `Некорректное значение порта: ${bad}. Укажите число от 1 до 65535.`,
    };
  }
  if (daemonSpec.port === officeSpec.port) {
    return {
      id: 'ports',
      title: 'Порты',
      status: 'ok',
      detail: `Единый порт ${daemonSpec.port} (сервер и интерфейс)`,
    };
  }
  const [daemonBusy, officeBusy] = await Promise.all([
    isPortListening(daemonSpec.port),
    isPortListening(officeSpec.port),
  ]);
  const daemonState = daemonBusy ? 'занят' : 'свободен';
  const officeState = officeBusy ? 'занят' : 'свободен';
  return {
    id: 'ports',
    title: 'Порты',
    status: 'ok',
    detail: `демон ${daemonSpec.port} (${daemonState}), офис ${officeSpec.port} (${officeState})`,
  };
}

function isWindowsShim(path: string): boolean {
  return process.platform === 'win32' && WINDOWS_SHIM_PATTERN.test(path);
}

function findDirectBinaryOnPath(name: string): string | undefined {
  if (process.platform !== 'win32') return onPath(name);
  const dirs = (process.env.PATH ?? process.env.Path ?? '')
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of ['.exe', '.com']) {
      const candidate = join(dir, `${name}${ext}`);
      if (existsSync(candidate) && !blockedWindowsApps(candidate)) return candidate;
    }
  }
  const fallback = onPath(name);
  return fallback && !isWindowsShim(fallback) ? fallback : undefined;
}

function pythonCandidates(): Command[] {
  const raw: Command[] = [];
  const envBin = process.env.LAND_PYTHON_BIN?.trim();
  if (envBin) raw.push({ command: envBin, args: [] });
  if (process.platform === 'win32') {
    raw.push({ command: 'py', args: ['-3'] }, { command: 'python', args: [] }, { command: 'python3', args: [] });
  } else {
    raw.push(
      { command: '/opt/homebrew/bin/python3', args: [] },
      { command: '/usr/local/bin/python3', args: [] },
      { command: 'python3', args: [] },
      { command: 'python', args: [] },
    );
  }
  const resolved: Command[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (blockedWindowsApps(candidate.command)) continue;
    let command = candidate.command;
    if (process.platform === 'win32' && !isAbsolute(command)) {
      const found = findDirectBinaryOnPath(command);
      if (!found) continue;
      command = found;
    } else if (isAbsolute(command) && (!existsSync(command) || isWindowsShim(command))) {
      continue;
    }
    const key = `${command}\0${candidate.args.join('\0')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ command, args: candidate.args });
  }
  return resolved;
}

async function checkPython(syntheticPaths = false): Promise<DoctorCheck> {
  let oldestFound: string | undefined;
  for (const candidate of pythonCandidates()) {
    try {
      const { stdout, stderr } = await execFileAsync(candidate.command, [...candidate.args, '-c', PYTHON_VERSION_SCRIPT], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: TOOL_TIMEOUT_MS,
        maxBuffer: TOOL_MAX_BUFFER,
        env: sanitizedChildEnv(),
      });
      if (STORE_STUB_PATTERN.test(stdout) || STORE_STUB_PATTERN.test(stderr)) continue;
      const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const executable = lines[0] ?? '';
      const version = lines[1] ?? '';
      if (executable && blockedWindowsApps(executable)) continue;
      const match = version.match(SEMVER_PATTERN);
      if (!match) continue;
      const [major, minor] = match[1].split('.').map(Number);
      if (major > MIN_PYTHON_MAJOR || (major === MIN_PYTHON_MAJOR && minor >= MIN_PYTHON_MINOR)) {
        const displayExecutable = syntheticPaths ? SYNTHETIC_PYTHON_PATH : executable;
        return {
          id: 'python',
          title: 'Python',
          status: 'ok',
          detail: displayExecutable ? `Python ${match[1]} (${displayExecutable})` : `Python ${match[1]}`,
        };
      }
      oldestFound ??= match[1];
    } catch (error) {
      const stderr = typeof (error as { stderr?: unknown } | null)?.stderr === 'string'
        ? (error as { stderr: string }).stderr
        : '';
      if (STORE_STUB_PATTERN.test(stderr)) continue;
    }
  }
  if (oldestFound) {
    return {
      id: 'python',
      title: 'Python',
      status: 'warn',
      detail: `Найден Python ${oldestFound}, требуется ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} или новее (нужен для MarkItDown)`,
    };
  }
  return {
    id: 'python',
    title: 'Python',
    status: 'warn',
    detail: `Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} или новее не найден (нужен для конвертации документов через MarkItDown)`,
  };
}

async function checkGit(): Promise<DoctorCheck> {
  const gitBin = process.platform === 'win32' ? findDirectBinaryOnPath('git') : 'git';
  if (!gitBin) {
    return {
      id: 'git',
      title: 'Git',
      status: 'warn',
      detail: 'git не найден в PATH (проверки репозиториев будут недоступны)',
    };
  }
  try {
    const { stdout, stderr } = await execFileAsync(gitBin, ['--version'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: TOOL_MAX_BUFFER,
      env: sanitizedChildEnv(),
    });
    const version = `${stdout}\n${stderr}`.match(SEMVER_PATTERN)?.[1];
    return {
      id: 'git',
      title: 'Git',
      status: 'ok',
      detail: version ? `git ${version}` : 'git доступен',
    };
  } catch {
    return {
      id: 'git',
      title: 'Git',
      status: 'warn',
      detail: 'git не найден или не запускается',
    };
  }
}

function npmCandidates(): Command[] {
  const candidates: Command[] = [];
  const nodeDir = dirname(process.execPath);
  const bundled = process.platform === 'win32'
    ? [join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [
        join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ];
  for (const script of bundled) {
    if (existsSync(script)) candidates.push({ command: process.execPath, args: [script] });
  }
  const pathNpm = onPath('npm');
  if (pathNpm) {
    const resolved = cliCommand(pathNpm, 'npm', 'npm');
    if (resolved) candidates.push(resolved);
    else if (process.platform !== 'win32') candidates.push({ command: pathNpm, args: [] });
  }
  if (process.platform !== 'win32') {
    candidates.push({ command: 'npm', args: [] });
  }
  const seen = new Set<string>();
  return candidates.filter((cmd) => {
    const key = `${cmd.command}\0${cmd.args.join('\0')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function checkNpm(): Promise<DoctorCheck> {
  for (const candidate of npmCandidates()) {
    try {
      const { stdout, stderr } = await execFileAsync(candidate.command, [...candidate.args, '--version'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: TOOL_TIMEOUT_MS,
        maxBuffer: TOOL_MAX_BUFFER,
        env: sanitizedChildEnv(),
      });
      const version = `${stdout}\n${stderr}`.match(SEMVER_PATTERN)?.[1];
      if (version) {
        return { id: 'npm', title: 'npm', status: 'ok', detail: `npm ${version}` };
      }
    } catch {
      /* Try the next npm candidate. */
    }
  }
  return {
    id: 'npm',
    title: 'npm',
    status: 'warn',
    detail: 'npm не найден или не запускается',
  };
}

async function resolveHostSafe(host: string): Promise<{ host: string; v4: boolean; v6: boolean }> {
  const resolver = new Resolver({ timeout: NETWORK_TIMEOUT_MS, tries: 1 });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, NETWORK_TIMEOUT_MS);
    timer.unref?.();
  });
  const queryPromise = Promise.allSettled([
    resolver.resolve4(host),
    resolver.resolve6(host),
  ]);
  try {
    const outcome = await Promise.race([queryPromise, timeoutPromise]);
    if (outcome === 'timeout') return { host, v4: false, v6: false };
    const [r4, r6] = outcome;
    return {
      host,
      v4: r4.status === 'fulfilled' && r4.value.length > 0,
      v6: r6.status === 'fulfilled' && r6.value.length > 0,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      try { resolver.cancel(); } catch { /* Already finished or closed. */ }
    }
  }
}

async function checkNetwork(): Promise<DoctorCheck> {
  const results = await Promise.all(NETWORK_HOSTS.map((host) => resolveHostSafe(host)));
  const reachable = results.filter((entry) => entry.v4 || entry.v6);
  const unreachable = results.filter((entry) => !entry.v4 && !entry.v6);

  if (unreachable.length === 0) {
    const detail = results.map((entry) => {
      const families = [entry.v4 ? 'IPv4' : undefined, entry.v6 ? 'IPv6' : undefined].filter(Boolean).join('/');
      return `${entry.host} (${families})`;
    }).join(', ');
    return { id: 'network', title: 'Доступность DNS провайдеров', status: 'ok', detail };
  }
  if (reachable.length === 0) {
    return {
      id: 'network',
      title: 'Доступность DNS провайдеров',
      status: 'warn',
      detail: `Нет ответа DNS (возможен офлайн-режим): ${unreachable.map((entry) => entry.host).join(', ')}`,
    };
  }
  const detail = [
    ...reachable.map((entry) => {
      const families = [entry.v4 ? 'IPv4' : undefined, entry.v6 ? 'IPv6' : undefined].filter(Boolean).join('/');
      return `${entry.host} (${families})`;
    }),
    ...unreachable.map((entry) => `${entry.host} (недоступен)`),
  ].join(', ');
  return { id: 'network', title: 'Доступность DNS провайдеров', status: 'warn', detail };
}

export class DoctorService {
  private readonly home: string;
  private readonly executors: Executor[];
  private readonly catalog: ModelCatalogService;
  private readonly mcp: McpService;
  private readonly daemonPort?: number;
  private readonly officePort?: number;
  private readonly providersCacheTtlMs: number;
  private readonly syntheticPaths: boolean;
  private readonly verifyExecutable: typeof verifyExecutableRunnable;
  private readonly verifyExecutableAsync: typeof verifyExecutableRunnableAsync;
  private providersCache?: ProviderInfo[];
  private providersCachedAt = 0;
  private providersCacheHasAuth = false;
  private providersPending?: Promise<ProviderInfo[]>;
  private providersEpoch = 0;

  /** Running CLI processes, for the daemon status line. */
  activeProcesses: () => number = () => 0;

  constructor(
    home: string,
    executors: Executor[],
    catalog: ModelCatalogService,
    mcp: McpService,
    options: DoctorServiceOptions = {},
  ) {
    this.home = home;
    this.executors = executors;
    this.catalog = catalog;
    this.mcp = mcp;
    this.daemonPort = options.daemonPort;
    this.officePort = options.officePort;
    this.providersCacheTtlMs = options.providersCacheTtlMs ?? PROVIDERS_CACHE_TTL_MS;
    this.syntheticPaths = options.syntheticPaths === true;
    this.verifyExecutable = options.verifyExecutable ?? verifyExecutableRunnable;
    this.verifyExecutableAsync = options.verifyExecutableAsync ?? verifyExecutableRunnableAsync;
  }

  private hasFreshCache(): boolean {
    return this.providersCache !== undefined && Date.now() - this.providersCachedAt < this.providersCacheTtlMs;
  }

  providers(refresh = false): ProviderInfo[] {
    if (!refresh && this.hasFreshCache() && this.providersCache) {
      return this.providersCache;
    }
    this.providersEpoch += 1;
    this.providersPending = undefined;
    this.providersCache = this.executors.map((executor) => inspectProviderSync(executor, this.syntheticPaths, this.verifyExecutable));
    this.providersCachedAt = Date.now();
    this.providersCacheHasAuth = false;
    return this.providersCache;
  }

  async providersAsync(force = false): Promise<ProviderInfo[]> {
    if (!force && this.providersCacheHasAuth && this.hasFreshCache() && this.providersCache) {
      return this.providersCache;
    }
    if (!force && this.providersPending) {
      return this.providersPending;
    }
    const epoch = ++this.providersEpoch;
    const pending = Promise.allSettled(this.executors.map((executor) => inspectProviderAsync(executor, this.syntheticPaths, this.verifyExecutableAsync)))
      .then((settled) => settled.map((item, index): ProviderInfo => {
        if (item.status === 'fulfilled') return item.value;
        const executor = this.executors[index];
        return {
          executor: executor.id,
          available: false,
          note: 'Не удалось проверить состояние провайдера',
          ...(executor.capabilities ? { capabilities: [...executor.capabilities()] } : {}),
        };
      }))
      .then((result) => {
        if (epoch === this.providersEpoch) {
          this.providersCache = result;
          this.providersCachedAt = Date.now();
          this.providersCacheHasAuth = true;
        }
        return result;
      })
      .finally(() => {
        if (this.providersPending === pending) {
          this.providersPending = undefined;
        }
      });
    this.providersPending = pending;
    return pending;
  }

  private checkHome(): { check: DoctorCheck; writable: boolean } {
    const displayHome = this.syntheticPaths ? SYNTHETIC_LAND_HOME : this.home;
    let probe: string | undefined;
    try {
      probe = mkdtempSync(join(this.home, '.doctor-'));
      writeFileSync(join(probe, 'probe'), '', { flag: 'wx' });
      return {
        writable: true,
        check: { id: 'land-home', title: 'Права на папку данных', status: 'ok', detail: displayHome },
      };
    } catch {
      return {
        writable: false,
        check: {
          id: 'land-home',
          title: 'Права на папку данных',
          status: 'fail',
          detail: `Нет папки или прав на запись: ${displayHome}`,
          fix: 'land-home',
        },
      };
    } finally {
      if (probe) {
        try {
          rmSync(join(probe, 'probe'), { force: true });
          rmdirSync(probe);
        } catch {
          /* The probe does not contain user data. */
        }
      }
    }
  }

  private checkDisk(homeWritable: boolean): DoctorCheck {
    try {
      const fs = statfsSync(homeWritable ? this.home : process.cwd());
      const mib = Math.floor((fs.bavail * fs.bsize) / (1024 * 1024));
      return {
        id: 'disk',
        title: 'Свободное место',
        status: mib < MIN_DISK_MIB ? 'warn' : 'ok',
        detail: `${mib} МиБ доступно`,
      };
    } catch {
      return { id: 'disk', title: 'Свободное место', status: 'warn', detail: 'Не удалось прочитать состояние диска' };
    }
  }

  async run(): Promise<DoctorCheck[]> {
    const nodeOk = isNodeCompatible(process.versions.node);
    const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const uptime = Math.round(process.uptime() / 60);
    const homeResult = this.checkHome();
    const daemonSpec = parsePort(this.daemonPort ?? process.env.LAND_PORT, DAEMON_PORT);
    const officeSpec = parsePort(this.officePort ?? process.env.LAND_OFFICE_PORT, DEFAULT_OFFICE_PORT);

    const [providers, portsCheck, pythonCheck, gitCheck, npmCheck, networkCheck] = await Promise.all([
      this.providersAsync(true),
      checkPorts(daemonSpec, officeSpec),
      checkPython(this.syntheticPaths),
      checkGit(),
      checkNpm(),
      checkNetwork(),
    ]);

    const checks: DoctorCheck[] = [
      {
        id: 'node',
        title: 'Node.js',
        status: nodeOk ? 'ok' : 'fail',
        detail: `${process.version} (требуется ${MIN_NODE_MAJOR}.0 или новее)`,
      },
      {
        id: 'daemon',
        title: 'Демон',
        status: rss > MAX_RSS_MIB ? 'warn' : 'ok',
        detail: `работает ${uptime} мин, память ${rss} МиБ, активных процессов CLI: ${this.activeProcesses()}`,
      },
      portsCheck,
      homeResult.check,
      pythonCheck,
      gitCheck,
      npmCheck,
    ];

    for (const provider of providers) {
      checks.push({
        id: `cli-${provider.executor}`,
        title: provider.executor,
        status: provider.available ? 'ok' : provider.executor === 'ollama' ? 'warn' : 'fail',
        detail: formatProviderDetail(provider),
      });
    }

    const catalog = this.catalog.get();
    const notes = Object.values(catalog.notes).filter(Boolean);
    checks.push({
      id: 'models',
      title: 'Каталог моделей',
      status: notes.length ? 'warn' : 'ok',
      detail: `Моделей: ${catalog.models.length}${notes.length ? `. ${notes.join('. ')}` : ''}`,
      ...(notes.length ? { fix: 'models' } : {}),
    });

    for (const mcp of this.mcp.status()) {
      checks.push({
        id: mcp.id,
        title: mcp.id,
        status: mcp.state === 'active' || !mcp.enabled ? 'ok' : 'warn',
        detail: !mcp.enabled ? 'Выключен в настройках' : mcp.message ?? mcp.version ?? mcp.state,
        ...(mcp.enabled && ['missing', 'failed'].includes(mcp.state) ? { fix: `mcp:${mcp.id}` } : {}),
      });
    }

    checks.push(this.checkDisk(homeResult.writable));
    checks.push(networkCheck);
    return checks;
  }

  async fix(id: string): Promise<void> {
    if (id === 'land-home') {
      mkdirSync(this.home, { recursive: true });
      return;
    }
    if (id === 'models') {
      for (const executor of this.executors) executor.refresh?.();
      await this.catalog.rescan();
      return;
    }
    const mcp = MCP_IDS.find((mcpId) => `mcp:${mcpId}` === id);
    if (mcp) {
      await this.mcp.install(mcp);
      return;
    }
    throw new Error('Неизвестное исправление');
  }
}

if (import.meta.main) {
  const settings = new SettingsService();
  let catalog: ModelCatalogService;
  const executors = providerExecutors(() => settings.get(), {
    catalogNote: () => catalog?.get().notes.antigravity,
  });
  catalog = new ModelCatalogService({
    antigravityCommand: () => executors.find((cli) => cli.id === 'antigravity')?.command(),
    ollamaBaseUrl: settings.get().providers.ollama?.baseUrl,
  });
  const mcp = new McpService();
  await Promise.all([catalog.rescan(), mcp.detect()]);
  for (const check of await new DoctorService(LAND_HOME, executors, catalog, mcp).run()) {
    console.log(`[${check.status}] ${check.title}: ${check.detail}`);
  }
}
