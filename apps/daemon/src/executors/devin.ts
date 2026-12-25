// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_CLI_FLAGS, type ModelOption, type RateLimitWindow, type Task, type TaskUsage } from '@land/protocol';
import { cliFailureFromError, stripAnsi } from '../ansi.ts';
import { record } from '../json-store.ts';
import { findDevin, sanitizedChildEnv } from './files.ts';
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
const SESSION_ID_PATTERN = /^[0-9a-z][0-9a-z_-]{7,127}$/i;
const AGENT_ID_PATTERN = /^devin:([0-9a-z][0-9a-z_-]{7,127})$/i;
const ALLOWED_FLAGS = new Set(ALLOWED_CLI_FLAGS.devin);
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
  'DEVIN_API_KEY',
]);

const DEFAULT_DEVIN_MODELS: readonly ModelOption[] = Object.freeze([
  Object.freeze({ id: 'swe-2.1', label: 'SWE-2.1', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' }),
  Object.freeze({ id: 'swe-2.1-ultrafast', label: 'SWE-2.1 Ultrafast' }),
  Object.freeze({ id: 'swe2', label: 'SWE-2', efforts: ['medium', 'high', 'max'] }),
]);

export interface DevinOptions {
  /** Override the CLI command, e.g. a fake executable in tests. */
  command?: Command;
  pathOverride?: () => string | undefined;
  models?: ModelOption[];
  /** Override config directory for credential existence checks in tests. */
  dataDir?: string;
}

function cloneModels(models: readonly ModelOption[]): ModelOption[] {
  return models.map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {}),
  }));
}

function devinCredentialsPath(overrideDir?: string): string {
  if (overrideDir) return join(overrideDir, 'credentials.toml');
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'devin', 'credentials.toml');
  }
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg ? xdg : join(homedir(), '.local', 'share');
  return join(base, 'devin', 'credentials.toml');
}

function missingCliNote(): string {
  const hint = getProviderHint('devin');
  const binary = process.platform === 'win32' ? 'devin.exe или devin.cmd' : 'devin';
  return `Devin CLI (${binary}) не найден. Установите: ${hint.install}`;
}

function unauthenticatedNote(): string {
  return `Авторизация Devin CLI не найдена. ${getProviderHint('devin').login}`;
}

function envAuthResult(): AuthCheckResult | undefined {
  if (process.env.DEVIN_API_KEY?.trim()) {
    return { state: 'authenticated', authMode: 'api-key', detail: 'Задана переменная среды DEVIN_API_KEY' };
  }
  return undefined;
}

function checkCredentialsSync(filePath: string): AuthCheckResult {
  try {
    const info = statSync(filePath);
    if (info.isFile() && info.size > 0) {
      return { state: 'authenticated', authMode: 'subscription-cli', detail: 'Найден локальный профиль Devin CLI (credentials.toml)' };
    }
    return { state: 'unauthenticated', authMode: 'unknown', detail: unauthenticatedNote() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { state: 'unauthenticated', authMode: 'unknown', detail: unauthenticatedNote() };
    }
    return { state: 'unknown', authMode: 'unknown', detail: 'Не удалось проверить файл авторизации Devin CLI' };
  }
}

async function checkCredentialsAsync(filePath: string): Promise<AuthCheckResult> {
  try {
    const info = await stat(filePath);
    if (info.isFile() && info.size > 0) {
      return { state: 'authenticated', authMode: 'subscription-cli', detail: 'Найден локальный профиль Devin CLI (credentials.toml)' };
    }
    return { state: 'unauthenticated', authMode: 'unknown', detail: unauthenticatedNote() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { state: 'unauthenticated', authMode: 'unknown', detail: unauthenticatedNote() };
    }
    return { state: 'unknown', authMode: 'unknown', detail: 'Не удалось проверить файл авторизации Devin CLI' };
  }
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

function childEnvRecord(extraEnv?: Record<string, string>, effort?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    if (typeof value === 'string') out[key] = value;
  }
  if (effort && /^[a-z]{2,12}$/i.test(effort)) {
    out.DEVIN_REASONING_EFFORT = effort.toLowerCase();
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

function nonNegNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractUsage(raw: unknown): TaskUsage | undefined {
  const obj = record(raw);
  if (!obj) return undefined;
  const inputTokens = nonNegNum(obj.input_tokens ?? obj.inputTokens ?? obj.prompt_tokens);
  const outputTokens = nonNegNum(obj.output_tokens ?? obj.outputTokens ?? obj.completion_tokens);
  const cachedTokens = nonNegNum(obj.cached_tokens ?? obj.cachedTokens ?? obj.cache_read_input_tokens);
  const costUsd = nonNegNum(obj.cost_usd ?? obj.total_cost_usd ?? obj.costUsd);
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined && costUsd === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function extractRateLimitWindow(raw: unknown): RateLimitWindow | undefined {
  const obj = record(raw);
  if (!obj) return undefined;
  const usedPct = nonNegNum(obj.used_percent ?? obj.usedPercent ?? (typeof obj.utilization === 'number' ? obj.utilization * 100 : undefined));
  const used = nonNegNum(obj.used);
  const limit = nonNegNum(obj.limit);
  const rawReset = obj.resets_at ?? obj.resetsAt;
  const resetsAt = typeof rawReset === 'number' && Number.isFinite(rawReset)
    ? (rawReset < 1e12 ? rawReset * 1000 : rawReset)
    : (typeof rawReset === 'string' && Number.isFinite(Date.parse(rawReset)) ? Date.parse(rawReset) : undefined);
  if (usedPct === undefined && (used === undefined || limit === undefined)) return undefined;
  const id = typeof obj.id === 'string' && obj.id ? obj.id : 'devin-quota';
  const label = typeof obj.label === 'string' && obj.label ? obj.label : 'Квота Devin';
  return {
    id,
    label,
    ...(usedPct !== undefined ? { usedPercent: Math.min(100, Math.round(usedPct)) } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined ? { limit } : {}),
    unit: usedPct !== undefined ? 'percent' : 'credits',
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    source: 'cli-live',
  };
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

/** Official Devin CLI (`devin --json -p`) supporting SWE-2.1 models with native authentication only. */
export class DevinExecutor implements Executor {
  readonly id = 'devin' as const;
  readonly streamMode = 'parsed' as const;

  private readonly options: DevinOptions;
  private found?: Command | null;

  constructor(options: DevinOptions = {}) {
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
    this.found = findDevin(this.options.pathOverride?.()) ?? null;
    return this.found ?? undefined;
  }

  private modelsForStatus(catalogModels?: ModelOption[]): ModelOption[] {
    if (catalogModels) return cloneModels(catalogModels);
    if (this.options.models) return cloneModels(this.options.models);
    return cloneModels(DEFAULT_DEVIN_MODELS);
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
    const fromEnv = envAuthResult();
    if (fromEnv) return this.buildStatus(models, fromEnv);
    return this.buildStatus(models, checkCredentialsSync(devinCredentialsPath(this.options.dataDir)));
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
    return checkCredentialsAsync(devinCredentialsPath(this.options.dataDir));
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
      throw new Error('Некорректный ID модели Devin');
    }
    if (resume !== undefined && !SESSION_ID_PATTERN.test(resume)) {
      throw new Error('Некорректный идентификатор сессии Devin');
    }

    const useStdin = task.prompt.length > STDIN_PROMPT_THRESHOLD || task.prompt.startsWith('-');
    const permissionMode = task.access === 'write' ? 'accept-edits' : 'normal';
    const args = [
      '--json',
      '--model', task.model,
      '--permission-mode', permissionMode,
      ...(resume ? ['--resume', resume] : []),
      ...sanitizeCliFlags(extras?.advanced?.cliFlags),
      '-p', useStdin ? '' : task.prompt,
    ];

    return {
      args,
      stdin: useStdin ? task.prompt : undefined,
      env: childEnvRecord(extras?.mcpConfig?.env, task.effort),
      agentId: resume ? `devin:${resume}` : undefined,
      output: createDevinParser(onAgent, captureLimit),
      ...(extras?.mcpConfig?.cleanup ? { cleanup: extras.mcpConfig.cleanup } : {}),
    };
  }
}

function createDevinParser(onAgent: (agentId: string) => void, captureLimit: number): OutputParser {
  const pendingLimit = Math.max(8_000_000, captureLimit * 6);
  let pending = '';
  let seenJson = false;
  let reportedSession = false;
  let assistantText = '';
  let plainText = '';
  let finalResponse: string | undefined;
  let structuredError: string | undefined;
  let usage: TaskUsage | undefined;
  const rateLimitWindows: RateLimitWindow[] = [];
  let boundEmit: ((delta: string) => void) | undefined;

  const emitDelta = (delta: string) => {
    if (!delta) return;
    const handler = boundEmit ?? parser.onStreamDelta;
    handler?.(delta);
  };

  const reportSession = (candidate: unknown) => {
    if (reportedSession || typeof candidate !== 'string' || !SESSION_ID_PATTERN.test(candidate)) return;
    reportedSession = true;
    onAgent(`devin:${candidate}`);
  };

  const recordWindow = (raw: unknown) => {
    const win = extractRateLimitWindow(raw);
    if (!win) return;
    const idx = rateLimitWindows.findIndex((w) => w.id === win.id);
    if (idx >= 0) rateLimitWindows[idx] = win;
    else rateLimitWindows.push(win);
  };

  const handleEvent = (ev: Record<string, unknown>): boolean => {
    seenJson = true;
    reportSession(ev.session_id ?? ev.sessionId);

    const parsedUsage = extractUsage(ev.usage);
    if (parsedUsage) {
      const merged: TaskUsage = { ...usage };
      if (parsedUsage.inputTokens !== undefined) merged.inputTokens = parsedUsage.inputTokens;
      if (parsedUsage.outputTokens !== undefined) merged.outputTokens = parsedUsage.outputTokens;
      if (parsedUsage.cachedTokens !== undefined) merged.cachedTokens = parsedUsage.cachedTokens;
      if (parsedUsage.costUsd !== undefined) merged.costUsd = parsedUsage.costUsd;
      usage = merged;
    }

    if (ev.rate_limit) recordWindow(ev.rate_limit);
    if (ev.rate_limit_info) recordWindow(ev.rate_limit_info);

    const type = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
    if (type === 'error' || ev.status === 'error' || ev.status === 'failed') {
      structuredError = extractErrorMessage(ev.error) ?? extractErrorMessage(ev.message) ?? 'Devin CLI сообщил об ошибке';
      return true;
    }
    const errMsg = extractErrorMessage(ev.error);
    if (errMsg) structuredError = errMsg;

    const delta = typeof ev.delta === 'string' ? ev.delta : undefined;
    if (delta) {
      const clean = stripAnsi(delta);
      if (clean) {
        assistantText = appendBounded(assistantText, clean, captureLimit);
        emitDelta(clean);
      }
      return true;
    }

    const content = typeof ev.content === 'string'
      ? ev.content
      : typeof ev.text === 'string'
        ? ev.text
        : undefined;
    if (content && type !== 'result') {
      const clean = stripAnsi(content);
      if (clean) {
        assistantText = appendBounded(assistantText, clean, captureLimit);
        emitDelta(clean);
      }
      return true;
    }

    const resultField = typeof ev.result === 'string'
      ? ev.result
      : typeof ev.response === 'string'
        ? ev.response
        : typeof ev.output === 'string'
          ? ev.output
          : (type === 'result' && content ? content : undefined);
    if (resultField !== undefined) {
      const clean = stripAnsi(resultField);
      finalResponse = clean.length > captureLimit ? clean.slice(-captureLimit) : clean;
      if (!assistantText && clean) emitDelta(clean);
      return true;
    }

    return true;
  };

  const handlePlainLine = (cleanLine: string) => {
    if (!cleanLine.trim()) return;
    const addition = plainText ? `\n${cleanLine}` : cleanLine;
    plainText = appendBounded(plainText, addition, captureLimit);
    if (!seenJson) emitDelta(addition);
  };

  const processLine = (rawLine: string) => {
    const clean = stripAnsi(rawLine);
    const trimmed = clean.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('{')) {
      handlePlainLine(clean);
      return;
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = record(JSON.parse(trimmed));
    } catch {
      handlePlainLine(clean);
      return;
    }
    if (!parsed || !handleEvent(parsed)) {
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
      boundEmit = emit;
    },
    last() {
      const value = seenJson ? (finalResponse ?? assistantText) : plainText;
      return stripAnsi(value).trim() || undefined;
    },
    finish(code, _stdout, stderr) {
      if (pending.length > 0) feed('\n');
      const extrasMeta = {
        ...(usage ? { usage } : {}),
        ...(rateLimitWindows.length > 0 ? { rateLimitWindows: [...rateLimitWindows] } : {}),
      };
      if (code === 0 && !structuredError) {
        const text = seenJson ? (finalResponse ?? assistantText) : plainText;
        return { ok: true, text: stripAnsi(text).trim(), ...extrasMeta };
      }
      const classified = cliFailureFromError('devin auth', structuredError, stderr);
      if (classified) return { ...classified, ...extrasMeta };
      const detail = stripAnsi(structuredError ?? stderr).trim().slice(-2_000);
      return {
        ok: false,
        text: detail || `Devin CLI завершился с ошибкой (код ${code ?? 'неизвестен'})`,
        ...extrasMeta,
      };
    },
  };

  return parser;
}
