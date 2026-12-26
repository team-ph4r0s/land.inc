import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_CLI_FLAGS, type ModelOption, type RateLimitWindow, type Task, type TaskUsage } from '@land/protocol';
import { cliFailureFromError, stripAnsi } from '../ansi.ts';
import { record } from '../json-store.ts';
import { claudeModels } from '../model-catalog.ts';
import { compareVersions, findCli, headCwd, mtime, safeDir, sanitizedChildEnv } from './files.ts';
import { getProviderHint } from './registry.ts';
import type { AuthCheckResult, Command, Executor, ExecutorStatus, OutputParser, PreparedRun, PrepareExtras } from './types.ts';

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_TIMEOUT_MS = 8_000;
const AUTH_MAX_BUFFER = 128 * 1024;
const SESSION_ID_PATTERN = /^[0-9a-f-]{36}$/i;
const UNKNOWN_COMMAND_PATTERN =
  /\b(?:unknown (?:command|subcommand|option|flag)|unrecognized (?:command|option|flag)|invalid (?:command|option)|command not found|does not exist|no such command)\b/i;
const UNAUTH_TEXT_PATTERN =
  /\b(?:not logged in|not authenticated|unauthenticated|logged out|signed out|no active (?:session|login)|login required|please (?:run\s+)?\/?log ?in)\b/i;
const AUTH_TEXT_PATTERN = /\b(?:logged in|authenticated|signed in)\b/i;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const ENV_AUTH_RESULT: AuthCheckResult = { state: 'authenticated', authMode: 'api-key', detail: 'Авторизация через переменную окружения' };
const CLAUDE_EVENT_TYPES = new Set(['system', 'stream_event', 'assistant', 'user', 'result', 'error', 'rate_limit_event']);
const ALLOWED_CLAUDE_FLAGS = new Set(ALLOWED_CLI_FLAGS.claude);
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
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
]);

export interface ClaudeOptions {
  /** Override the CLI, e.g. a fake one in tests. */
  command?: Command;
  pathOverride?: () => string | undefined;
}

/** Claude Code in print streaming mode (`claude -p --output-format stream-json`). */
export class ClaudeExecutor implements Executor {
  readonly id = 'claude' as const;
  readonly streamMode = 'parsed' as const;
  private override?: Command;
  private found?: Command | null;
  private pathOverride?: () => string | undefined;
  private authCache?: { at: number; result: AuthCheckResult };
  private authInFlight?: Promise<AuthCheckResult>;
  private authGeneration = 0;

  constructor(options: ClaudeOptions = {}) {
    this.override = options.command;
    this.pathOverride = options.pathOverride;
  }

  refresh(): void {
    this.found = undefined;
    this.authCache = undefined;
    this.authInFlight = undefined;
    this.authGeneration += 1;
  }

  capabilities(): string[] {
    return ['stream', 'resume', 'cli', 'mcp'];
  }

  command(): Command | undefined {
    if (this.override) return this.override;
    if (this.found === undefined) {
      this.found = claudeBin(this.pathOverride?.()) ?? null;
    }
    return this.found ?? undefined;
  }

  status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels ?? claudeModels();
    const cmd = this.command();
    if (!cmd) return this.unavailableCommandStatus(models);
    if (hasEnvAuth(sanitizedChildEnv())) return { available: true, models };
    const cached = this.freshAuthCache();
    if (cached?.state === 'unauthenticated') {
      return { available: false, models, note: formatAuthNote(cmd) };
    }
    if (!cached && !this.override) {
      void this.checkAuthAsync().catch(() => {});
    }
    return { available: true, models };
  }

  async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    const models = catalogModels ?? claudeModels();
    const cmd = this.command();
    if (!cmd) return this.unavailableCommandStatus(models);
    const auth = await this.checkAuthAsync();
    if (auth.state === 'unauthenticated') {
      return { available: false, models, note: formatAuthNote(cmd) };
    }
    return { available: true, models };
  }

  async checkAuthAsync(): Promise<AuthCheckResult> {
    const env = sanitizedChildEnv();
    if (hasEnvAuth(env)) return ENV_AUTH_RESULT;
    const cmd = this.command();
    if (!cmd) return { state: 'unknown', detail: 'CLI не найден' };
    const cached = this.freshAuthCache();
    if (cached) return cached;
    if (this.authInFlight) return this.authInFlight;

    const generation = this.authGeneration;
    const promise = probeAuthStatus(cmd, env)
      .then((result) => {
        if (this.authGeneration === generation) {
          this.authCache = { at: Date.now(), result };
        }
        return result;
      })
      .finally(() => {
        if (this.authInFlight === promise) {
          this.authInFlight = undefined;
        }
      });
    this.authInFlight = promise;
    return promise;
  }

  prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit = 200_000,
    extras?: PrepareExtras,
  ): PreparedRun {
    if (!task.model || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Claude');
    }
    if (resume !== undefined && (!resume || resume.startsWith('-') || resume.includes('\0'))) {
      throw new Error('Некорректный идентификатор сессии Claude');
    }
    // Keep a known session id up front so the office links the task to its worker immediately;
    // streamJsonOutput also reports the confirmed session_id from `system` / `result` events.
    const session = resume ?? randomUUID();
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model', task.model,
      // Headless runs cannot ask: read-only work plans, write work may edit files; anything else is denied.
      '--permission-mode', task.access === 'write' ? 'acceptEdits' : 'plan',
      ...(resume ? ['--resume', resume] : ['--session-id', session]),
    ];
    if (task.effort) args.push('--effort', task.effort);
    appendAllowedFlags(args, extras?.advanced?.cliFlags);
    if (extras?.mcpConfig?.args?.length) {
      args.push(...extras.mcpConfig.args);
    }
    return {
      args,
      env: childEnv(extras?.mcpConfig?.env),
      agentId: session,
      output: streamJsonOutput(onAgent, captureLimit),
      cleanup: extras?.mcpConfig?.cleanup,
    };
  }

  sessionOf(agentId: string): string | undefined {
    // Claude's office agents are its session ids (subagents carry "session:agent" and cannot be resumed).
    return SESSION_ID_PATTERN.test(agentId) ? agentId : undefined;
  }

  projects(): [string, number][] {
    // cwd of the newest transcript in every Claude project folder.
    const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
    const out: [string, number][] = [];
    for (const dir of safeDir(root)) {
      const newest = safeDir(join(root, dir))
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ f: join(root, dir, f), at: mtime(join(root, dir, f)) }))
        .sort((a, b) => b.at - a.at)[0];
      const cwd = newest && headCwd(newest.f);
      if (cwd) out.push([cwd, newest.at]);
    }
    return out;
  }

  private freshAuthCache(): AuthCheckResult | undefined {
    if (!this.authCache) return undefined;
    if (Date.now() - this.authCache.at >= AUTH_CACHE_TTL_MS) {
      this.authCache = undefined;
      return undefined;
    }
    return this.authCache.result;
  }

  private unavailableCommandStatus(models: ModelOption[]): ExecutorStatus {
    const overridePath = this.pathOverride?.()?.trim();
    if (overridePath) {
      return {
        available: false,
        models,
        note: `Указанный путь к Claude CLI не найден или не запускается: ${overridePath}`,
      };
    }
    const hint = getProviderHint('claude');
    return {
      available: false,
      models,
      note: `Claude Code не найден. Установите CLI (${hint.install}) или укажите путь к ${hint.binaryName} в настройках.`,
    };
  }
}

function appendAllowedFlags(args: string[], rawFlags?: string[]): void {
  if (!rawFlags?.length) return;
  const seen = new Set(args.filter((item) => item.startsWith('--')));
  for (const raw of rawFlags) {
    if (typeof raw !== 'string') continue;
    const flag = raw.trim();
    if (!ALLOWED_CLAUDE_FLAGS.has(flag) || seen.has(flag)) continue;
    args.push(flag);
    seen.add(flag);
  }
}

function childEnv(extra?: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    if (typeof value === 'string') result[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== 'string' || value.includes('\0')) continue;
      if (!key || ENV_KEY_INVALID_PATTERN.test(key)) continue;
      if (BLOCKED_EXTRA_ENV_KEYS.has(key.toUpperCase())) continue;
      result[key] = value;
    }
  }
  return result;
}

function hasNonEmpty(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = env[key];
  return typeof value === 'string' && value.trim().length > 0;
}

function isTruthyFlag(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = env[key]?.trim().toLowerCase();
  return !!value && value !== '0' && value !== 'false' && value !== 'no';
}

function hasProxyBaseUrl(env: NodeJS.ProcessEnv): boolean {
  const raw = env.ANTHROPIC_BASE_URL?.trim();
  if (!raw) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hasUrlMarker =
    /(?:^|&)api[_-]?key=/i.test(parsed.search.slice(1)) ||
    /\bproxy\b/i.test(parsed.hostname) ||
    /\/proxy(?:\/|$)/i.test(parsed.pathname);
  return (
    hasUrlMarker ||
    isTruthyFlag(env, 'CLAUDE_CODE_USE_PROXY') ||
    hasNonEmpty(env, 'API_KEY') ||
    hasNonEmpty(env, 'ANTHROPIC_CUSTOM_HEADERS')
  );
}

function hasEnvAuth(env: NodeJS.ProcessEnv): boolean {
  return (
    hasNonEmpty(env, 'ANTHROPIC_API_KEY') ||
    hasNonEmpty(env, 'ANTHROPIC_AUTH_TOKEN') ||
    isTruthyFlag(env, 'CLAUDE_CODE_USE_BEDROCK') ||
    isTruthyFlag(env, 'CLAUDE_CODE_USE_VERTEX') ||
    hasProxyBaseUrl(env)
  );
}

function quotePosix(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function formatLoginCommand(cmd: Command): string {
  const hint = getProviderHint('claude');
  if (process.platform === 'win32') {
    const shown = [cmd.command, ...cmd.args].map((part) => `"${part}"`).join(' ');
    return `& ${shown} auth login`;
  }
  if (cmd.args.length === 0 && /(?:^|\/)claude$/.test(cmd.command)) {
    return hint.login;
  }
  const shown = [cmd.command, ...cmd.args].map(quotePosix).join(' ');
  return `${shown} auth login`;
}

function formatAuthNote(cmd: Command): string {
  return `Claude Code не авторизован для фоновых задач. Один раз выполните в терминале: ${formatLoginCommand(cmd)}`;
}

function parseAuthJson(cleanOut: string): AuthCheckResult | undefined {
  if (!cleanOut.startsWith('{')) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(cleanOut));
  } catch {
    return undefined;
  }
  if (!parsed) return undefined;
  if (parsed.loggedIn === true || parsed.authenticated === true) return { state: 'authenticated', authMode: 'subscription-cli' };
  if (parsed.loggedIn === false || parsed.authenticated === false) return { state: 'unauthenticated', authMode: 'unknown' };
  if (typeof parsed.email === 'string' && EMAIL_PATTERN.test(parsed.email)) return { state: 'authenticated', authMode: 'subscription-cli' };
  return undefined;
}

function parseAuthStatus(error: Error | null, stdout: string, stderr: string): AuthCheckResult {
  const cleanOut = stripAnsi(stdout).trim();
  const cleanErr = stripAnsi(stderr).trim();
  const combined = [cleanOut, cleanErr].filter(Boolean).join('\n');

  const jsonResult = parseAuthJson(cleanOut);
  if (jsonResult) return jsonResult;
  if (error && UNKNOWN_COMMAND_PATTERN.test(combined)) return { state: 'unknown' };
  if (UNAUTH_TEXT_PATTERN.test(combined)) return { state: 'unauthenticated' };
  if (!error && (AUTH_TEXT_PATTERN.test(cleanOut) || EMAIL_PATTERN.test(cleanOut))) {
    return { state: 'authenticated', authMode: 'subscription-cli' };
  }
  return { state: 'unknown' };
}

function probeAuthStatus(cmd: Command, env: NodeJS.ProcessEnv): Promise<AuthCheckResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd.command,
        [...cmd.args, 'auth', 'status'],
        {
          encoding: 'utf8',
          env,
          shell: false,
          windowsHide: true,
          timeout: AUTH_TIMEOUT_MS,
          maxBuffer: AUTH_MAX_BUFFER,
        },
        (error, stdout, stderr) => {
          resolve(parseAuthStatus(error, String(stdout ?? ''), String(stderr ?? '')));
        },
      );
    } catch {
      resolve({ state: 'unknown' });
    }
  });
}

function cleanLine(raw: string): string {
  return raw.includes('\x1b') || raw.includes('\r') ? stripAnsi(raw) : raw;
}

function formatToolUse(name: string, input: unknown): string {
  const cleanName = stripAnsi(name).trim().slice(0, 64) || 'tool';
  const rec = record(input);
  const rawPath = typeof rec?.file_path === 'string' ? rec.file_path : typeof rec?.path === 'string' ? rec.path : undefined;
  if (rawPath) {
    const trimmed = stripAnsi(rawPath).trim();
    const short = trimmed.split(/[\\/]/).pop() || trimmed;
    return `[${cleanName}: ${short.slice(0, 80)}]`;
  }
  return `[${cleanName}]`;
}

function extractResultText(ev: Record<string, unknown>): { text?: string; error?: string; isError: boolean } {
  const subtype = typeof ev.subtype === 'string' ? ev.subtype : '';
  const isError = ev.is_error === true || subtype.startsWith('error');
  const result = typeof ev.result === 'string' ? stripAnsi(ev.result) : undefined;
  const errors = Array.isArray(ev.errors)
    ? ev.errors.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(stripAnsi)
    : [];
  const rawError = typeof ev.error === 'string' ? stripAnsi(ev.error) : stripAnsi(String(record(ev.error)?.message ?? '')).trim() || undefined;
  const joinedErrors = errors.length ? errors.join('\n') : undefined;
  return {
    text: result,
    error: isError ? (result?.trim() || rawError || joinedErrors) : rawError,
    isError,
  };
}

function parseClaudeEvent(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed.type !== 'string' || !CLAUDE_EVENT_TYPES.has(parsed.type)) {
    return undefined;
  }
  return parsed;
}

/** Reads Claude Code `stream-json` JSONL events with plain-text fallback for older CLIs and fakes. */
function streamJsonOutput(onAgent: (agentId: string) => void, captureLimit: number): OutputParser {
  let pending = '';
  let plainText = '';
  let streamedText = '';
  let lastAssistantText = '';
  let resultText = '';
  let errorText = '';
  let sawJsonEvents = false;
  let sawDeltaInMessage = false;
  let emittedAnyText = false;
  let isError = false;
  let reportedAgent: string | undefined;
  let boundEmit: ((delta: string) => void) | undefined;
  let usage: TaskUsage | undefined;
  const rateLimitWindows: RateLimitWindow[] = [];

  const nonNegNum = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

  const parseRateLimitEvent = (ev: Record<string, unknown>): void => {
    const info = record(ev.rate_limit_info) ?? ev;
    const status = typeof info.status === 'string' ? info.status.toLowerCase() : '';
    const limitType = typeof info.rateLimitType === 'string' ? info.rateLimitType : 'default';
    const rawUtil = nonNegNum(info.utilization);
    const usedPercent = rawUtil !== undefined
      ? Math.min(100, Math.round(rawUtil <= 1 ? rawUtil * 100 : rawUtil))
      : (status === 'rejected' ? 100 : undefined);
    const rawReset = nonNegNum(info.resetsAt ?? info.resets_at);
    const resetsAt = rawReset !== undefined ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : undefined;
    if (usedPercent !== undefined) {
      const label = /five_hour|5h/i.test(limitType)
        ? 'Окно 5 ч'
        : /seven_day|7d|week/i.test(limitType)
          ? 'Неделя'
          : 'Квота Claude';
      const win: RateLimitWindow = {
        id: `claude-${limitType}`,
        label,
        usedPercent,
        unit: 'percent',
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        source: 'cli-live',
      };
      const idx = rateLimitWindows.findIndex((w) => w.id === win.id);
      if (idx >= 0) rateLimitWindows[idx] = win;
      else rateLimitWindows.push(win);
    }
    if (status === 'rejected') {
      isError = true;
      if (!errorText) errorText = 'Исчерпан лимит запросов Claude';
    }
  };

  const captureResultUsage = (ev: Record<string, unknown>): void => {
    const u = record(ev.usage);
    const inputTokens = nonNegNum(u?.input_tokens);
    const outputTokens = nonNegNum(u?.output_tokens);
    const cachedTokens = nonNegNum(u?.cache_read_input_tokens);
    const costUsd = nonNegNum(ev.total_cost_usd ?? ev.cost_usd);
    if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined || costUsd !== undefined) {
      usage = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    }
  };

  const pendingLimit = Math.max(8_000_000, captureLimit * 6);

  const parser: OutputParser = {
    onStdout: feed,
    onStreamDelta: undefined,
    bindStreamDelta(emit) { boundEmit = emit; },
    last() {
      if (sawJsonEvents) {
        return stripAnsi(resultText || streamedText || lastAssistantText).trim() || undefined;
      }
      const tail = pending.trimStart().startsWith('{') ? '' : pending;
      return stripAnsi(plainText + tail).trim() || undefined;
    },
    finish,
  };

  function emit(delta: string): void {
    if (!delta) return;
    const handler = boundEmit ?? parser.onStreamDelta;
    handler?.(delta);
  }

  function reportAgent(candidate: unknown): void {
    if (typeof candidate !== 'string' || !SESSION_ID_PATTERN.test(candidate)) return;
    if (reportedAgent === candidate) return;
    reportedAgent = candidate;
    onAgent(candidate);
  }

  function handleStreamEvent(ev: Record<string, unknown>): void {
    const inner = record(ev.event);
    if (!inner) return;
    if (inner.type === 'message_start') {
      sawDeltaInMessage = false;
      return;
    }
    if (inner.type !== 'content_block_delta') return;
    const delta = record(inner.delta);
    if (delta?.type !== 'text_delta' || typeof delta.text !== 'string') return;
    sawDeltaInMessage = true;
    emittedAnyText = true;
    streamedText = (streamedText + delta.text).slice(-captureLimit);
    emit(delta.text);
  }

  function handleAssistant(ev: Record<string, unknown>): void {
    const message = record(ev.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    const texts: string[] = [];
    for (const rawBlock of content) {
      const block = record(rawBlock);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(stripAnsi(block.text));
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        emit(`\n${formatToolUse(block.name, block.input)}\n`);
      }
    }
    if (texts.length > 0) {
      const joined = texts.join('\n');
      lastAssistantText = joined.slice(-captureLimit);
      if (!sawDeltaInMessage && joined) {
        emittedAnyText = true;
        streamedText = (streamedText + joined).slice(-captureLimit);
        emit(joined);
      }
    }
    sawDeltaInMessage = false;
  }

  function handleEvent(ev: Record<string, unknown>): void {
    sawJsonEvents = true;
    if (ev.type === 'system') {
      reportAgent(ev.session_id);
      return;
    }
    if (ev.type === 'stream_event') {
      handleStreamEvent(ev);
      return;
    }
    if (ev.type === 'assistant') {
      handleAssistant(ev);
      return;
    }
    if (ev.type === 'rate_limit_event') {
      parseRateLimitEvent(ev);
      return;
    }
    if (ev.type === 'result') {
      reportAgent(ev.session_id);
      captureResultUsage(ev);
      const parsed = extractResultText(ev);
      if (parsed.isError) isError = true;
      if (parsed.error) errorText = parsed.error.slice(-captureLimit);
      if (parsed.text !== undefined) {
        resultText = parsed.text.slice(-captureLimit);
        if (!emittedAnyText && !parsed.isError && resultText) {
          emittedAnyText = true;
          emit(resultText);
        }
      }
      return;
    }
    if (ev.type === 'error') {
      isError = true;
      const msg = record(ev.error)?.message ?? ev.message;
      if (typeof msg === 'string' && msg.trim()) errorText = stripAnsi(msg).slice(-captureLimit);
    }
  }

  function processLine(rawLine: string, isFinal: boolean): void {
    const line = cleanLine(rawLine);
    const ev = parseClaudeEvent(line);
    if (ev) {
      handleEvent(ev);
      return;
    }
    if (sawJsonEvents) return;
    const text = isFinal ? line : `${line}\n`;
    plainText = (plainText + text).slice(-captureLimit);
    if (text) emit(text);
  }

  function feed(chunk: string): void {
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(-pendingLimit);
    for (const line of lines) processLine(line, false);
  }

  function finish(code: number | null, _stdout: string, stderr: string) {
    if (pending.length > 0) {
      const rest = pending;
      pending = '';
      processLine(rest, true);
    }
    const cleanStderr = stripAnsi(stderr).trim();
    const finalText = sawJsonEvents
      ? stripAnsi(resultText || lastAssistantText || streamedText).trim()
      : stripAnsi(plainText).trim();

    const telemetry = {
      ...(usage ? { usage } : {}),
      ...(rateLimitWindows.length > 0 ? { rateLimitWindows: [...rateLimitWindows] } : {}),
    };

    if (code === 0) {
      if (isError) {
        const err = stripAnsi(errorText || resultText).trim();
        const classified = cliFailureFromError('claude auth', err || undefined, cleanStderr || undefined);
        return classified
          ? { ...classified, ...telemetry }
          : { ok: false, text: (err || cleanStderr || 'Claude завершил задачу с ошибкой').slice(-2_000), ...telemetry };
      }
      if (!finalText && cleanStderr) {
        const classified = cliFailureFromError('claude auth', undefined, cleanStderr);
        return classified
          ? { ...classified, ...telemetry }
          : { ok: false, text: cleanStderr.slice(-2_000), ...telemetry };
      }
      return { ok: true, text: finalText, ...telemetry };
    }

    const structuredError = stripAnsi(errorText || (isError ? resultText : '')).trim() || undefined;
    const classified = cliFailureFromError('claude auth', structuredError, cleanStderr || undefined);
    return classified
      ? { ...classified, ...telemetry }
      : {
          ok: false,
          text: (structuredError || cleanStderr || (!sawJsonEvents ? finalText : '')).trim().slice(-2_000) || `Код выхода ${code}`,
          ...telemetry,
        };
  }

  return parser;
}

function versionedClaudeBins(root: string, binaryName: string): string[] {
  const out: string[] = [];
  const versions = safeDir(root).sort(compareVersions).reverse();
  for (const version of versions) {
    const versionDir = join(root, version);
    for (const build of safeDir(versionDir)) {
      if (build === binaryName) continue;
      out.push(join(versionDir, build, binaryName));
    }
    out.push(join(versionDir, binaryName));
  }
  return out;
}

function claudeBin(pathOverride?: string): Command | undefined {
  const override = pathOverride?.trim() || undefined;
  const candidates: string[] = [];
  if (override) candidates.push(override);
  if (process.env.LAND_CLAUDE_BIN) candidates.push(process.env.LAND_CLAUDE_BIN);

  const home = homedir();
  const binaryName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    const dataDir = join(localAppData, 'Claude-Data');
    for (const profile of safeDir(dataDir)) {
      candidates.push(...versionedClaudeBins(join(dataDir, profile, 'claude-code'), binaryName));
    }
    candidates.push(...versionedClaudeBins(join(appData, 'Claude', 'claude-code'), binaryName));
    const packagesDir = join(localAppData, 'Packages');
    for (const pkg of safeDir(packagesDir)) {
      if (!/^Claude_/i.test(pkg)) continue;
      candidates.push(...versionedClaudeBins(join(packagesDir, pkg, 'LocalCache', 'Roaming', 'Claude', 'claude-code'), binaryName));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(...versionedClaudeBins(join(home, 'Library', 'Application Support', 'Claude', 'claude-code'), binaryName));
  }
  candidates.push(join(home, '.claude', 'local', binaryName), join(home, '.local', 'bin', binaryName));

  return findCli('claude', '@anthropic-ai/claude-code', candidates, undefined, {
    strictOverride: !!override,
    pathOverride: override,
  });
}
