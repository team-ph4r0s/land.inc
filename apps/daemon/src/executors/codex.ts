import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_CLI_FLAGS, type ModelOption, type RateLimitWindow, type Task, type TaskUsage } from '@land/protocol';
import { cliFailureFromError, stripAnsi } from '../ansi.ts';
import { record } from '../json-store.ts';
import { codexModels } from '../model-catalog.ts';
import { killTree } from '../process-supervisor.ts';
import { findCli, headCwd, mtime, safeDir, sanitizedChildEnv } from './files.ts';
import { escapeTomlString } from './mcp-wire.ts';
import type { AuthCheckResult, Command, Executor, ExecutorStatus, OutputParser, PrepareExtras, PreparedRun } from './types.ts';

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_TIMEOUT_MS = 5_000;
const AUTH_MAX_BUFFER = 16 * 1024;
const PROJECTS_CACHE_TTL_MS = 30_000;
const MAX_PROJECT_ROLLOUTS = 60;
const MAX_EMITTED_KEYS = 256;
const MAX_ERROR_CHARS = 2_000;
const DEFAULT_CAPTURE_LIMIT = 200_000;
const MIN_PENDING_LIMIT = 8_000_000;
const DEFAULT_DELTA_KEY = '__current__';

const TRANSIENT_ERROR_PATTERN = /reconnect|retrying|retry/i;
const SESSION_EVENT_PATTERN = /^(?:thread|session)\.(?:started|configured)$|^session_configured$/;
const LOGGED_OUT_PATTERN =
  /\b(?:not\s+logged\s+in|logged\s+out|not\s+authenticated|unauthenticated|login\s+required|please\s+(?:log\s?in|sign\s+in)|no\s+credentials)\b|не авторизован|войдите/i;
const LOGGED_IN_PATTERN = /\b(?:logged\s+in|authenticated|using\s+(?:chatgpt|api\s*key))\b/i;
const UNSUPPORTED_SUBCOMMAND_PATTERN =
  /unrecognized subcommand|unknown (?:sub)?command|invalid (?:sub)?command|unexpected argument|no such command/i;
const INTERMEDIATE_STATUS_PATTERN = /(?:…|\.{3})$/;
const ROLLOUT_FILE_PATTERN = /rollout-.*\.jsonl$/;
const ALLOWED_CODEX_FLAGS = new Set(ALLOWED_CLI_FLAGS.codex);

function codexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

function localAppDataDir(): string {
  return process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function dedupeExisting(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const win = process.platform === 'win32';
  const result: string[] = [];
  for (const file of paths) {
    const key = win ? file.toLowerCase() : file;
    if (seen.has(key) || mtime(file) <= 0) continue;
    seen.add(key);
    result.push(file);
  }
  return result;
}

/** Codex Desktop and Cargo CLI binary locations across Windows, macOS, and Linux, newest desktop build first. */
export function codexDesktopBins(): string[] {
  if (process.platform === 'win32') {
    const local = localAppDataDir();
    const binRoot = join(local, 'OpenAI', 'Codex', 'bin');
    const builds = safeDir(binRoot)
      .map((build) => join(binRoot, build, 'codex.exe'))
      .map((file) => ({ file, at: mtime(file) }))
      .filter((entry) => entry.at > 0)
      .sort((a, b) => b.at - a.at)
      .map((entry) => entry.file);
    return dedupeExisting([
      ...builds,
      join(local, 'Programs', 'Codex', 'codex.exe'),
      join(local, 'Programs', 'Codex', 'resources', 'codex.exe'),
    ]);
  }
  const cargoBin = join(homedir(), '.cargo', 'bin', 'codex');
  if (process.platform === 'darwin') {
    return dedupeExisting(['/Applications/Codex.app/Contents/Resources/codex', cargoBin]);
  }
  return dedupeExisting([cargoBin]);
}

function codexBin(pathOverride?: string): Command | undefined {
  const trimmed = pathOverride?.trim() || undefined;
  const candidates = [process.env.LAND_CODEX_BIN, ...codexDesktopBins()].filter((value): value is string => !!value);
  return findCli('codex', '@openai/codex', candidates, undefined, {
    strictOverride: !!trimmed,
    pathOverride: trimmed,
  });
}

function missingCliNote(): string {
  if (process.platform === 'win32') {
    return 'Codex CLI (codex.exe) не найден. Установите Codex Desktop или пакет @openai/codex.';
  }
  if (process.platform === 'darwin') {
    return 'Codex CLI (codex) не найден. Установите Codex.app или пакет @openai/codex.';
  }
  return 'Codex CLI (codex) не найден. Установите пакет @openai/codex или добавьте codex в PATH.';
}

function childEnv(): Record<string, string> {
  const source = sanitizedChildEnv();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function tomlString(value: string): string {
  return escapeTomlString(value);
}

function detectEnvOrFileAuthMode(): 'api-key' | 'subscription-cli' | undefined {
  if (process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim()) return 'api-key';
  return isRegularFile(join(codexHome(), 'auth.json')) ? 'subscription-cli' : undefined;
}

function hasEnvOrFileAuth(): boolean {
  return detectEnvOrFileAuthMode() !== undefined;
}

function classifyLoginStatus(code: number | null, stdout: string, stderr: string): AuthCheckResult {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  if (code !== 0 && UNSUPPORTED_SUBCOMMAND_PATTERN.test(combined)) return { state: 'unknown' };
  if (LOGGED_OUT_PATTERN.test(combined)) {
    return { state: 'unauthenticated', authMode: 'unknown', detail: 'Codex CLI не авторизован. Выполните codex login' };
  }
  if (code === 0 && LOGGED_IN_PATTERN.test(combined)) {
    const authMode = /api\s*key/i.test(combined) ? 'api-key' : 'subscription-cli';
    return { state: 'authenticated', authMode };
  }
  return { state: 'unknown' };
}

function runLoginStatus(cmd: Command): Promise<AuthCheckResult> {
  return new Promise((done) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child: ChildProcess;
    const finish = (result: AuthCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    try {
      child = spawn(cmd.command, [...cmd.args, 'login', 'status'], {
        detached: process.platform !== 'win32',
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizedChildEnv(),
      });
    } catch {
      done({ state: 'unknown' });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      killTree(child, false, () => finish({ state: 'unknown' }));
    }, AUTH_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < AUTH_MAX_BUFFER) stdout += chunk.slice(0, AUTH_MAX_BUFFER - stdout.length);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < AUTH_MAX_BUFFER) stderr += chunk.slice(0, AUTH_MAX_BUFFER - stderr.length);
    });
    child.once('error', () => {
      if (!timedOut) finish({ state: 'unknown' });
    });
    child.once('close', (code) => {
      if (!timedOut) finish(classifyLoginStatus(code, stdout, stderr));
    });
  });
}

function buildCodexArgs(task: Task, resume?: string, extras?: PrepareExtras): string[] {
  const sandbox = task.access === 'write' ? 'workspace-write' : 'read-only';
  // `exec resume` has no --sandbox or -C: the sandbox goes through config, the folder is the process cwd.
  const args = resume
    ? ['exec', 'resume', resume, '--json', '-c', `sandbox_mode="${sandbox}"`]
    : ['exec', '--json', '--sandbox', sandbox, '-C', task.cwd];
  // Nobody is there to approve: requests outside the sandbox are refused, not asked.
  args.push('-c', 'approval_policy="never"', '-m', task.model, '--skip-git-repo-check');
  if (task.effort) args.push('-c', `model_reasoning_effort="${tomlString(task.effort)}"`);
  const seenFlags = new Set<string>();
  for (const flag of extras?.advanced?.cliFlags ?? []) {
    if (typeof flag === 'string' && ALLOWED_CODEX_FLAGS.has(flag) && !seenFlags.has(flag)) {
      seenFlags.add(flag);
      args.push(flag);
    }
  }
  for (const arg of extras?.mcpConfig?.args ?? []) {
    if (typeof arg === 'string' && arg.length > 0) args.push(arg);
  }
  args.push('-');
  return args;
}

function scanProjects(root: string): [string, number][] {
  let files: string[];
  try {
    files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((entry) => ROLLOUT_FILE_PATTERN.test(entry));
  } catch {
    return [];
  }
  return files
    .map((entry) => {
      const fullPath = join(root, entry);
      return { fullPath, at: mtime(fullPath) };
    })
    .filter((entry) => entry.at > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_PROJECT_ROLLOUTS)
    .flatMap(({ fullPath, at }): [string, number][] => {
      try {
        const cwd = headCwd(fullPath);
        return cwd ? [[cwd, at]] : [];
      } catch {
        return [];
      }
    });
}

export interface CodexOptions {
  /** Override the CLI, e.g. a fake one in tests. */
  command?: Command;
  pathOverride?: () => string | undefined;
  /** Override the model list (tests); the default reads Codex's local model cache. */
  models?: ModelOption[];
}

interface AuthCacheEntry {
  key: string;
  at: number;
  result: AuthCheckResult;
}

interface AuthInflightEntry {
  key: string;
  gen: number;
  promise: Promise<AuthCheckResult>;
}

interface ProjectsCacheEntry {
  root: string;
  at: number;
  value: [string, number][];
}

/** Codex non-interactively (`codex exec --json`), using Codex Desktop, Cargo, npm, or PATH. */
export class CodexExecutor implements Executor {
  readonly id = 'codex' as const;
  readonly streamMode = 'parsed' as const;
  private override?: Command;
  private models?: ModelOption[];
  private found?: Command | null;
  private pathOverride?: () => string | undefined;
  private generation = 0;
  private authCache?: AuthCacheEntry;
  private authInflight?: AuthInflightEntry;
  private projectsCache?: ProjectsCacheEntry;

  constructor(options: CodexOptions = {}) {
    this.override = options.command;
    this.pathOverride = options.pathOverride;
    this.models = options.models;
  }

  refresh(): void {
    this.generation += 1;
    this.found = undefined;
    this.authCache = undefined;
    this.authInflight = undefined;
    this.projectsCache = undefined;
  }

  capabilities(): string[] {
    return ['stream', 'resume', 'cli', 'mcp'];
  }

  command(): Command | undefined {
    if (this.override) return this.override;
    if (this.found === undefined) {
      this.found = codexBin(this.pathOverride?.()) ?? null;
    }
    return this.found ?? undefined;
  }

  status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels ?? this.models ?? codexModels();
    const cmd = this.command();
    if (!cmd) return { available: false, models, note: missingCliNote() };
    const key = [cmd.command, ...cmd.args].join('\0');
    if (
      !hasEnvOrFileAuth() &&
      this.authCache?.key === key &&
      Date.now() - this.authCache.at < AUTH_CACHE_TTL_MS &&
      this.authCache.result.state === 'unauthenticated'
    ) {
      return {
        available: false,
        models,
        note: this.authCache.result.detail ?? 'Codex CLI не авторизован. Выполните codex login',
      };
    }
    return { available: true, models };
  }

  async checkAuthAsync(): Promise<AuthCheckResult> {
    const envMode = detectEnvOrFileAuthMode();
    if (envMode) return { state: 'authenticated', authMode: envMode };
    const cmd = this.command();
    if (!cmd) return { state: 'unknown', detail: missingCliNote() };
    const key = [cmd.command, ...cmd.args].join('\0');
    if (this.authCache && this.authCache.key === key && Date.now() - this.authCache.at < AUTH_CACHE_TTL_MS) {
      return { ...this.authCache.result };
    }
    if (this.authInflight && this.authInflight.key === key && this.authInflight.gen === this.generation) {
      return { ...(await this.authInflight.promise) };
    }
    const gen = this.generation;
    const promise = runLoginStatus(cmd)
      .then((result) => {
        if (this.generation === gen) {
          this.authCache = { key, at: Date.now(), result };
        }
        return result;
      })
      .finally(() => {
        if (this.authInflight?.promise === promise) {
          this.authInflight = undefined;
        }
      });
    this.authInflight = { key, gen, promise };
    return { ...(await promise) };
  }

  async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    const models = catalogModels ?? this.models ?? codexModels();
    if (!this.command()) return { available: false, models, note: missingCliNote() };
    const auth = await this.checkAuthAsync();
    if (auth.state === 'unauthenticated') {
      return {
        available: false,
        models,
        note: auth.detail ?? 'Codex CLI не авторизован. Выполните codex login',
      };
    }
    return { available: true, models };
  }

  prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
    extras?: PrepareExtras,
  ): PreparedRun {
    if (!task.model || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Codex');
    }
    if (resume !== undefined && (!resume || resume.startsWith('-') || resume.includes('\0'))) {
      throw new Error('Некорректный идентификатор сессии Codex');
    }
    const args = buildCodexArgs(task, resume, extras);
    return {
      args,
      env: childEnv(),
      agentId: resume ? `codex:${resume}` : undefined,
      output: jsonEvents(onAgent, captureLimit),
      ...(extras?.mcpConfig?.cleanup ? { cleanup: extras.mcpConfig.cleanup } : {}),
    };
  }

  sessionOf(agentId: string): string | undefined {
    // Office ids are "codex:<thread uuid>"; the thread id is what `exec resume` takes.
    return agentId.match(/^codex:([0-9a-f-]{36})$/i)?.[1];
  }

  projects(): [string, number][] {
    // Working folders of Codex threads, cached briefly to avoid rescanning sessions on every config read.
    const root = join(codexHome(), 'sessions');
    const now = Date.now();
    if (this.projectsCache && this.projectsCache.root === root && now - this.projectsCache.at < PROJECTS_CACHE_TTL_MS) {
      return this.projectsCache.value.map(([cwd, at]) => [cwd, at]);
    }
    const scanned = scanProjects(root);
    this.projectsCache = { root, at: now, value: scanned };
    return scanned.map(([cwd, at]) => [cwd, at]);
  }
}

function extractContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) parts.push(block);
      continue;
    }
    const rec = record(block);
    if (!rec) continue;
    const kind = rec.type;
    if ((kind === 'output_text' || kind === 'text' || kind === undefined) && typeof rec.text === 'string' && rec.text) {
      parts.push(rec.text);
    }
  }
  if (parts.length === 0) return undefined;
  return parts.reduce((acc, part) => {
    if (!acc) return part;
    if (/\s$/.test(acc) || /^\s/.test(part)) return acc + part;
    return `${acc}\n${part}`;
  }, '');
}

function extractItemText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === 'string' && item.text) return item.text;
  return extractContentText(item.content);
}

function extractErrorMessage(ev: Record<string, unknown>): string | undefined {
  const errObj = record(ev.error);
  const raw = errObj?.message ?? ev.message ?? (typeof ev.error === 'string' ? ev.error : undefined);
  if (typeof raw !== 'string') return undefined;
  const clean = stripAnsi(raw).trim();
  return clean || undefined;
}

function isAgentMessageItem(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false;
  return item.type === 'agent_message' || item.item_type === 'assistant_message' || item.type === 'assistant_message';
}

function isIntermediateStatus(text: string): boolean {
  return !text.includes('\n') && text.length <= 120 && INTERMEDIATE_STATUS_PATTERN.test(text);
}

/**
 * `codex exec --json` emits JSONL events across modern and legacy schemas.
 * Transient reconnect/retry errors are tracked separately so recovered runs succeed.
 */
function jsonEvents(onAgent: (agentId: string) => void, captureLimit: number): OutputParser {
  let pending = '';
  let agent: string | undefined;
  let last: string | undefined;
  let final: string | undefined;
  let error: string | undefined;
  let transientError: string | undefined;
  let turnFailed = false;
  let streamEmit: ((delta: string) => void) | undefined;
  let hasStreamed = false;
  let deltaBuffer = '';
  let usage: TaskUsage | undefined;
  const rateLimitWindows: RateLimitWindow[] = [];

  const nonNeg = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

  const captureUsageAndLimits = (ev: Record<string, unknown>, msg?: Record<string, unknown>) => {
    const u = record(ev.usage) ?? record(msg?.usage);
    if (u) {
      const inputTokens = nonNeg(u.input_tokens);
      const outputTokens = nonNeg(u.output_tokens);
      const cachedTokens = nonNeg(u.cached_input_tokens ?? u.cached_tokens);
      if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined) {
        usage = {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        };
      }
    }
    const rl = record(ev.rate_limits) ?? record(msg?.rate_limits);
    if (!rl) return;
    for (const [slot, id, label] of [['primary', 'codex-5h', 'Окно 5 ч'], ['secondary', 'codex-7d', 'Неделя']] as const) {
      const bucket = record(rl[slot]);
      const pct = nonNeg(bucket?.used_percent);
      if (pct === undefined) continue;
      const rawReset = nonNeg(bucket?.resets_at);
      const resetsAt = rawReset !== undefined ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : undefined;
      const win: RateLimitWindow = { id, label, usedPercent: Math.min(100, Math.round(pct)), unit: 'percent', ...(resetsAt !== undefined ? { resetsAt } : {}), source: 'cli-live' };
      const idx = rateLimitWindows.findIndex((w) => w.id === id);
      if (idx >= 0) rateLimitWindows[idx] = win;
      else rateLimitWindows.push(win);
    }
  };

  const turnMessages: string[] = [];
  const messageIndexById = new Map<string, number>();
  const emittedByKey = new Map<string, string>();
  const uncommittedDeltas = new Map<string, string>();
  let lastUnnamedCompleted: string | undefined;

  const setEmitted = (key: string, value: string) => {
    if (!emittedByKey.has(key) && emittedByKey.size >= MAX_EMITTED_KEYS) {
      const oldest = emittedByKey.keys().next().value;
      if (oldest !== undefined) emittedByKey.delete(oldest);
    }
    emittedByKey.set(key, value.slice(-captureLimit));
  };

  const resetTurn = () => {
    turnMessages.length = 0;
    messageIndexById.clear();
    uncommittedDeltas.clear();
    deltaBuffer = '';
    lastUnnamedCompleted = undefined;
    turnFailed = false;
  };

  const flushUncommittedDeltas = () => {
    if (deltaBuffer.trim()) {
      recordCompletedMessage(undefined, deltaBuffer);
      deltaBuffer = '';
    }
    for (const [id, text] of uncommittedDeltas) {
      if (text.trim()) recordCompletedMessage(id, text);
    }
    uncommittedDeltas.clear();
  };

  const joinTurnMessages = (): string | undefined => {
    if (turnMessages.length === 0) return undefined;
    const substantive = turnMessages.filter((entry) => !isIntermediateStatus(entry));
    const chosen = substantive.length > 0 ? substantive : turnMessages.slice(-1);
    return chosen.join('\n\n').slice(-captureLimit);
  };

  const recordCompletedMessage = (itemId: string | undefined, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!turnFailed) {
      error = undefined;
      transientError = undefined;
    }
    const clipped = trimmed.slice(-captureLimit);
    if (itemId) {
      const existing = messageIndexById.get(itemId);
      if (existing !== undefined) {
        turnMessages[existing] = clipped;
      } else {
        messageIndexById.set(itemId, turnMessages.length);
        turnMessages.push(clipped);
      }
    } else if (turnMessages[turnMessages.length - 1] !== clipped) {
      turnMessages.push(clipped);
    }
    while (turnMessages.length > 1 && turnMessages.join('\n\n').length > captureLimit * 2) {
      turnMessages.shift();
      // Shift stored indices so subsequent id updates still target the right slot.
      for (const [id, idx] of messageIndexById) {
        if (idx === 0) messageIndexById.delete(id);
        else messageIndexById.set(id, idx - 1);
      }
    }
    last = clipped;
  };

  const emitRawDelta = (delta: string) => {
    if (!delta) return;
    hasStreamed = true;
    parser.onStreamDelta?.(delta);
    if (streamEmit && streamEmit !== parser.onStreamDelta) streamEmit(delta);
  };

  const emitFullMessage = (key: string, cleanText: string) => {
    if (!cleanText) return;
    const known = emittedByKey.get(key);
    const prev = known ?? (deltaBuffer && cleanText.startsWith(deltaBuffer) ? deltaBuffer : '');
    if (cleanText === prev) {
      if (known === undefined) setEmitted(key, cleanText);
      return;
    }
    if (prev && cleanText.startsWith(prev)) {
      emitRawDelta(cleanText.slice(prev.length));
    } else if (hasStreamed && prev === '') {
      emitRawDelta(`\n\n${cleanText}`);
    } else {
      emitRawDelta(cleanText);
    }
    setEmitted(key, cleanText);
  };

  const handleDelta = (rawDelta: string, key: string) => {
    const clean = stripAnsi(rawDelta);
    if (!clean) return;
    if (key === DEFAULT_DELTA_KEY) {
      deltaBuffer = (deltaBuffer + clean).slice(-captureLimit);
      last = deltaBuffer.trim().slice(-captureLimit) || last;
      emitRawDelta(clean);
      return;
    }
    const isNewKey = !emittedByKey.has(key);
    const next = ((emittedByKey.get(key) ?? '') + clean).slice(-captureLimit);
    setEmitted(key, next);
    if (!uncommittedDeltas.has(key) && uncommittedDeltas.size >= MAX_EMITTED_KEYS) {
      const oldest = uncommittedDeltas.keys().next().value;
      if (oldest !== undefined) uncommittedDeltas.delete(oldest);
    }
    uncommittedDeltas.set(key, next);
    last = next.trim().slice(-captureLimit) || last;
    emitRawDelta(isNewKey && hasStreamed ? `\n\n${clean}` : clean);
  };

  const handleMessageCompleted = (rawText: string, itemId?: string) => {
    const clean = stripAnsi(rawText);
    const trimmed = clean.trim();
    if (!trimmed) return;
    if (itemId === undefined && lastUnnamedCompleted === trimmed && !deltaBuffer) return;
    const key = itemId ?? DEFAULT_DELTA_KEY;
    emitFullMessage(key, clean);
    if (itemId !== undefined) {
      uncommittedDeltas.delete(itemId);
      if (deltaBuffer && clean.startsWith(deltaBuffer)) deltaBuffer = '';
    } else {
      emittedByKey.delete(DEFAULT_DELTA_KEY);
      deltaBuffer = '';
      lastUnnamedCompleted = trimmed;
    }
    recordCompletedMessage(itemId, clean);
  };

  const handleTurnCompleted = (ev: Record<string, unknown>, msg?: Record<string, unknown>) => {
    error = undefined;
    transientError = undefined;
    turnFailed = false;
    captureUsageAndLimits(ev, msg);
    flushUncommittedDeltas();
    const rawLast = typeof ev.last_agent_message === 'string'
      ? ev.last_agent_message
      : typeof msg?.last_agent_message === 'string'
        ? msg.last_agent_message
        : undefined;
    const lastAgentMessage = rawLast ? stripAnsi(rawLast).trim() : undefined;
    const accumulated = joinTurnMessages();
    const substantiveCount = turnMessages.filter((entry) => !isIntermediateStatus(entry)).length;
    if (substantiveCount >= 2 && accumulated) {
      final = accumulated;
    } else if (lastAgentMessage) {
      if (!accumulated || (turnMessages.length === 1 && turnMessages[0] !== lastAgentMessage)) {
        emitFullMessage(DEFAULT_DELTA_KEY, lastAgentMessage);
        emittedByKey.delete(DEFAULT_DELTA_KEY);
        lastUnnamedCompleted = lastAgentMessage;
      }
      final = lastAgentMessage.slice(-captureLimit);
      last = final;
    } else {
      final = accumulated ?? last;
    }
  };

  const line = (text: string) => {
    let ev: Record<string, unknown> | undefined;
    try {
      ev = record(JSON.parse(stripAnsi(text)));
    } catch {
      return;
    }
    if (!ev) return;
    const evType = typeof ev.type === 'string' ? ev.type : '';
    const msg = record(ev.msg) ?? (evType === 'event_msg' ? record(ev.payload) : undefined);
    const msgType = typeof msg?.type === 'string' ? msg.type : '';
    const thread = ev.thread_id ?? ev.session_id ?? msg?.session_id ?? msg?.thread_id;
    if (
      !agent &&
      typeof thread === 'string' &&
      thread.trim() &&
      (SESSION_EVENT_PATTERN.test(evType) || SESSION_EVENT_PATTERN.test(msgType))
    ) {
      agent = `codex:${thread.trim()}`;
      onAgent(agent);
    }

    if (evType === 'turn.started') {
      resetTurn();
      return;
    }

    if (evType === 'agent_message_delta' || msgType === 'agent_message_delta') {
      const rawDelta = ev.delta ?? ev.text ?? msg?.delta ?? msg?.text;
      if (typeof rawDelta === 'string') {
        const key = typeof ev.item_id === 'string' && ev.item_id ? ev.item_id : DEFAULT_DELTA_KEY;
        handleDelta(rawDelta, key);
      }
      return;
    }

    const item = record(ev.item);
    const itemId = typeof item?.id === 'string' && item.id ? item.id : undefined;
    if (evType === 'item.updated' && isAgentMessageItem(item)) {
      if (typeof item?.delta === 'string') {
        handleDelta(item.delta, itemId ?? DEFAULT_DELTA_KEY);
        return;
      }
      const rawText = item ? extractItemText(item) : undefined;
      if (rawText !== undefined) {
        const clean = stripAnsi(rawText);
        emitFullMessage(itemId ?? DEFAULT_DELTA_KEY, clean);
        last = clean.trim().slice(-captureLimit) || last;
      }
      return;
    }

    if (evType === 'item.completed' && isAgentMessageItem(item)) {
      const rawText = item ? extractItemText(item) : undefined;
      if (rawText !== undefined) handleMessageCompleted(rawText, itemId);
      return;
    }

    if (evType === 'agent_message' || msgType === 'agent_message') {
      const rawText = msg?.message ?? msg?.text ?? ev.message ?? ev.text;
      if (typeof rawText === 'string') handleMessageCompleted(rawText);
      return;
    }

    if (evType === 'token_count' || msgType === 'token_count') {
      captureUsageAndLimits(ev, msg);
      return;
    }

    if (evType === 'turn.completed' || evType === 'task_complete' || msgType === 'task_complete') {
      handleTurnCompleted(ev, msg);
      return;
    }

    if (evType === 'turn.failed') {
      turnFailed = true;
      error = extractErrorMessage(ev) ?? 'Codex завершил ход с ошибкой';
      return;
    }

    if (evType === 'error') {
      const message = extractErrorMessage(ev) ?? 'Codex завершил ход с ошибкой';
      if (TRANSIENT_ERROR_PATTERN.test(message)) transientError = message;
      else error = message;
    }
  };

  const feed = (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(-Math.max(MIN_PENDING_LIMIT, captureLimit * 6));
    lines.forEach(line);
  };

  const parser: OutputParser = {
    onStdout: feed,
    bindStreamDelta(emit) {
      streamEmit = emit;
    },
    last: () => joinTurnMessages() ?? last,
    finish(code, _stdout, stderr) {
      feed('\n'); // the last line may lack a newline
      if (!final) flushUncommittedDeltas();
      const telemetry = {
        ...(usage ? { usage } : {}),
        ...(rateLimitWindows.length > 0 ? { rateLimitWindows: [...rateLimitWindows] } : {}),
      };
      if (code === 0 && !error) {
        const text = (final ?? joinTurnMessages() ?? last)?.trim();
        if (text) return { ok: true, text: text.slice(-captureLimit), ...telemetry };
        const stderrText = stripAnsi(stderr).trim();
        const recognized = cliFailureFromError('codex', transientError, stderrText);
        if (recognized) return { ...recognized, ...telemetry };
        const reason = (stderrText || (transientError ? stripAnsi(transientError).trim() : '')).slice(-MAX_ERROR_CHARS);
        return {
          ok: false,
          text: reason
            ? `Codex завершился без ответа: ${reason}`
            : 'Codex завершился без текстового ответа',
          ...telemetry,
        };
      }
      const failureError = error ?? (code !== 0 ? transientError : undefined);
      const recognized = cliFailureFromError('codex', failureError, stderr);
      if (recognized) return { ...recognized, ...telemetry };
      if (failureError) {
        return { ok: false, text: stripAnsi(failureError).trim().slice(-MAX_ERROR_CHARS) || `Код выхода ${code}`, ...telemetry };
      }
      // stdout is the JSON event stream; the reason for a crash is on stderr.
      return { ok: false, text: (stripAnsi(stderr).trim() || joinTurnMessages() || last || '').slice(-MAX_ERROR_CHARS) || `Код выхода ${code}`, ...telemetry };
    },
  };

  return parser;
}
