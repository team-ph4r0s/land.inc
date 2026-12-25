import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_CLI_FLAGS, type ModelOption, type Task, type TaskUsage } from '@land/protocol';
import { cliFailureFromError, stripAnsi } from '../ansi.ts';
import { record } from '../json-store.ts';
import { findGemini, sanitizedChildEnv } from './files.ts';
import { getProviderHint } from './registry.ts';
import type {
  AuthCheckResult,
  Command,
  Executor,
  ExecutorStatus,
  OutputParser,
  PrepareExtras,
  PreparedRun,
} from './types.ts';

const DEFAULT_CAPTURE_LIMIT = 200_000;
const STDIN_PROMPT_THRESHOLD = 8_000;
const MAX_AUTH_FILE_BYTES = 128 * 1024;
const SESSION_ID_PATTERN = /^[0-9a-z][0-9a-z-]{7,63}$/i;
const AGENT_ID_PATTERN = /^gemini:([0-9a-z][0-9a-z-]{7,63})$/i;
const ALLOWED_FLAGS = new Set(ALLOWED_CLI_FLAGS.gemini);
const OAUTH_TOKEN_KEYS = ['access_token', 'refresh_token', 'id_token'] as const;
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
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
]);

const DEFAULT_GEMINI_MODELS: readonly ModelOption[] = Object.freeze([
  Object.freeze({ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }),
  Object.freeze({ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }),
]);

export interface GeminiOptions {
  /** Override the CLI command, e.g. a fake executable in tests. */
  command?: Command;
  pathOverride?: () => string | undefined;
  models?: ModelOption[];
}

type AuthFileKind = 'oauth' | 'accounts';
type AuthFileState = 'valid' | 'empty' | 'invalid' | 'missing' | 'unreadable';

function cloneModels(models: readonly ModelOption[]): ModelOption[] {
  return models.map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {}),
  }));
}

function geminiHomeDir(): string {
  return join(homedir(), '.gemini');
}

function displayHomeFile(name: string): string {
  return process.platform === 'win32' ? `%USERPROFILE%\\.gemini\\${name}` : `~/.gemini/${name}`;
}

function missingCliNote(): string {
  const hint = getProviderHint('gemini');
  const binary = process.platform === 'win32' ? 'gemini.exe или gemini.cmd' : 'gemini';
  return `Gemini CLI (${binary}) не найден. Установите: ${hint.install}`;
}

function unauthenticatedNote(): string {
  return `Авторизация Gemini CLI не найдена. ${getProviderHint('gemini').login}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function envAuthResult(): AuthCheckResult | undefined {
  if (isNonEmptyString(process.env.GEMINI_API_KEY)) {
    return { state: 'authenticated', authMode: 'api-key', detail: 'Задана переменная среды GEMINI_API_KEY' };
  }
  if (isNonEmptyString(process.env.GOOGLE_API_KEY)) {
    return { state: 'authenticated', authMode: 'api-key', detail: 'Задана переменная среды GOOGLE_API_KEY' };
  }
  return undefined;
}

function inspectAuthPayload(raw: string, kind: AuthFileKind): 'valid' | 'empty' | 'invalid' {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return 'invalid';
  }
  if (!parsed) return 'invalid';
  if (kind === 'oauth') {
    return OAUTH_TOKEN_KEYS.some((key) => isNonEmptyString(parsed[key])) ? 'valid' : 'empty';
  }
  return isNonEmptyString(parsed.active) ? 'valid' : 'empty';
}

function inspectAuthFileSync(filePath: string, kind: AuthFileKind): AuthFileState {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return 'missing';
    if (info.size === 0) return 'empty';
    if (info.size > MAX_AUTH_FILE_BYTES) return 'invalid';
    return inspectAuthPayload(readFileSync(filePath, 'utf8'), kind);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

async function inspectAuthFileAsync(filePath: string, kind: AuthFileKind): Promise<AuthFileState> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return 'missing';
    if (info.size === 0) return 'empty';
    if (info.size > MAX_AUTH_FILE_BYTES) return 'invalid';
    return inspectAuthPayload(await readFile(filePath, 'utf8'), kind);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

function resolveAuthStates(oauthState: AuthFileState, accountsState: AuthFileState): AuthCheckResult {
  if (oauthState === 'valid') {
    return { state: 'authenticated', authMode: 'subscription-cli', detail: `Найден профиль OAuth Gemini (${displayHomeFile('oauth_creds.json')})` };
  }
  if (accountsState === 'valid') {
    return { state: 'authenticated', authMode: 'subscription-cli', detail: `Найден аккаунт Google Gemini (${displayHomeFile('google_accounts.json')})` };
  }
  if (oauthState === 'invalid' || oauthState === 'unreadable' || accountsState === 'invalid' || accountsState === 'unreadable') {
    return { state: 'unknown', authMode: 'unknown', detail: 'Не удалось проверить сохранённые файлы авторизации Gemini CLI' };
  }
  return { state: 'unauthenticated', authMode: 'unknown', detail: unauthenticatedNote() };
}

function checkAuthSync(): AuthCheckResult {
  const fromEnv = envAuthResult();
  if (fromEnv) return fromEnv;
  const dir = geminiHomeDir();
  return resolveAuthStates(
    inspectAuthFileSync(join(dir, 'oauth_creds.json'), 'oauth'),
    inspectAuthFileSync(join(dir, 'google_accounts.json'), 'accounts'),
  );
}

function sanitizeCliFlags(flags?: readonly string[]): string[] {
  if (!flags?.length) return [];
  const accepted: string[] = [];
  const seen = new Set<string>();
  for (const flag of flags) {
    if (typeof flag !== 'string' || !ALLOWED_FLAGS.has(flag) || seen.has(flag)) continue;
    seen.add(flag);
    accepted.push(flag);
  }
  return accepted;
}

function sanitizeMcpArgs(raw?: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  for (const arg of raw) {
    if (typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')) {
      out.push(arg);
    }
  }
  return out;
}

function chainCleanup(...fns: Array<(() => void) | undefined>): (() => void) | undefined {
  const active = fns.filter((fn): fn is () => void => typeof fn === 'function');
  if (active.length === 0) return undefined;
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    for (const fn of active) {
      try {
        fn();
      } catch {
        /* Cleanup must remain idempotent and non-fatal during run teardown. */
      }
    }
  };
}

function childEnvRecord(extraEnv?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    if (typeof value === 'string') out[key] = value;
  }
  if (!extraEnv) return out;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value !== 'string' || value.includes('\0')) continue;
    if (!key || ENV_KEY_INVALID_PATTERN.test(key)) continue;
    if (BLOCKED_EXTRA_ENV_KEYS.has(key.toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}

function extractErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const obj = record(value);
  if (typeof obj?.message === 'string' && obj.message.trim()) return obj.message.trim();
  return undefined;
}

function appendBounded(current: string, addition: string, limit: number): string {
  if (limit <= 0) return '';
  const combined = current + addition;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

/** Official Gemini CLI (`gemini -p --output-format stream-json`). */
export class GeminiExecutor implements Executor {
  readonly id = 'gemini' as const;
  readonly streamMode = 'parsed' as const;

  private readonly options: GeminiOptions;
  private found?: Command | null;

  constructor(options: GeminiOptions = {}) {
    this.options = options;
  }

  refresh(): void {
    this.found = undefined;
  }

  capabilities(): string[] {
    return ['stream', 'resume', 'cli'];
  }

  command(): Command | undefined {
    if (this.options.command) return this.options.command;
    if (this.found !== undefined) return this.found ?? undefined;
    this.found = findGemini(this.options.pathOverride?.()) ?? null;
    return this.found ?? undefined;
  }

  private modelsForStatus(catalogModels?: ModelOption[]): ModelOption[] {
    if (catalogModels) return cloneModels(catalogModels);
    if (this.options.models) return cloneModels(this.options.models);
    return cloneModels(DEFAULT_GEMINI_MODELS);
  }

  private buildStatus(models: ModelOption[], auth: AuthCheckResult): ExecutorStatus {
    if (auth.state === 'unauthenticated') {
      return { available: false, models, note: auth.detail };
    }
    if (auth.state === 'unknown') {
      return { available: true, models, note: auth.detail };
    }
    return { available: true, models };
  }

  status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = this.modelsForStatus(catalogModels);
    if (!this.command()) {
      return { available: false, models, note: missingCliNote() };
    }
    return this.buildStatus(models, checkAuthSync());
  }

  async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    const models = this.modelsForStatus(catalogModels);
    if (!this.command()) {
      return { available: false, models, note: missingCliNote() };
    }
    return this.buildStatus(models, await this.checkAuthAsync());
  }

  async checkAuthAsync(): Promise<AuthCheckResult> {
    const fromEnv = envAuthResult();
    if (fromEnv) return fromEnv;
    const dir = geminiHomeDir();
    const [oauthState, accountsState] = await Promise.all([
      inspectAuthFileAsync(join(dir, 'oauth_creds.json'), 'oauth'),
      inspectAuthFileAsync(join(dir, 'google_accounts.json'), 'accounts'),
    ]);
    return resolveAuthStates(oauthState, accountsState);
  }

  sessionOf(agentId: string): string | undefined {
    return agentId.match(AGENT_ID_PATTERN)?.[1];
  }

  prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
    extras?: PrepareExtras,
  ): PreparedRun {
    if (!task.model || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Gemini');
    }
    if (resume !== undefined && !SESSION_ID_PATTERN.test(resume)) {
      throw new Error('Некорректный идентификатор сессии Gemini');
    }

    const useStdin = task.prompt.length > STDIN_PROMPT_THRESHOLD || task.prompt.startsWith('-');
    const approvalMode = task.access === 'write' ? 'auto_edit' : 'plan';
    const args = [
      '-p', useStdin ? '' : task.prompt,
      '--output-format', 'stream-json',
      '-m', task.model,
      '--approval-mode', approvalMode,
      ...(resume ? ['--resume', resume] : []),
      ...sanitizeCliFlags(extras?.advanced?.cliFlags),
      ...sanitizeMcpArgs(extras?.mcpConfig?.args),
    ];
    const cleanup = chainCleanup(extras?.mcpConfig?.cleanup);

    return {
      args,
      stdin: useStdin ? task.prompt : undefined,
      env: childEnvRecord(extras?.mcpConfig?.env),
      agentId: resume ? `gemini:${resume}` : undefined,
      output: createGeminiParser(onAgent, captureLimit),
      ...(cleanup ? { cleanup } : {}),
    };
  }
}

function createGeminiParser(onAgent: (agentId: string) => void, captureLimit: number): OutputParser {
  const pendingLimit = Math.max(8_000_000, captureLimit * 6);
  let pending = '';
  let seenJsonEvent = false;
  let reportedSession = false;
  let assistantText = '';
  let plainText = '';
  let finalResponse: string | undefined;
  let resultStatus: string | undefined;
  let structuredError: string | undefined;
  let usage: TaskUsage | undefined;

  const nonNeg = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

  const captureUsage = (ev: Record<string, unknown>) => {
    const stats = record(ev.stats) ?? record(ev.usageMetadata) ?? record(ev.usage);
    if (!stats) return;
    let inputTokens = nonNeg(stats.input_tokens ?? stats.promptTokenCount ?? stats.input);
    let outputTokens = nonNeg(stats.output_tokens ?? stats.candidatesTokenCount ?? stats.output);
    let cachedTokens = nonNeg(stats.cached ?? stats.cachedContentTokenCount ?? stats.cached_tokens);
    const models = record(stats.models);
    if (models && inputTokens === undefined && outputTokens === undefined) {
      let inSum = 0;
      let outSum = 0;
      let cacheSum = 0;
      let found = false;
      for (const mRaw of Object.values(models)) {
        const m = record(record(mRaw)?.tokens);
        if (!m) continue;
        const mi = nonNeg(m.prompt ?? m.input);
        const mo = nonNeg(m.candidates ?? m.output);
        const mc = nonNeg(m.cached);
        if (mi !== undefined || mo !== undefined) {
          found = true;
          inSum += mi ?? 0;
          outSum += mo ?? 0;
          cacheSum += mc ?? 0;
        }
      }
      if (found) {
        inputTokens = inSum;
        outputTokens = outSum;
        cachedTokens = cacheSum;
      }
    }
    if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined) {
      usage = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      };
    }
  };

  const emitDelta = (delta: string) => {
    if (!delta) return;
    parser.onStreamDelta?.(delta);
  };

  const reportSession = (candidate: unknown) => {
    if (reportedSession || typeof candidate !== 'string' || !SESSION_ID_PATTERN.test(candidate)) return;
    reportedSession = true;
    onAgent(`gemini:${candidate}`);
  };

  const handleAssistantContent = (event: Record<string, unknown>) => {
    if (typeof event.content !== 'string' || event.content.length === 0) return;
    const clean = stripAnsi(event.content);
    if (!clean) return;
    if (event.delta === true) {
      assistantText = appendBounded(assistantText, clean, captureLimit);
      emitDelta(clean);
      return;
    }
    if (assistantText.length > 0 && clean.startsWith(assistantText)) {
      const suffix = clean.slice(assistantText.length);
      assistantText = clean.length > captureLimit ? clean.slice(-captureLimit) : clean;
      emitDelta(suffix);
      return;
    }
    assistantText = appendBounded(assistantText, clean, captureLimit);
    emitDelta(clean);
  };

  const handleJsonEvent = (event: Record<string, unknown>): boolean => {
    const type = event.type;
    if (typeof type !== 'string') return false;
    seenJsonEvent = true;

    if (type === 'init') {
      reportSession(event.session_id);
      return true;
    }
    if (type === 'message') {
      reportSession(event.session_id);
      if (event.role === 'assistant') handleAssistantContent(event);
      return true;
    }
    if (type === 'error') {
      const severity = typeof event.severity === 'string' ? event.severity.toLowerCase() : 'error';
      if (severity !== 'warning') {
        structuredError = extractErrorMessage(event.message) ?? extractErrorMessage(event.error) ?? 'Gemini CLI сообщил об ошибке';
      }
      return true;
    }
    if (type === 'result') {
      reportSession(event.session_id);
      captureUsage(event);
      if (typeof event.status === 'string') resultStatus = event.status.toLowerCase();
      if (typeof event.response === 'string') {
        const clean = stripAnsi(event.response);
        finalResponse = clean.length > captureLimit ? clean.slice(-captureLimit) : clean;
        if (!assistantText && clean) emitDelta(clean);
      }
      const errMsg = extractErrorMessage(event.error);
      if (errMsg) structuredError = errMsg;
      return true;
    }
    return true;
  };

  const handlePlainLine = (cleanLine: string) => {
    if (!cleanLine.trim()) return;
    const addition = plainText ? `\n${cleanLine}` : cleanLine;
    plainText = appendBounded(plainText, addition, captureLimit);
    if (!seenJsonEvent) emitDelta(addition);
  };

  const processLine = (rawLine: string) => {
    const clean = stripAnsi(rawLine);
    const trimmed = clean.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = record(JSON.parse(trimmed));
    } catch {
      handlePlainLine(clean);
      return;
    }
    if (!parsed || !handleJsonEvent(parsed)) {
      handlePlainLine(clean);
    }
  };

  const feed = (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(-pendingLimit);
    for (const line of lines) processLine(line);
  };

  const parser: OutputParser = {
    onStdout: feed,
    bindStreamDelta(emit) {
      parser.onStreamDelta = emit;
    },
    last() {
      const value = seenJsonEvent ? (finalResponse ?? assistantText) : plainText;
      return stripAnsi(value).trim() || undefined;
    },
    finish(code, _stdout, stderr) {
      if (pending.length > 0) feed('\n');
      const telemetry = usage ? { usage } : {};
      if (code === 0 && resultStatus !== 'error' && !structuredError) {
        const text = seenJsonEvent ? (finalResponse ?? assistantText) : plainText;
        return { ok: true, text: stripAnsi(text).trim(), ...telemetry };
      }
      const classified = cliFailureFromError('gemini', structuredError, stderr);
      if (classified) return { ...classified, ...telemetry };
      const detail = stripAnsi(structuredError ?? stderr).trim().slice(-2_000);
      return {
        ok: false,
        text: detail || `Gemini CLI завершился с ошибкой (код ${code ?? 'неизвестен'})`,
        ...telemetry,
      };
    },
  };

  return parser;
}
