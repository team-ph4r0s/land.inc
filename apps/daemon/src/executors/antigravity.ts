import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ALLOWED_CLI_FLAGS, type ModelOption, type Task, type TaskUsage } from '@land/protocol';
import { findAgy, mtime, sanitizedChildEnv } from './files.ts';
import { cliFailure, cliFailureFromError, stripAnsi } from '../ansi.ts';
import { record } from '../json-store.ts';
import { parseAgyModels } from '../model-catalog.ts';
import type { AuthCheckResult, Command, Executor, ExecutorStatus, OutputParser, PrepareExtras, PreparedRun } from './types.ts';

const execFileAsync = promisify(execFile);

const MODELS_TIMEOUT_MS = 12_000;
const MODELS_MAX_BUFFER = 1024 * 1024;
const AUTH_CACHE_TTL_MS = 60_000;
const PROJECTS_CACHE_TTL_MS = 30_000;
const PROJECTS_ROW_LIMIT = 200;
const MAX_PENDING_BYTES = 8_000_000;
const ERROR_TAIL_CHARS = 2_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_PATTERN = /^antigravity:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MODEL_EFFORT_SUFFIX_PATTERN = /-(?:low|medium|high)$/i;
const AGY_BASENAME_PATTERN = /^agy(?:\.(?:exe|com|cmd|bat|ps1|[cm]?js))?$/i;
const IDE_LAUNCHER_PATH_PATTERN = /(?:^|[\\/])antigravity\.app(?:[\\/]|$)/i;
const IDE_LAUNCHER_NAME_PATTERN = /^antigravity(?:[-_ ]?(?:ide|desktop|editor))?(?:\.(?:exe|com|cmd|bat|ps1|app|sh|[cm]?js))?$/i;
const JS_SCRIPT_PATTERN = /\.(?:[cm]?js)$/i;

const TIMESTAMP_COLUMNS = ['updated_at', 'last_modified_at', 'last_modified_time', 'modified_at', 'created_at'] as const;
const ALLOWED_FLAGS = new Set<string>(ALLOWED_CLI_FLAGS.antigravity);
const ENV_KEY_INVALID_PATTERN = /[\x00-\x1f\x7f=]/;
const BLOCKED_EXTRA_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SHELL',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);

const NOT_FOUND_NOTE = 'Antigravity CLI (agy) не найден. Установите официальный CLI и войдите в аккаунт.';
const IDE_LAUNCHER_NOTE = 'Указан запуск графического редактора Antigravity, а не CLI (agy). Укажите путь к agy.';
const NO_MODELS_NOTE = 'Не удалось получить список моделей Antigravity CLI. Проверьте вход в agy.';
const PROBE_ERROR_NOTE = 'Не удалось получить список моделей Antigravity CLI (agy models). Проверьте вход в agy.';
const PROBE_TIMEOUT_NOTE = 'Превышено время ожидания agy models (12 с).';

let sqliteModule: typeof import('node:sqlite') | null = null;
try {
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

export interface AntigravityOptions {
  command?: Command;
  models?: ModelOption[];
  pathOverride?: () => string | undefined;
  catalogNote?: () => string | undefined;
  antigravityHome?: string;
}

interface ProbeResult {
  readonly ok: boolean;
  readonly models: ModelOption[];
  readonly note?: string;
  readonly auth: AuthCheckResult;
}

interface TimedCache<T> {
  readonly at: number;
  readonly value: T;
}

function isIdeLauncherPath(rawPath: string | undefined): boolean {
  const trimmed = rawPath?.trim();
  if (!trimmed) return false;
  if (IDE_LAUNCHER_PATH_PATTERN.test(trimmed)) return true;
  return IDE_LAUNCHER_NAME_PATTERN.test(basename(trimmed));
}

function isAllowedAgyCommand(cmd: Command): boolean {
  const target = cmd.command === process.execPath && cmd.args[0] ? cmd.args[0] : cmd.command;
  if (!target) return false;
  if (IDE_LAUNCHER_PATH_PATTERN.test(target) || IDE_LAUNCHER_PATH_PATTERN.test(cmd.command)) return false;
  const name = basename(target);
  if (IDE_LAUNCHER_NAME_PATTERN.test(name)) return false;
  if (AGY_BASENAME_PATTERN.test(name)) return true;
  return cmd.command === process.execPath && cmd.args.length > 0 && JS_SCRIPT_PATTERN.test(name);
}

function buildChildEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    if (typeof value === 'string') env[key] = value;
  }
  if (!extraEnv) return env;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value !== 'string' || value.includes('\0')) continue;
    if (!key || ENV_KEY_INVALID_PATTERN.test(key)) continue;
    if (BLOCKED_EXTRA_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}

function appendExtraArgs(baseArgs: string[], extras?: PrepareExtras): string[] {
  const args = [...baseArgs];
  const cliFlags = extras?.advanced?.cliFlags;
  if (Array.isArray(cliFlags)) {
    for (const flag of cliFlags) {
      if (typeof flag === 'string' && ALLOWED_FLAGS.has(flag) && !args.includes(flag)) {
        args.push(flag);
      }
    }
  }
  const mcpArgs = extras?.mcpConfig?.args;
  if (Array.isArray(mcpArgs)) {
    for (const arg of mcpArgs) {
      if (typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')) {
        args.push(arg);
      }
    }
  }
  return args;
}

function parseModelsProbeOutput(stdout: string, stderr: string): ProbeResult {
  const models = parseAgyModels(stdout).map(({ id, label, efforts }) => ({ id, label, efforts }));
  if (models.length > 0) {
    return { ok: true, models, auth: { state: 'authenticated', authMode: 'subscription-cli' } };
  }
  const failure = cliFailure('agy', stdout, stderr);
  const note = failure?.text ?? NO_MODELS_NOTE;
  const auth: AuthCheckResult = failure?.signedOut
    ? { state: 'unauthenticated', detail: note }
    : { state: 'unknown', detail: note };
  return { ok: false, models: [], note, auth };
}

function probeFailureResult(error: unknown): ProbeResult {
  const err = error as (NodeJS.ErrnoException & { stderr?: unknown; killed?: unknown }) | null;
  const stderr = typeof err?.stderr === 'string' ? err.stderr : undefined;
  const message = typeof err?.message === 'string' && !stderr ? err.message : undefined;
  const failure = cliFailureFromError('agy', message, stderr);
  const timedOut = err?.killed === true || err?.code === 'ETIMEDOUT';
  const note = timedOut ? PROBE_TIMEOUT_NOTE : (failure?.text ?? PROBE_ERROR_NOTE);
  const auth: AuthCheckResult = failure?.signedOut
    ? { state: 'unauthenticated', detail: note }
    : { state: 'unknown', detail: note };
  return { ok: false, models: [], note, auth };
}

function statusFromProbe(probe: ProbeResult): ExecutorStatus {
  if (probe.ok && probe.models.length > 0) {
    return { available: true, models: probe.models };
  }
  return { available: false, models: [], note: probe.note ?? NO_MODELS_NOTE };
}

function workspaceUriToPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const uri = new URL(value);
    if (uri.protocol !== 'file:') return undefined;
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

function parseTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function readRecentWorkspaces(dbPath: string): [string, number][] {
  if (!sqliteModule || !existsSync(dbPath)) return [];
  const fallbackAt = mtime(dbPath);
  try {
    const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000');
      const columns = new Set(
        db.prepare('PRAGMA table_info(conversation_summaries)').all()
          .map((row) => String((row as Record<string, unknown>).name ?? '')),
      );
      if (!columns.has('workspace_uris')) return [];
      const tsColumn = TIMESTAMP_COLUMNS.find((col) => columns.has(col));
      const sql = tsColumn
        ? `SELECT workspace_uris, ${tsColumn} AS ts FROM conversation_summaries WHERE workspace_uris IS NOT NULL ORDER BY ${tsColumn} DESC LIMIT ${PROJECTS_ROW_LIMIT}`
        : `SELECT workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL LIMIT ${PROJECTS_ROW_LIMIT}`;
      const rows = db.prepare(sql).all() as Record<string, unknown>[];
      const latest = new Map<string, [string, number]>();
      const win = process.platform === 'win32';
      for (const row of rows) {
        if (typeof row.workspace_uris !== 'string') continue;
        let uris: unknown;
        try { uris = JSON.parse(row.workspace_uris); } catch { continue; }
        if (!Array.isArray(uris)) continue;
        const at = tsColumn ? parseTimestamp(row.ts, fallbackAt) : fallbackAt;
        for (const item of uris) {
          const dir = workspaceUriToPath(item);
          if (!dir) continue;
          const key = win ? dir.toLowerCase() : dir;
          const prev = latest.get(key);
          if (!prev || at > prev[1]) latest.set(key, [dir, at]);
        }
      }
      return [...latest.values()].sort((a, b) => b[1] - a[1]);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Official Antigravity CLI (`agy`), separate from the desktop editor launcher. */
export class AntigravityExecutor implements Executor {
  readonly id = 'antigravity' as const;
  readonly streamMode = 'parsed' as const;
  private readonly options: AntigravityOptions;
  private found?: Command | null;
  private rejectedLauncher = false;
  private probeCache?: TimedCache<ProbeResult>;
  private probePending?: Promise<ProbeResult>;
  private probeEpoch = 0;
  private projectsCache?: TimedCache<[string, number][]>;

  constructor(options: AntigravityOptions = {}) {
    this.options = options;
  }

  refresh(): void {
    this.found = undefined;
    this.rejectedLauncher = false;
    this.probeCache = undefined;
    this.probePending = undefined;
    this.probeEpoch += 1;
    this.projectsCache = undefined;
  }

  capabilities(): string[] {
    return ['stream', 'resume', 'cli', 'mcp'];
  }

  command(): Command | undefined {
    if (this.options.command) return this.options.command;
    if (this.found !== undefined) return this.found ?? undefined;
    const override = this.options.pathOverride?.();
    if (isIdeLauncherPath(override)) {
      this.rejectedLauncher = true;
      this.found = null;
      return undefined;
    }
    const candidate = findAgy(override);
    if (!candidate) {
      this.found = null;
      return undefined;
    }
    if (!isAllowedAgyCommand(candidate)) {
      this.rejectedLauncher = true;
      this.found = null;
      return undefined;
    }
    this.rejectedLauncher = false;
    this.found = candidate;
    return candidate;
  }

  status(catalogModels?: ModelOption[], availabilityNote?: string): ExecutorStatus {
    const command = this.command();
    if (!command) return { available: false, models: [], note: this.unavailableNote() };
    const explicitNote = this.resolveNote(availabilityNote);
    if (explicitNote) return { available: false, models: [], note: explicitNote };
    const cachedProbe = this.freshProbe();
    if (catalogModels !== undefined) {
      if (cachedProbe && !cachedProbe.ok) return statusFromProbe(cachedProbe);
      return catalogModels.length > 0
        ? { available: true, models: catalogModels }
        : { available: false, models: [], note: NO_MODELS_NOTE };
    }
    if (this.options.models !== undefined) {
      return this.options.models.length > 0
        ? { available: true, models: this.options.models }
        : { available: false, models: [], note: NO_MODELS_NOTE };
    }
    if (cachedProbe) return statusFromProbe(cachedProbe);
    void this.probeModelsAsync(command).catch(() => {});
    return { available: true, models: [] };
  }

  async statusAsync(_catalogModels?: ModelOption[], availabilityNote?: string): Promise<ExecutorStatus> {
    const command = this.command();
    if (!command) return { available: false, models: [], note: this.unavailableNote() };
    const explicitNote = this.resolveNote(availabilityNote);
    if (explicitNote) return { available: false, models: [], note: explicitNote };
    const probe = await this.probeModelsAsync(command);
    return statusFromProbe(probe);
  }

  async checkAuthAsync(): Promise<AuthCheckResult> {
    const command = this.command();
    if (!command) return { state: 'unknown', detail: this.unavailableNote() };
    const probe = await this.probeModelsAsync(command);
    return probe.auth;
  }

  sessionOf(agentId: string): string | undefined {
    return agentId.match(SESSION_ID_PATTERN)?.[1];
  }

  projects(): [string, number][] {
    const now = Date.now();
    if (this.projectsCache && now - this.projectsCache.at < PROJECTS_CACHE_TTL_MS) {
      return this.projectsCache.value.map(([dir, at]) => [dir, at]);
    }
    const home = this.options.antigravityHome ?? join(homedir(), '.gemini', 'antigravity');
    const entries = readRecentWorkspaces(join(home, 'conversation_summaries.db'));
    this.projectsCache = { at: now, value: entries };
    return entries.map(([dir, at]) => [dir, at]);
  }

  prepare(
    task: Task,
    onAgent: (id: string) => void,
    resume?: string,
    captureLimit = 200_000,
    extras?: PrepareExtras,
  ): PreparedRun {
    if (!task.model || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Antigravity');
    }
    if (resume !== undefined && (!resume || resume.startsWith('-') || resume.includes('\0'))) {
      throw new Error('Некорректный идентификатор сессии Antigravity');
    }
    const baseArgs = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--mode', task.access === 'read' ? 'plan' : 'accept-edits',
      '--model', task.model,
    ];
    if (task.effort && !MODEL_EFFORT_SUFFIX_PATTERN.test(task.model)) {
      baseArgs.push('--effort', task.effort);
    }
    if (resume) baseArgs.push('--conversation', resume);
    const args = appendExtraArgs(baseArgs, extras);
    const env = buildChildEnv(extras?.mcpConfig?.env);
    return {
      args,
      env,
      agentId: resume ? `antigravity:${resume}` : undefined,
      stdin: JSON.stringify({ event: 'user', message: { content: task.prompt } }) + '\n',
      output: events(onAgent, captureLimit),
      ...(extras?.mcpConfig?.cleanup ? { cleanup: extras.mcpConfig.cleanup } : {}),
    };
  }

  private unavailableNote(): string {
    return this.rejectedLauncher ? IDE_LAUNCHER_NOTE : NOT_FOUND_NOTE;
  }

  private resolveNote(availabilityNote?: string): string | undefined {
    const note = availabilityNote?.trim() || this.options.catalogNote?.()?.trim();
    return note || undefined;
  }

  private freshProbe(): ProbeResult | undefined {
    if (!this.probeCache) return undefined;
    return Date.now() - this.probeCache.at < AUTH_CACHE_TTL_MS ? this.probeCache.value : undefined;
  }

  private probeModelsAsync(command: Command): Promise<ProbeResult> {
    const cached = this.freshProbe();
    if (cached) return Promise.resolve(cached);
    if (this.probePending) return this.probePending;
    const epoch = this.probeEpoch;
    const pending = execFileAsync(command.command, [...command.args, 'models'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: MODELS_TIMEOUT_MS,
      maxBuffer: MODELS_MAX_BUFFER,
      env: buildChildEnv(),
    }).then(
      ({ stdout, stderr }) => parseModelsProbeOutput(stdout, stderr),
      (error: unknown) => probeFailureResult(error),
    ).then((result) => {
      if (epoch === this.probeEpoch) {
        this.probeCache = { at: Date.now(), value: result };
      }
      return result;
    }).finally(() => {
      if (this.probePending === pending) {
        this.probePending = undefined;
      }
    });
    this.probePending = pending;
    return pending;
  }
}

function events(onAgent: (id: string) => void, captureLimit: number): OutputParser {
  let pending = '';
  let id: string | undefined;
  let result: Record<string, unknown> | undefined;
  let partial = '';
  let boundDelta: ((delta: string) => void) | undefined;

  const emitDelta = (raw: string) => {
    const clean = stripAnsi(raw);
    if (!clean) return;
    boundDelta?.(clean);
    if (parser.onStreamDelta && parser.onStreamDelta !== boundDelta) {
      parser.onStreamDelta(clean);
    }
  };

  const feed = (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(-Math.max(MAX_PENDING_BYTES, captureLimit * 6));
    for (const line of lines) {
      let event: Record<string, unknown> | undefined;
      try { event = record(JSON.parse(stripAnsi(line))); } catch { continue; }
      if (!event) continue;
      const payload = record(event.result);
      const step = record(event.step_update);
      const candidate = event.conversation_id ?? payload?.conversation_id ?? step?.conversation_id;
      if (!id && typeof candidate === 'string' && UUID_PATTERN.test(candidate)) {
        id = candidate;
        onAgent(`antigravity:${id}`);
      }
      if (event.event === 'result') result = payload;
      if (event.event === 'step_update' && step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        partial = (partial + step.text_delta).slice(-captureLimit);
        emitDelta(step.text_delta);
      }
    }
  };

  const parser: OutputParser = {
    onStdout: feed,
    bindStreamDelta(emit) {
      boundDelta = emit;
    },
    last: () => stripAnsi((typeof result?.response === 'string' && result.response) || partial).trim() || undefined,
    finish(code, _stdout, stderr) {
      feed('\n');
      const responseText = typeof result?.response === 'string' ? stripAnsi(result.response) : '';
      const partialText = stripAnsi(partial);
      const status = String(result?.status ?? '').toUpperCase();
      const error = typeof result?.error === 'string' ? result.error : undefined;
      const hasError = !!error?.trim();
      const u = record(result?.usage);
      const nonNeg = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
      const inTok = nonNeg(u?.input_tokens ?? u?.prompt_tokens);
      const outTok = nonNeg(u?.output_tokens ?? u?.completion_tokens);
      const usage: TaskUsage | undefined = inTok !== undefined || outTok !== undefined
        ? { ...(inTok !== undefined ? { inputTokens: inTok } : {}), ...(outTok !== undefined ? { outputTokens: outTok } : {}) }
        : undefined;
      const telemetry = usage ? { usage } : {};
      if (code === 0 && !hasError && (!status || status === 'SUCCESS')) {
        if (responseText.trim().length > 0) return { ok: true, text: responseText, ...telemetry };
        if (partialText.trim().length > 0) return { ok: true, text: partialText, ...telemetry };
      }
      const classified = cliFailureFromError('agy', error, stderr);
      return classified
        ? { ...classified, ...telemetry }
        : { ok: false, text: stripAnsi(error ?? stderr).trim().slice(-ERROR_TAIL_CHARS) || `Antigravity не вернул успешный результат (код ${code})`, ...telemetry };
    },
  };

  return parser;
}
