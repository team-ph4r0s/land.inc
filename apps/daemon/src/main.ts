import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createReadStream, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { DAEMON_PORT, EXECUTOR_IDS, type ClientMessage, type Executor, type ProviderInfo, type ScanCandidate, type ServerMessage } from '@land/protocol';
import { pickOverrides, scanAgents } from './scanner.ts';
import { Store } from './store.ts';
import { ClaudeAdapter } from './adapters/claude.ts';
import { AntigravityAdapter } from './adapters/antigravity.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { startDemo } from './demo.ts';
import { describeTool, needsUser } from './activity.ts';
import { TaskBoard } from './tasks.ts';
import { createTeamCoordinator, createTeamRunner } from './team.ts';
import { FAKE_CATALOG_MODELS, fakeExecutors } from './fake-executors.ts';
import { DnsService, FakeDnsBackend } from './dns.ts';
import { UpdatesService } from './updates.ts';
import { AgentService } from './agents.ts';
import { DoctorService, providerExecutors } from './doctor.ts';
import { record } from './json-store.ts';
import { ModelCatalogService } from './model-catalog.ts';
import { attachmentPath, maskSecrets, McpService } from './mcp.ts';
import { cleanupLegacyMcpArtifacts } from './mcp-runtime.ts';
import { buildMcpLaunchConfig } from './executors/mcp-wire.ts';
import { ProcessSupervisor } from './process-supervisor.ts';
import { requestUrl, SessionToken } from './session-token.ts';
import { LAND_HOME, SettingsService } from './settings.ts';
import { QuotaService } from './quota.ts';
import { isForbiddenPath, isUncOrDevicePath, sanitizeWorkspacePath } from './workspace-path.ts';

const DEFAULT_OFFICE_PORT = 5173;
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const MAX_REQUEST_ID_LENGTH = 100;
const MAX_TASK_ID_LENGTH = 128;
const MAX_FOLDER_PATH_LENGTH = 4096;
const MAX_HOOK_BODY_BYTES = 256 * 1024;
const MAX_HOOK_CWD_LENGTH = 4096;
const MAX_HOOK_MESSAGE_LENGTH = 512;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\\$/;
const WS_SUBPROTOCOL = 'land.v1';
const WS_TOKEN_PREFIX = 'land-token.';
const HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_HOOK_SESSIONS = 64;
const MAX_COMPLETED_TASKS = 1_000_000;
const BINARY_DOC_EXT_RE = /\.(docx|pdf|epub|xlsx)$/i;
const MAX_PRECONVERT_ATTACHMENTS = 16;
const FAKE_SCAN_CANDIDATES: readonly ScanCandidate[] = [
  { executor: 'claude', path: '/usr/local/bin/claude', source: 'demo', works: true, version: '2.0.0' },
  { executor: 'codex', path: '/usr/local/bin/codex', source: 'demo', works: true, version: '2.0.0' },
  { executor: 'antigravity', path: '/usr/local/bin/agy', source: 'demo', works: true, version: '2.0.0' },
  { executor: 'gemini', path: '/usr/local/bin/gemini', source: 'demo', works: true, version: '2.0.0' },
  { executor: 'ollama', path: 'http://127.0.0.1:11434', source: 'demo', works: true, version: '0.6.0' },
  { executor: 'devin', path: '/usr/local/bin/devin', source: 'demo', works: true, version: '2.1.0' },
];
const DEMO_ROOT = '/workspace';
const DEMO_WORKSPACE_ROOT = resolve(tmpdir(), 'land-demo-workspaces');
const DEMO_FOLDER_TREE: Readonly<Record<string, readonly string[]>> = {
  '/workspace': ['/workspace/atlas-web', '/workspace/northwind-cli'],
  '/workspace/atlas-web': ['/workspace/atlas-web/src', '/workspace/atlas-web/docs', '/workspace/atlas-web/tests'],
  '/workspace/northwind-cli': ['/workspace/northwind-cli/src', '/workspace/northwind-cli/tests'],
};
const DEMO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const DIST_ROOT = resolve(fileURLToPath(new URL('../../office/dist', import.meta.url)));
const DIST_INDEX = join(DIST_ROOT, 'index.html');
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Некорректный порт ${name}: «${trimmed}». Укажите целое число от 1 до 65535.`);
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Некорректный порт ${name}: «${trimmed}». Укажите целое число от 1 до 65535.`);
  }
  return value;
}

const args = process.argv.slice(2);
const port = parsePort(process.env.LAND_PORT, DAEMON_PORT, 'LAND_PORT');
const officePort = parsePort(process.env.LAND_OFFICE_PORT, DEFAULT_OFFICE_PORT, 'LAND_OFFICE_PORT');
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${port}`,
  `localhost:${port}`,
  `[::1]:${port}`,
]);
const OWN_ORIGINS = new Set([
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
  `http://[::1]:${port}`,
]);
const APP_CSP = `default-src 'self'; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'`;
const hasDist = (): boolean => existsSync(DIST_INDEX);
process.on('unhandledRejection', (reason) => {
  console.warn('[land] unhandledRejection:', maskSecrets(reason instanceof Error ? reason.message : String(reason)));
});

const store = new Store();

// --fake-agents: tasks go to the fake CLIs from test/fakes and nothing is saved, for working on the UI without models.
const fake = args.includes('--fake-agents');
if (args.includes('--demo')) startDemo(store);
const dns = new DnsService(fake ? { backend: new FakeDnsBackend(), file: null } : { file: join(LAND_HOME, 'dns-backups.json') });
if (fake) process.env.FAKE_DELAY_MS ??= '6000';
const settings = new SettingsService(fake ? null : LAND_HOME);
const getSettings = () => settings.get();
const isShieldEnabled = (): boolean => {
  const s = getSettings();
  return Boolean(s.mcp.enabled['agentic-shield'] && s.security.shieldEnabled);
};
const quota = new QuotaService({
  file: fake ? null : join(LAND_HOME, 'usage.json'),
  settings: getSettings,
  demo: fake,
  onChange: (quotas) => broadcast({ type: 'quotas', quotas }),
});
if (!args.includes('--no-real') && !fake) {
  new ClaudeAdapter(store).start();
  new CodexAdapter(store, { onQuota: (windows) => quota.recordCliWindows('codex', windows) }).start();
  new AntigravityAdapter(store).start();
}
let catalogRef: ModelCatalogService | undefined;
const executors = fake ? fakeExecutors() : providerExecutors(getSettings, {
  catalogNote: () => catalogRef?.get().notes.antigravity,
});
const MCP_RUNTIME_DIR = join(LAND_HOME, 'mcp-runtime');
const catalog = new ModelCatalogService(fake ? {
  modelsOverride: FAKE_CATALOG_MODELS,
} : {
  antigravityCommand: () => executors.find((cli) => cli.id === 'antigravity')?.command(),
  ollamaBaseUrl: () => getSettings().providers.ollama?.baseUrl || undefined,
});
catalogRef = catalog;
const agents = new AgentService(catalog, fake ? null : join(LAND_HOME, 'agents.json'));
const mcp = new McpService(MCP_RUNTIME_DIR, getSettings, () => broadcast({ type: 'mcp', mcp: mcp.status() }));
const doctor = new DoctorService(LAND_HOME, executors, catalog, mcp, {
  daemonPort: port,
  officePort,
  ...(fake ? { syntheticPaths: true } : {}),
});
doctor.activeProcesses = () => board.activeCount();
const session = new SessionToken();
const supervisor = new ProcessSupervisor();
supervisor.bind();
const board = new TaskBoard(store, {
  executors,
  file: fake ? null : join(LAND_HOME, 'tasks.json'),
  catalog,
  settings: getSettings,
  quota,
  supervisor,
  convertAttachment: (path) => mcp.convert(path),
  onTaskDone: () => {
    try {
      const next = Math.min(MAX_COMPLETED_TASKS, (getSettings().general.completedTasksCount ?? 0) + 1);
      settings.update({ general: { completedTasksCount: next } });
      void settingsMessageAsync(false).then(broadcast).catch(() => {});
    } catch (error) {
      console.warn(`[land] Не удалось обновить счётчик выполненных задач: ${maskSecrets((error as Error).message)}`);
    }
  },
  onStreamStatus: (taskId, status) => broadcast({ type: 'task:stream:status', taskId, status }),
  mcpConfig: (executor, rawCwd, agentMcp) => {
    const trimmedCwd = typeof rawCwd === 'string' ? rawCwd.trim() : '';
    if (fake || !trimmedCwd || !isAbsolute(trimmedCwd) || isForbiddenPath(trimmedCwd)) {
      return undefined;
    }
    return buildMcpLaunchConfig(executor, trimmedCwd, MCP_RUNTIME_DIR, getSettings(), agentMcp);
  },
});
const team = createTeamCoordinator(
  board,
  (message) => broadcast({ type: 'error', message: maskSecrets(message) }),
  (task, recipient) => {
    if (task.agentId) store.log(task.agentId, { at: Date.now(), kind: 'system', text: `Передаёт ответ коллеге ${recipient}` });
  },
  { onCollab: (collab) => broadcast({ type: 'collab', collab }), file: fake ? null : join(LAND_HOME, 'teams.json') },
);
const runner = createTeamRunner(board, {
  file: fake ? null : join(LAND_HOME, 'team-runs.json'),
  agents: () => agents.list(),
  settings: getSettings,
  quota,
  artifactsDir: () => getSettings().teams.artifactsDir || undefined,
  onRun: (run) => broadcast({ type: 'team:updated', run: toDisplayRun(run) }),
  presetStore: { list: () => settings.listPresets(), replace: (list) => settings.replacePresets(list) },
  onStage: (run, step, stage) => {
    // The bubble over the active character: the stage of its team step.
    const task = step.taskId ? board.list().find((t) => t.id === step.taskId) : undefined;
    if (task?.agentId) store.log(task.agentId, { at: Date.now(), kind: 'system', text: `Команда · шаг «${step.title}»: ${stage}` });
    // The step's chat is named after the team and the step, not after the envelope's first line.
    if (step.taskId) {
      const index = run.steps.findIndex((s) => s.taskId === step.taskId) + 1;
      try {
        const rawTitle = `Команда · шаг ${index} «${step.title}»: ${run.prompt.replace(/\s+/g, ' ').slice(0, 80)}`.slice(0, 200);
        const title = isShieldEnabled() ? maskSecrets(rawTitle).slice(0, 200) : rawTitle;
        settings.setMeta({ id: step.taskId, title });
        broadcast({ type: 'conversations.meta', meta: settings.meta() });
      } catch { /* a title is cosmetic */ }
    }
  },
});
const teamsMessage = (): Extract<ServerMessage, { type: 'teams' }> => ({
  type: 'teams',
  runs: fake ? runner.list().map(toDisplayRun) : runner.list(),
  presets: runner.presets(),
});
const boardMessage = (refresh = false): Extract<ServerMessage, { type: 'board' }> => ({
  type: 'board',
  config: board.config(refresh),
  tasks: fake ? board.list().map(toDisplayTask) : board.list(),
});
const updates = new UpdatesService((state) => broadcast({ type: 'updates', state }),
  () => !dns.changing && !board.list().some((t) => ['starting', 'running', 'cancelling'].includes(t.status)) && !team.list().some((t) => ['running', 'stopping'].includes(t.status)) && !runner.list().some((t) => ['running', 'stopping', 'awaiting_approval'].includes(t.status)), { fake });
process.on('message', (message: unknown) => {
  const m = record(message);
  const patch = record(m?.patch);
  if (m?.type === 'office.update.status' && patch) updates.set(patch as Parameters<UpdatesService['set']>[0]);
});

function allowedHost(host: string | undefined): boolean {
  return typeof host === 'string' && ALLOWED_HOSTS.has(host);
}

/**
 * Transcripts are private. The daemon only listens on loopback, but a web page
 * open in the browser could still reach it, so browser requests must come from
 * a local origin (the office client). Hooks and curl send no Origin header.
 */
function parseAllowedExtraOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.hostname.includes('*')) return null;
  if (trimmed.toLowerCase() !== parsed.origin) return null;
  return parsed.origin;
}

function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const allowed = new Set<string>([
    `http://127.0.0.1:${officePort}`,
    `http://localhost:${officePort}`,
    `http://[::1]:${officePort}`,
    ...OWN_ORIGINS,
  ]);
  const extra = process.env.LAND_ALLOWED_ORIGINS;
  if (extra) {
    for (const entry of extra.split(',')) {
      const parsed = parseAllowedExtraOrigin(entry);
      if (parsed) allowed.add(parsed);
    }
  }
  return allowed.has(origin);
}

function isTokenRequestAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : undefined;
  return secFetchSite !== 'cross-site'
    && req.headers['x-land-client'] === '1'
    && (Boolean(origin) || secFetchSite === 'same-origin');
}

function extractRequestToken(req: IncomingMessage, url: URL): string | null {
  if (url.searchParams.has('token')) return url.searchParams.get('token');
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    return bearer || null;
  }
  return null;
}

function extractWsToken(req: IncomingMessage): string | null {
  const url = requestUrl(req.url);
  if (url?.searchParams.has('token')) return url.searchParams.get('token');
  const rawHeader = req.headers['sec-websocket-protocol'];
  if (typeof rawHeader !== 'string') return null;
  for (const entry of rawHeader.split(',')) {
    const protocol = entry.trim();
    if (protocol.startsWith(WS_TOKEN_PREFIX)) {
      const token = protocol.slice(WS_TOKEN_PREFIX.length);
      if (token) return token;
    }
  }
  return null;
}

function isReservedPath(pathname: string): boolean {
  return pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/token'
    || pathname === '/health'
    || pathname === '/hook'
    || pathname === '/ws'
    || pathname.startsWith('/ws/');
}

function normalizeDemoPath(raw: string): string | null {
  if (raw.includes('\0')) return null;
  const trimmed = raw.trim();
  if (!trimmed) return DEMO_ROOT;
  const slashPath = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
  const stripped = slashPath.length > 1 ? slashPath.replace(/\/+$/, '') : slashPath;
  if (stripped === '/' || stripped === DEMO_ROOT) return DEMO_ROOT;
  if (!stripped.startsWith(`${DEMO_ROOT}/`)) return DEMO_ROOT;
  const segments = stripped.slice(DEMO_ROOT.length + 1).split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || !DEMO_SEGMENT_RE.test(seg))) {
    return null;
  }
  return `${DEMO_ROOT}/${segments.join('/')}`;
}

function listSyntheticFolders(rawPath: unknown): { path: string; parent?: string; folders: string[] } {
  if (rawPath !== undefined && typeof rawPath !== 'string') {
    throw new Error('Укажите полный путь');
  }
  const normalized = normalizeDemoPath(rawPath ?? '');
  if (!normalized) {
    throw new Error('Укажите полный путь');
  }
  if (normalized === DEMO_ROOT) {
    return { path: DEMO_ROOT, parent: undefined, folders: [...DEMO_FOLDER_TREE[DEMO_ROOT]] };
  }
  const parent = normalized.slice(0, normalized.lastIndexOf('/')) || DEMO_ROOT;
  const children = Object.hasOwn(DEMO_FOLDER_TREE, normalized) ? DEMO_FOLDER_TREE[normalized] : [];
  return { path: normalized, parent, folders: [...children] };
}

function mapDemoCwdIfSynthetic(rawCwd: unknown): string {
  if (typeof rawCwd !== 'string' || rawCwd.includes('\0')) {
    throw new Error('В демо-режиме укажите папку внутри /workspace');
  }
  const trimmed = rawCwd.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    throw new Error('В демо-режиме доступны только папки внутри /workspace');
  }
  const slashPath = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
  const stripped = slashPath.length > 1 ? slashPath.replace(/\/+$/, '') : slashPath;
  if (stripped !== DEMO_ROOT && !stripped.startsWith(`${DEMO_ROOT}/`)) {
    throw new Error('В демо-режиме доступны только папки внутри /workspace');
  }
  const normalized = normalizeDemoPath(stripped);
  if (!normalized) {
    throw new Error('В демо-режиме укажите корректную папку внутри /workspace');
  }
  const relSegments = normalized === DEMO_ROOT ? [] : normalized.slice(DEMO_ROOT.length + 1).split('/');
  const candidate = resolve(DEMO_WORKSPACE_ROOT, ...relSegments);
  const safePath = sanitizeWorkspacePath(candidate, DEMO_WORKSPACE_ROOT);
  mkdirSync(safePath, { recursive: true });
  return safePath;
}

function toDisplayDemoCwd(realCwd: string): string {
  const rel = relative(DEMO_WORKSPACE_ROOT, realCwd);
  if (!rel) return DEMO_ROOT;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return realCwd;
  return `${DEMO_ROOT}/${rel.split(sep).join('/')}`;
}

function toDisplayTask<T extends { cwd: string }>(task: T): T {
  if (!fake) return task;
  const cwd = toDisplayDemoCwd(task.cwd);
  return cwd === task.cwd ? task : { ...task, cwd };
}

function toDisplayRun<T extends { cwd: string }>(run: T): T {
  if (!fake) return run;
  const cwd = toDisplayDemoCwd(run.cwd);
  return cwd === run.cwd ? run : { ...run, cwd };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveDistFile(pathname: string): { filePath: string; isAsset: boolean; isIndex: boolean } | 'bad-request' | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return 'bad-request';
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return 'bad-request';
  const stripped = decoded.replace(/^\/+/, '');
  let canonRoot: string;
  let canonIndex: string;
  try {
    canonRoot = realpathSync(DIST_ROOT);
    canonIndex = realpathSync(DIST_INDEX);
  } catch {
    return undefined;
  }
  if (!stripped) return { filePath: canonIndex, isAsset: false, isIndex: true };

  const isAsset = stripped.startsWith('assets/');
  const candidate = resolve(canonRoot, stripped);
  if (!isInsideRoot(canonRoot, candidate)) return 'bad-request';

  try {
    const stat = statSync(candidate);
    if (stat.isFile()) {
      const realCandidate = realpathSync(candidate);
      if (!isInsideRoot(canonRoot, realCandidate)) return 'bad-request';
      return { filePath: realCandidate, isAsset, isIndex: realCandidate === canonIndex };
    }
  } catch {
    // Missing path falls through to SPA fallback decision below.
  }
  if (isAsset || extname(stripped) !== '') return undefined;
  return { filePath: canonIndex, isAsset: false, isIndex: true };
}

function serveStaticFile(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const resolved = resolveDistFile(pathname);
  if (resolved === 'bad-request') { res.writeHead(400).end(); return; }
  if (!resolved) { res.writeHead(404).end(); return; }
  let size: number;
  try {
    size = statSync(resolved.filePath).size;
  } catch {
    res.writeHead(404).end();
    return;
  }
  const contentType = MIME_TYPES[extname(resolved.filePath).toLowerCase()] ?? 'application/octet-stream';
  const cacheControl = resolved.isAsset && !resolved.isIndex
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  res.setHeader('Content-Security-Policy', APP_CSP);
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': size,
    'cache-control': cacheControl,
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(resolved.filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  });
  stream.pipe(res);
}

const server = createServer((req, res) => {
  // API responses stay locked down; static frontend responses switch to APP_CSP only when serving dist files.
  res.setHeader('Content-Security-Policy', API_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  if (!allowedHost(req.headers.host) || !allowedOrigin(req.headers.origin)) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === 'OPTIONS') {
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Land-Client, Authorization');
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.setHeader('Vary', 'Origin');
    }
    res.writeHead(204).end();
    return;
  }
  const url = requestUrl(req.url);
  if (!url) { res.writeHead(400).end(); return; }
  if (req.headers.origin) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
  }
  if ((req.method === 'POST' && url.pathname === '/api/token') || (req.method === 'GET' && url.pathname === '/token')) {
    if (!isTokenRequestAllowed(req)) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ token: session.current() }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/hook') {
    if (fake) {
      req.resume();
      res.writeHead(204).end();
      return;
    }
    let bodyBytes = 0;
    const chunks: Buffer[] = [];
    req.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.on('error', () => {});
    req.on('data', (chunk: Buffer | string) => {
      if (res.headersSent || res.writableEnded) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      bodyBytes += Buffer.byteLength(buf);
      if (bodyBytes > MAX_HOOK_BODY_BYTES) {
        if (res.headersSent || res.writableEnded) return;
        chunks.length = 0;
        req.pause();
        res.writeHead(413, { connection: 'close' }).end(() => {
          if (!req.destroyed) req.destroy();
        });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (res.headersSent || res.writableEnded) return;
      try {
        onClaudeHook(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        // Hooks must never fail the agent; ignore bad payloads.
      }
      res.writeHead(204).end();
    });
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ version: updates.state.current, pid: process.pid }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
    if (!session.matches(extractRequestToken(req, url))) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
      host: req.headers.host,
      origin: req.headers.origin ?? null,
      port,
      platform: process.platform,
      node: process.version,
      sameOrigin: hasDist(),
      uptimeSec: Math.round(process.uptime()),
    }));
    return;
  }
  // Requests carrying a token, Authorization header, or foreign dev Origin belong to the authenticated JSON API.
  if (
    (req.method === 'GET' || req.method === 'HEAD')
    && !isReservedPath(url.pathname)
    && !url.searchParams.has('token')
    && !req.headers.authorization
    && (!req.headers.origin || OWN_ORIGINS.has(req.headers.origin))
    && hasDist()
  ) {
    serveStaticFile(req, res, url.pathname);
    return;
  }
  if (!session.matches(extractRequestToken(req, url))) { res.writeHead(401).end(); return; }
  if (url.pathname !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(store.snapshot()));
});

const hookSessions = new Set<string>();
store.on('message', (msg) => {
  if (msg.type === 'remove') hookSessions.delete(msg.id);
});

/**
 * Optional Claude Code hooks (see README) give instant signals the transcript
 * cannot: above all `Notification`, sent when Claude needs a permission or an answer.
 */
function onClaudeHook(input: unknown): void {
  const h = record(input);
  const id = h?.session_id;
  if (!h || typeof id !== 'string' || !/^[a-z\d:_-]{1,128}$/i.test(id)) return;
  const now = Date.now();
  // Only notifications that ask the user for something change the office; ignoring the
  // rest before creating the agent keeps informational hooks from spawning anyone.
  const event = typeof h.hook_event_name === 'string' ? h.hook_event_name : '';
  if (event === 'Notification' && !needsUser(h)) return;
  if (!store.has(id)) {
    if (hookSessions.size >= MAX_HOOK_SESSIONS) return;
    hookSessions.add(id);
    const rawCwd = typeof h.cwd === 'string' ? h.cwd.slice(0, MAX_HOOK_CWD_LENGTH) : '';
    const cwd = rawCwd ? maskSecrets(rawCwd) : '';
    store.update(id, { source: 'claude', cwd, project: cwd ? basename(cwd) : '' }, now);
  }
  switch (event) {
    case 'Notification': {
      const message = typeof h.message === 'string' && h.message.trim()
        ? maskSecrets(h.message.slice(0, MAX_HOOK_MESSAGE_LENGTH))
        : 'Ждёт вас';
      store.waiting(id, message, now);
      break;
    }
    case 'UserPromptSubmit':
      store.newTurn(id, 'Читает задачу', now);
      break;
    case 'PreToolUse': {
      const tool = typeof h.tool_name === 'string' ? h.tool_name : 'tool';
      const { activity, detail, test } = describeTool(tool, record(h.tool_input) ?? {});
      store.tool(id, tool, activity, detail, now, test);
      break;
    }
    case 'PostToolUse':
      store.toolDone(id, now);
      break;
    case 'PostToolUseFailure':
      store.toolDone(id, now, false);
      break;
    case 'Stop':
      store.turnEnd(id, now);
      break;
  }
}

function handleServerError(error: NodeJS.ErrnoException): void {
  if (error.code === 'EADDRINUSE') {
    console.error(`[land] Порт ${port} уже занят. Закройте другой экземпляр land-daemon или задайте LAND_PORT.`);
  } else {
    console.error(`[land] Ошибка HTTP-сервера: ${maskSecrets(error.message)}`);
  }
  process.exit(1);
}

server.on('error', handleServerError);

const wss = new WebSocketServer({
  server,
  maxPayload: 8 * 1024 * 1024,
  handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
  verifyClient: ({ origin, req }, done) => {
    if (!allowedHost(req.headers.host) || !origin || !allowedOrigin(origin)) return done(false, 403);
    const url = requestUrl(req.url);
    if (!url) return done(false, 400);
    if (url.pathname !== '/' && url.pathname !== '/ws') return done(false, 404);
    if (!session.matches(extractWsToken(req))) return done(false, 401);
    done(true);
  },
});
const clients = new Set<WebSocket>();
const aliveSockets = new WeakMap<WebSocket, boolean>();
const heartbeatTimer = setInterval(() => {
  for (const ws of clients) {
    if (!aliveSockets.get(ws)) {
      clients.delete(ws);
      ws.terminate();
      continue;
    }
    aliveSockets.set(ws, false);
    if (ws.readyState === ws.OPEN) ws.ping(undefined, undefined, () => {});
  }
}, HEARTBEAT_INTERVAL_MS).unref();
wss.on('close', () => clearInterval(heartbeatTimer));
wss.on('error', (error: NodeJS.ErrnoException) => {
  console.error(`[land] Ошибка WebSocket-сервера: ${maskSecrets(error.message)}`);
});

const send = (ws: WebSocket, msg: ServerMessage): void => {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Socket may have closed between readyState check and send.
  }
};
const broadcast = (msg: ServerMessage): void => {
  if (!clients.size) return;
  const data = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    try {
      ws.send(data);
    } catch {
      // Socket may have closed mid-iteration.
    }
  }
};
const reportCreatedTask = (ws: WebSocket, task: ReturnType<TaskBoard['create']>, requestId?: string): void => {
  if (task.status === 'failed') {
    if (requestId) send(ws, { type: 'task.rejected', requestId, message: maskSecrets(task.result ?? 'Не удалось запустить задачу') });
  } else {
    broadcast({ type: 'task', task: toDisplayTask({ ...task }) });
    if (requestId) send(ws, { type: 'task.accepted', requestId });
  }
  broadcast(boardMessage());
};

let scanning: Promise<ScanCandidate[]> | undefined;

type DoctorWithAsyncProviders = DoctorService & {
  providersAsync?: (refresh?: boolean) => Promise<ProviderInfo[]>;
};

async function loadProviders(refresh = false): Promise<ProviderInfo[]> {
  const asyncDoctor = doctor as DoctorWithAsyncProviders;
  try {
    const list = typeof asyncDoctor.providersAsync === 'function'
      ? await asyncDoctor.providersAsync(refresh)
      : doctor.providers(refresh);
    for (const p of list) {
      if (p.authMode) quota.setProviderAuthMode(p.executor, p.authMode);
    }
    return list;
  } catch (error) {
    console.warn(`[land] Не удалось обновить список провайдеров: ${maskSecrets((error as Error).message)}`);
    return doctor.providers(false);
  }
}

async function preconvertTaskAttachments(rawTask: unknown): Promise<Map<string, string>> {
  const preconverted = new Map<string, string>();
  const task = record(rawTask);
  if (!task || fake || !getSettings().mcp.enabled.markitdown) return preconverted;
  const rawAttachments = task.attachments;
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0 || rawAttachments.length > MAX_PRECONVERT_ATTACHMENTS) {
    return preconverted;
  }
  const cwd = typeof task.cwd === 'string' ? task.cwd.trim() : '';
  if (!cwd || !isAbsolute(cwd) || isForbiddenPath(cwd)) return preconverted;
  const seen = new Set<string>();
  for (const item of rawAttachments) {
    if (typeof item !== 'string') continue;
    let resolvedPath: string;
    try {
      resolvedPath = attachmentPath(cwd, item);
    } catch {
      continue;
    }
    if (seen.has(resolvedPath)) continue;
    seen.add(resolvedPath);
    if (!BINARY_DOC_EXT_RE.test(resolvedPath)) continue;
    preconverted.set(resolvedPath, await mcp.convertAsync(resolvedPath));
  }
  return preconverted;
}

const settingsMessage = (refresh = false): ServerMessage => ({
  type: 'settings', settings: getSettings(), providers: doctor.providers(refresh), mcp: mcp.status(),
});

const settingsMessageAsync = async (refresh = false): Promise<ServerMessage> => ({
  type: 'settings', settings: getSettings(), providers: await loadProviders(refresh), mcp: mcp.status(),
});

function publishModels(): void {
  board.invalidateConfig();
  broadcast({ type: 'models:updated', catalog: catalog.get() });
  broadcast(boardMessage());
}

async function refreshModels(refresh = false): Promise<void> {
  if (refresh) for (const executor of executors) executor.refresh?.();
  await catalog.rescan(refresh);
  publishModels();
}

wss.on('connection', (ws) => {
  clients.add(ws);
  aliveSockets.set(ws, true);
  ws.on('pong', () => { aliveSockets.set(ws, true); });
  send(ws, store.snapshot());
  send(ws, boardMessage());
  send(ws, { type: 'collabs', collabs: team.list() });
  send(ws, teamsMessage());
  send(ws, { type: 'updates', state: updates.state });
  send(ws, { type: 'models:updated', catalog: catalog.get() });
  send(ws, { type: 'agents', agents: agents.list() });
  send(ws, { type: 'quotas', quotas: quota.snapshots() });
  send(ws, settingsMessage(false));
  void settingsMessageAsync(false).then((m) => { if (ws.readyState === ws.OPEN) send(ws, m); }).catch(() => {});
  send(ws, { type: 'conversations.meta', meta: settings.meta() });
  ws.on('message', async (raw) => {
    if (ws.readyState !== ws.OPEN) return;
    // Only the office client (an allowed origin, see verifyClient) can start tasks.
    let msg: ClientMessage;
    try {
      msg = JSON.parse(String(raw));
      if (!record(msg) || typeof msg.type !== 'string') throw new Error('Некорректное сообщение');
    } catch {
      return send(ws, { type: 'error', message: 'Некорректное сообщение' });
    }
    const reqId = 'requestId' in msg && typeof msg.requestId === 'string' && msg.requestId.length <= MAX_REQUEST_ID_LENGTH
      ? msg.requestId
      : undefined;
    const ack = (message?: string) => { if (reqId) send(ws, { type: 'ack', requestId: reqId, ok: true, message }); };
    try {
      if (msg.type === 'ping') {
        send(ws, { type: 'pong', ts: typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : Date.now() });
        return;
      }
      if (updates.busy && ['task.create', 'task.reply', 'team.create', 'team.start', 'team.resume', 'team.approve'].includes(msg.type)) throw new Error('Офис обновляется. Дождитесь завершения');
      if (msg.type === 'models.rescan') await refreshModels();
      else if (msg.type === 'agents.save' || msg.type === 'agents.import' || msg.type === 'agents.duplicate' || msg.type === 'agents.delete') {
        if (msg.type === 'agents.save') agents.save(msg.agent);
        else if (msg.type === 'agents.import') agents.importProfile(msg.agent);
        else if (msg.type === 'agents.duplicate') {
          if (typeof msg.id !== 'string' || !msg.id.trim()) throw new Error('Некорректный идентификатор агента');
          agents.duplicate(msg.id);
        } else {
          if (typeof msg.id !== 'string' || !msg.id.trim()) throw new Error('Некорректный идентификатор агента');
          agents.delete(msg.id);
        }
        broadcast({ type: 'agents', agents: agents.list() });
        ack();
      } else if (msg.type === 'onboarding.complete') {
        settings.update({ general: { onboardingDone: true } });
        broadcast(await settingsMessageAsync(false));
        ack();
      } else if (msg.type === 'task.result.get') {
        if (!reqId) throw new Error('Не указан идентификатор запроса');
        if (typeof msg.taskId !== 'string' || !msg.taskId.trim()) {
          send(ws, { type: 'task:result', requestId: reqId, taskId: String(msg.taskId ?? ''), error: 'Не указан идентификатор задачи' });
        } else {
          const task = board.get(msg.taskId);
          if (!task) send(ws, { type: 'task:result', requestId: reqId, taskId: msg.taskId, error: 'Задача не найдена' });
          else send(ws, { type: 'task:result', requestId: reqId, taskId: msg.taskId, text: board.fullResult(msg.taskId) ?? task.result ?? '' });
        }
      } else if (msg.type === 'settings.update') {
        const before = getSettings().providers;
        settings.update(msg.patch);
        const changed = JSON.stringify(before) !== JSON.stringify(getSettings().providers);
        if (changed) await refreshModels(true);
        broadcast(await settingsMessageAsync(changed));
        ack();
      } else if (msg.type === 'mcp.install') {
        await mcp.install(msg.id);
        broadcast(await settingsMessageAsync(false));
        ack();
      } else if (msg.type === 'conversation.meta') {
        const meta = record(msg.meta) && typeof msg.meta.title === 'string' && isShieldEnabled()
          ? { ...msg.meta, title: maskSecrets(msg.meta.title) }
          : msg.meta;
        settings.setMeta(meta);
        broadcast({ type: 'conversations.meta', meta: settings.meta() });
      } else if (msg.type === 'doctor.run' || msg.type === 'doctor.fix') {
        if (msg.type === 'doctor.fix') {
          await doctor.fix(msg.id);
          if (msg.id === 'models') publishModels();
          broadcast(await settingsMessageAsync(true));
        }
        send(ws, { type: 'doctor', checks: await doctor.run(), at: Date.now() });
      } else if (msg.type === 'providers.scan') {
        // Clicks during a scan share it instead of starting more probes.
        const candidates = fake
          ? FAKE_SCAN_CANDIDATES.map((candidate) => ({ ...candidate }))
          : await (scanning ??= scanAgents().finally(() => { scanning = undefined; }));
        const providers = await loadProviders(true);
        const broken = providers.filter((p) => !p.available).map((p) => p.executor);
        const picked = msg.apply ? pickOverrides(candidates, broken) : {};
        const applied = Object.keys(picked) as Executor[];
        if (applied.length) {
          settings.update({ providers: Object.fromEntries(applied.map((id) => [id, { pathOverride: picked[id] }])) });
          await refreshModels(true);
          broadcast(await settingsMessageAsync(true));
        } else {
          broadcast({ type: 'settings', settings: getSettings(), providers, mcp: mcp.status() });
        }
        broadcast({ type: 'providers.scan', candidates, applied, at: Date.now() });
      } else if (msg.type === 'backup.export') {
        if (!reqId) throw new Error('Не указан идентификатор запроса');
        const teams = teamsMessage();
        send(ws, { type: 'backup', requestId: reqId, backup: settings.exportBackup(agents, teams.presets.filter((preset) => !preset.builtin)) });
      } else if (msg.type === 'backup.import') {
        if (!reqId) throw new Error('Не указан идентификатор запроса');
        const ignoredOverrides = settings.importBackup(msg.backup, agents);
        broadcast(await settingsMessageAsync(false));
        broadcast(teamsMessage());
        broadcast({ type: 'agents', agents: agents.list() });
        broadcast({ type: 'conversations.meta', meta: settings.meta() });
        ack(ignoredOverrides ? 'Импорт завершён. Локальные пути к CLI сохранены' : undefined);
      } else if (msg.type === 'token.rotate') {
        session.rotate();
        ack('Сессионный токен обновлён');
        for (const client of clients) client.close(4001, 'Session token rotated');
      } else if (msg.type === 'cache.clear') {
        await refreshModels(true);
        broadcast(await settingsMessageAsync(true));
        ack('Кеш CLI и моделей обновлён');
      } else if (msg.type === 'updates.check') await updates.check();
      else if (msg.type === 'updates.install') await updates.install(msg.version, msg.sha);
      else if (msg.type === 'dns.read' || msg.type === 'dns.test' || msg.type === 'dns.apply' || msg.type === 'dns.restore') {
        if (typeof msg.requestId !== 'string' || msg.requestId.length > 100) throw new Error('Некорректный запрос DNS');
        try {
          if (updates.busy && (msg.type === 'dns.apply' || msg.type === 'dns.restore')) throw new Error('Офис обновляется. Дождитесь завершения');
          if (msg.type === 'dns.apply' && !msg.settings) throw new Error('Не заданы новые настройки DNS');
          if (msg.type === 'dns.test') send(ws, { type: 'dns.result', requestId: msg.requestId, probes: await dns.test(msg.servers) });
          else {
            const state = msg.type === 'dns.read' ? await dns.state() : await dns.change(msg.adapterId, msg.revision, msg.type === 'dns.apply' ? msg.settings : undefined);
            send(ws, { type: 'dns.result', requestId: msg.requestId, state, message: msg.type === 'dns.apply' ? 'DNS применены и проверены' : msg.type === 'dns.restore' ? 'Прежние настройки DNS восстановлены' : undefined });
          }
        } catch (e) { send(ws, { type: 'dns.result', requestId: msg.requestId, error: maskSecrets((e as Error).message) }); }
      } else if (msg.type === 'board.refresh') {
        send(ws, boardMessage(true));
      } else if (msg.type === 'folders.list') {
        if (typeof msg.requestId !== 'string' || !msg.requestId || msg.requestId.length > MAX_REQUEST_ID_LENGTH) {
          throw new Error('Некорректный идентификатор запроса');
        }
        try {
          if (msg.path !== undefined && (typeof msg.path !== 'string' || msg.path.includes('\0') || msg.path.length > MAX_FOLDER_PATH_LENGTH || isUncOrDevicePath(msg.path))) {
            throw new Error('Укажите полный путь');
          }
          if (fake) {
            const result = listSyntheticFolders(msg.path);
            send(ws, { type: 'folders', requestId: msg.requestId, ...result });
          } else {
            if (msg.path !== undefined && !isAbsolute(msg.path)) throw new Error('Укажите полный путь');
            const path = resolve(msg.path ?? homedir());
            if (isUncOrDevicePath(path)) throw new Error('Доступ к папке запрещён');
            const isWinDriveRoot = process.platform === 'win32' && WIN_DRIVE_ROOT_RE.test(path);
            if (!isWinDriveRoot && isForbiddenPath(path)) throw new Error('Доступ к папке запрещён');
            const folders = readdirSync(path, { withFileTypes: true }).filter((entry) => {
              const fullPath = join(path, entry.name);
              if (entry.isDirectory()) return !isForbiddenPath(fullPath);
              if (!entry.isSymbolicLink()) return false;
              try { return statSync(fullPath).isDirectory() && !isForbiddenPath(fullPath); } catch { return false; }
            }).map((entry) => join(path, entry.name)).sort((a, b) => a.localeCompare(b));
            const parent = dirname(path);
            send(ws, { type: 'folders', requestId: msg.requestId, path, parent: parent === path ? undefined : parent, folders });
          }
        } catch {
          send(ws, { type: 'folders', requestId: msg.requestId, error: 'Не удалось открыть папку. Проверьте путь и права доступа.' });
        }
      } else if (msg.type === 'task.create') {
        if (!record(msg.task)) throw new Error('Некорректная задача');
        const taskInput = fake
          ? { ...msg.task, cwd: mapDemoCwdIfSynthetic(msg.task.cwd) }
          : msg.task;
        const preconverted = await preconvertTaskAttachments(taskInput);
        reportCreatedTask(
          ws,
          board.create(taskInput, undefined, preconverted.size ? { preconvertedAttachments: preconverted } : undefined),
          reqId,
        );
      } else if (msg.type === 'team.create') {
        if (!record(msg.task)) throw new Error('Некорректная задача');
        const taskInput = fake
          ? { ...msg.task, cwd: mapDemoCwdIfSynthetic(msg.task.cwd) }
          : msg.task;
        team.startTeam(taskInput, msg.colleague, msg.planner);
        if (reqId) send(ws, { type: 'task.accepted', requestId: reqId });
        broadcast(boardMessage());
      } else if (msg.type === 'task.reply') {
        if (typeof msg.taskId !== 'string' || !msg.taskId.trim()) throw new Error('Некорректный идентификатор задачи');
        if (typeof msg.prompt !== 'string') throw new Error('Некорректный текст сообщения');
        reportCreatedTask(ws, board.reply(msg.taskId, { prompt: msg.prompt, access: msg.access, model: msg.model, effort: msg.effort }), reqId);
      } else if (msg.type === 'artifact.save') {
        if (!reqId || typeof msg.path !== 'string' || !msg.path.trim() || msg.path.length > 400) throw new Error('Некорректный путь артефакта');
        if (isUncOrDevicePath(msg.path)) throw new Error('Сетевые и системные пути устройств запрещены');
        if (typeof msg.taskId !== 'string' || !msg.taskId.trim() || msg.taskId.length > MAX_TASK_ID_LENGTH) throw new Error('Некорректный идентификатор задачи');
        if (msg.format !== undefined && msg.format !== 'md' && msg.format !== 'txt') throw new Error('Некорректный формат артефакта');
        const task = board.get(msg.taskId);
        if (!task) throw new Error('Задача не найдена');
        const path = sanitizeWorkspacePath(resolve(task.cwd, msg.path), task.cwd);
        const relBefore = relative(task.cwd, path);
        if (!relBefore || relBefore === '.' || relBefore.split(sep).some((seg) => seg.toLowerCase() === '.git')) {
          throw new Error('Некорректный путь артефакта');
        }
        const text = board.fullResult(task.id) ?? task.result ?? '';
        await mkdir(dirname(path), { recursive: true });
        const realRoot = realpathSync(task.cwd);
        const realParent = realpathSync(dirname(path));
        const verifiedPath = sanitizeWorkspacePath(join(realParent, basename(path)), realRoot);
        const relAfter = relative(realRoot, verifiedPath);
        if (!relAfter || relAfter === '.' || relAfter.split(sep).some((seg) => seg.toLowerCase() === '.git')) {
          throw new Error('Некорректный путь артефакта');
        }
        await writeFile(verifiedPath, msg.format === 'txt' ? text.replace(/```[a-z]*\n?/gi, '') : text, 'utf8');
        const displayPath = fake ? toDisplayDemoCwd(verifiedPath) : verifiedPath;
        send(ws, { type: 'artifact:saved', requestId: reqId, path: displayPath });
        ack(`Сохранено: ${displayPath}`);
      } else if (msg.type === 'team.start') {
        if (!record(msg.run)) throw new Error('Некорректный запуск команды');
        const runInput = fake
          ? { ...msg.run, cwd: mapDemoCwdIfSynthetic(msg.run.cwd) }
          : msg.run;
        runner.start(runInput);
        if (reqId) send(ws, { type: 'task.accepted', requestId: reqId });
        broadcast(boardMessage());
      } else if (msg.type === 'team.resume') {
        runner.resume(msg.id, msg.fromStep, msg.override);
        ack();
        broadcast(boardMessage());
      } else if (msg.type === 'team.approve') {
        if (typeof msg.id !== 'string' || !msg.id.trim()) throw new Error('Некорректный идентификатор запуска');
        if (msg.note !== undefined && typeof msg.note !== 'string') throw new Error('Некорректное примечание');
        runner.approve(msg.id, msg.note);
        ack('Запуск одобрен');
        broadcast(boardMessage());
      } else if (msg.type === 'quotas.refresh') {
        send(ws, { type: 'quotas', quotas: quota.snapshots() });
      } else if (msg.type === 'quotas.reset') {
        if (msg.executor !== undefined && (typeof msg.executor !== 'string' || !EXECUTOR_IDS.includes(msg.executor))) {
          throw new Error('Некорректный провайдер');
        }
        quota.reset(msg.executor);
        ack('Локальные счётчики использования сброшены');
      } else if (msg.type === 'team.stop') runner.stop(msg.id);
      else if (msg.type === 'preset.save' || msg.type === 'preset.delete') {
        if (msg.type === 'preset.save') {
          if (!record(msg.preset)) throw new Error('Некорректный пресет');
          runner.savePreset(msg.preset);
        } else runner.deletePreset(msg.id);
        broadcast(teamsMessage());
        ack();
      } else if (msg.type === 'task.cancel') board.cancel(msg.id);
      else if (msg.type === 'team.cancel') team.cancelTeam(msg.id);
    } catch (e) {
      const errMsg = maskSecrets(e instanceof Error ? e.message : String(e));
      if (msg.type === 'backup.export' && reqId) send(ws, { type: 'backup', requestId: reqId, error: errMsg });
      else if (msg.type === 'task.result.get' && reqId) send(ws, { type: 'task:result', requestId: reqId, taskId: String(msg.taskId ?? ''), error: errMsg });
      else if (reqId && ['agents.save', 'agents.import', 'agents.duplicate', 'agents.delete', 'onboarding.complete', 'settings.update', 'mcp.install', 'backup.import', 'token.rotate', 'cache.clear', 'team.resume', 'team.approve', 'quotas.reset', 'preset.save', 'preset.delete', 'artifact.save'].includes(msg.type))
        send(ws, { type: 'ack', requestId: reqId, ok: false, message: errMsg });
      else if (msg.type === 'updates.install') updates.set({ phase: 'failed', message: errMsg });
      else if ((msg.type === 'task.create' || msg.type === 'team.create' || msg.type === 'task.reply' || msg.type === 'team.start') && reqId)
        send(ws, { type: 'task.rejected', requestId: reqId, message: errMsg });
      else send(ws, { type: 'error', message: errMsg });
    }
  });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => ws.terminate());
});
store.on('message', broadcast);
board.on('task', (task) => {
  broadcast({ type: 'task', task: toDisplayTask(task) });
  team.continueTeam(task);
  runner.onTask(task);
});
board.on('stream', (stream) => broadcast({ type: 'task:stream:chunk', ...stream }));
// Fake CLIs write no transcripts: put their workers in the office from the board instead.
if (fake)
  board.on('task', (task) => {
    if (!task.agentId) return;
    const at = Date.now();
    const rawTitle = task.prompt.split('\n')[0].slice(0, 48);
    const title = isShieldEnabled() ? maskSecrets(rawTitle).slice(0, 48) : rawTitle;
    const displayCwd = toDisplayDemoCwd(task.cwd);
    store.update(task.agentId, { source: task.executor, title, cwd: displayCwd, project: basename(displayCwd), model: task.model, effort: task.effort, taskId: task.id }, at);
    if (task.status === 'running') store.tool(task.agentId, 'Fake', task.access === 'write' ? 'write' : 'read', 'Работает над задачей', at);
    else if (['done', 'failed', 'cancelled'].includes(task.status)) store.turnEnd(task.agentId, at);
  });

server.listen(port, '127.0.0.1', () => {
  console.log(`[land] демон запущен: ws://127.0.0.1:${port}`);
  void refreshModels().catch((e) => console.warn('[land]', maskSecrets(e instanceof Error ? e.message : String(e))));
  void cleanupLegacyMcpArtifacts().then((removed) => {
    if (removed.length > 0) console.log(`[land] Удалено устаревших артефактов MCP: ${removed.length}`);
  }).catch((error: unknown) => {
    console.warn(`[land] Не удалось очистить устаревшие артефакты MCP: ${maskSecrets((error as Error).message)}`);
  });
  void mcp.detect().then(() => { if (!fake) return mcp.installBundled(); }).catch((e) => console.warn('[land]', maskSecrets(e instanceof Error ? e.message : String(e))));
});
setTimeout(() => void updates.check().catch((e) => console.warn('[land]', maskSecrets(e instanceof Error ? e.message : String(e)))), 10_000).unref();
setInterval(() => void updates.check().catch((e) => console.warn('[land]', maskSecrets(e instanceof Error ? e.message : String(e)))), 4 * 60 * 60_000).unref();
