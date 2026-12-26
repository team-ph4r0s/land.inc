// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import {
  DEFAULT_SETTINGS,
  EXECUTOR_IDS,
  type Executor,
  type LandSettings,
  type LimitSource,
  type ModelUsageEntry,
  type ProviderAuthMode,
  type ProviderQuotaSnapshot,
  type RateLimitWindow,
  type TaskUsage,
} from '@land/protocol';
import { readJson, record, writeJson } from './json-store.ts';
import { maskSecrets } from './mcp.ts';
import { isRateLimitText, resolveEffectiveOrchestration } from './orchestration-policy.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const MAX_LEDGER_ENTRIES = 2_000;
const MAX_MODEL_WINDOWS = 200;
const MAX_OBSERVED_KEYS = 500;
const NEAR_LIMIT_PERCENT = 80;
const MAX_ERROR_CHARS = 200;

interface UsageLedgerEntry {
  at: number;
  executor: Executor;
  model: string;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  rateLimited?: boolean;
  error?: string;
}

interface StoredCooldown {
  until: number;
  reason?: string;
  model?: string;
}

interface PersistedUsageFile {
  version: 1;
  entries: UsageLedgerEntry[];
  windows?: Partial<Record<Executor, RateLimitWindow[]>>;
  cooldowns?: Partial<Record<Executor, StoredCooldown>>;
}

export interface QuotaServiceOptions {
  file?: string | null;
  settings?: () => LandSettings;
  onChange?: (snapshots: ProviderQuotaSnapshot[]) => void;
  demo?: boolean;
  now?: () => number;
}

export interface RecordRunInput {
  executor: Executor;
  model: string;
  ok: boolean;
  usage?: TaskUsage;
  error?: string;
  rateLimited?: boolean;
  retryAfterMs?: number;
  windows?: RateLimitWindow[];
  at?: number;
}

const VALID_EXECUTORS = new Set<string>(EXECUTOR_IDS);
const VALID_LIMIT_SOURCES = new Set<LimitSource>(['cli-live', 'local-session', 'unlimited', 'unavailable']);
const VALID_WINDOW_UNITS = new Set<NonNullable<RateLimitWindow['unit']>>(['requests', 'tokens', 'credits', 'percent']);

function safeNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function safePercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function sanitizeError(raw?: string): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const trimmed = maskSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, MAX_ERROR_CHARS) : undefined;
}

function sanitizeEntry(item: unknown): UsageLedgerEntry | undefined {
  const e = record(item);
  if (!e || typeof e.at !== 'number' || !Number.isFinite(e.at)) return undefined;
  if (typeof e.executor !== 'string' || !VALID_EXECUTORS.has(e.executor)) return undefined;
  if (typeof e.model !== 'string') return undefined;
  const model = e.model.trim() || 'default';
  const ok = typeof e.ok === 'boolean' ? e.ok : true;
  const error = !ok && typeof e.error === 'string' ? sanitizeError(e.error) : undefined;
  return {
    at: e.at,
    executor: e.executor as Executor,
    model,
    ok,
    inputTokens: safeNum(e.inputTokens),
    outputTokens: safeNum(e.outputTokens),
    cachedTokens: safeNum(e.cachedTokens),
    costUsd: safeNum(e.costUsd),
    ...(e.rateLimited === true ? { rateLimited: true } : {}),
    ...(error ? { error } : {}),
  };
}

function validUsageFile(value: unknown): value is PersistedUsageFile {
  const data = record(value);
  if (!data || data.version !== 1 || !Array.isArray(data.entries)) return false;
  if (data.windows !== undefined && !record(data.windows)) return false;
  if (data.cooldowns !== undefined && !record(data.cooldowns)) return false;
  return true;
}

function cloneWindow(w: RateLimitWindow): RateLimitWindow {
  return { ...w };
}

function sanitizeWindow(raw: RateLimitWindow): RateLimitWindow {
  const used = typeof raw.used === 'number' && Number.isFinite(raw.used) ? Math.max(0, raw.used) : undefined;
  const limit = typeof raw.limit === 'number' && Number.isFinite(raw.limit) ? Math.max(0, raw.limit) : undefined;
  const pct = raw.usedPercent !== undefined
    ? safePercent(raw.usedPercent)
    : (used !== undefined && limit !== undefined && limit > 0
      ? safePercent((used / limit) * 100)
      : undefined);
  const unit = typeof raw.unit === 'string' && VALID_WINDOW_UNITS.has(raw.unit as NonNullable<RateLimitWindow['unit']>)
    ? raw.unit as NonNullable<RateLimitWindow['unit']>
    : undefined;
  const source: LimitSource = typeof raw.source === 'string' && VALID_LIMIT_SOURCES.has(raw.source as LimitSource)
    ? raw.source as LimitSource
    : 'cli-live';
  const resetsAt = typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? raw.resetsAt : undefined;
  return {
    id: String(raw.id || 'window').slice(0, 64),
    label: String(raw.label || 'Лимит').slice(0, 80),
    ...(pct !== undefined ? { usedPercent: pct } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(unit ? { unit } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    source,
  };
}

function sanitizeWindowMaybe(raw: unknown): RateLimitWindow | undefined {
  const rec = record(raw);
  if (!rec) return undefined;
  if (rec.id !== undefined && typeof rec.id !== 'string' && typeof rec.id !== 'number') return undefined;
  return sanitizeWindow(rec as unknown as RateLimitWindow);
}

/** Passive, ToS-compliant quota and usage tracker backed strictly by official CLI telemetry and local counters. */
export class QuotaService {
  private readonly file: string | null;
  private readonly getSettings: () => LandSettings;
  private readonly onChange?: (snapshots: ProviderQuotaSnapshot[]) => void;
  private readonly nowFn: () => number;
  private readonly sessionStartAt: number;
  private entries: UsageLedgerEntry[] = [];
  private cliWindows = new Map<Executor, RateLimitWindow[]>();
  private modelWindows = new Map<string, RateLimitWindow[]>();
  private windowObservedAt = new Map<string, number>();
  private cooldowns = new Map<Executor, StoredCooldown>();
  private authModes = new Map<Executor, ProviderAuthMode>();

  constructor(options: QuotaServiceOptions = {}) {
    this.file = options.file ?? null;
    this.getSettings = options.settings ?? (() => DEFAULT_SETTINGS);
    this.onChange = options.onChange;
    this.nowFn = options.now ?? (() => Date.now());
    this.sessionStartAt = this.nowFn();
    this.authModes.set('ollama', 'local');

    if (options.demo) {
      this.seedDemoData();
      return;
    }

    if (this.file) {
      try {
        const loaded = readJson(this.file, validUsageFile);
        if (loaded) {
          this.entries = loaded.entries
            .map(sanitizeEntry)
            .filter((e): e is UsageLedgerEntry => e !== undefined)
            .slice(-MAX_LEDGER_ENTRIES);
          const now = this.nowFn();
          if (loaded.windows && typeof loaded.windows === 'object') {
            for (const id of EXECUTOR_IDS) {
              const list = loaded.windows[id];
              if (Array.isArray(list)) {
                const sanitized = list
                  .map(sanitizeWindowMaybe)
                  .filter((w): w is RateLimitWindow => w !== undefined);
                if (sanitized.length > 0) this.cliWindows.set(id, sanitized);
              }
            }
          }
          if (loaded.cooldowns && typeof loaded.cooldowns === 'object') {
            for (const id of EXECUTOR_IDS) {
              const cd = record(loaded.cooldowns[id]);
              if (cd && typeof cd.until === 'number' && Number.isFinite(cd.until) && cd.until > now) {
                this.cooldowns.set(id, {
                  until: cd.until,
                  reason: typeof cd.reason === 'string' ? sanitizeError(cd.reason) : undefined,
                  model: typeof cd.model === 'string' ? cd.model : undefined,
                });
              }
            }
          }
          this.prune(now);
        }
      } catch {
        /* Start with an empty ledger if the previous file cannot be parsed. */
      }
    }
  }

  private seedDemoData(): void {
    const now = this.nowFn();
    const min = 60_000;
    this.authModes.set('claude', 'subscription-cli');
    this.authModes.set('codex', 'subscription-cli');
    this.authModes.set('antigravity', 'subscription-cli');
    this.authModes.set('gemini', 'subscription-cli');
    this.authModes.set('ollama', 'local');
    this.authModes.set('devin', 'subscription-cli');

    this.entries = [
      { at: now - 42 * min, executor: 'codex', model: 'gpt-5.4', ok: true, inputTokens: 6_200, outputTokens: 1_900, cachedTokens: 1_200, costUsd: 0 },
      { at: now - 18 * min, executor: 'codex', model: 'gpt-5.3-codex', ok: true, inputTokens: 4_800, outputTokens: 2_100, cachedTokens: 0, costUsd: 0 },
      { at: now - 35 * min, executor: 'gemini', model: 'gemini-2.5-pro', ok: true, inputTokens: 5_400, outputTokens: 1_800, cachedTokens: 0, costUsd: 0 },
      { at: now - 25 * min, executor: 'gemini', model: 'gemini-2.5-pro', ok: true, inputTokens: 4_100, outputTokens: 1_600, cachedTokens: 0, costUsd: 0 },
      { at: now - 14 * min, executor: 'gemini', model: 'gemini-2.5-flash', ok: true, inputTokens: 2_200, outputTokens: 900, cachedTokens: 0, costUsd: 0 },
      { at: now - 6 * min, executor: 'gemini', model: 'gemini-2.5-pro', ok: true, inputTokens: 1_800, outputTokens: 600, cachedTokens: 0, costUsd: 0 },
      { at: now - 22 * min, executor: 'devin', model: 'swe-2.1', ok: true, inputTokens: 7_400, outputTokens: 2_800, cachedTokens: 0, costUsd: 0 },
      { at: now - 9 * min, executor: 'devin', model: 'swe-2.1', ok: true, inputTokens: 2_900, outputTokens: 1_100, cachedTokens: 0, costUsd: 0 },
      { at: now - 55 * min, executor: 'claude', model: 'claude-sonnet-4-6', ok: true, inputTokens: 3_600, outputTokens: 1_200, cachedTokens: 800, costUsd: 0.04 },
      { at: now - 12 * min, executor: 'ollama', model: 'qwen2.5-coder:7b', ok: true, inputTokens: 1_900, outputTokens: 750, cachedTokens: 0, costUsd: 0 },
    ];

    this.cliWindows.set('codex', [
      { id: 'codex-5h', label: 'Окно 5 ч', usedPercent: 28, unit: 'percent', resetsAt: now + 185 * min, source: 'cli-live' },
      { id: 'codex-7d', label: 'Неделя', usedPercent: 14, unit: 'percent', resetsAt: now + 5 * DAY_MS, source: 'cli-live' },
    ]);
    this.cliWindows.set('claude', [
      { id: 'claude-5h', label: 'Окно 5 ч', usedPercent: 19, unit: 'percent', resetsAt: now + 210 * min, source: 'cli-live' },
    ]);
  }

  private prune(now: number): void {
    const cutoff = now - DAY_MS;
    if (this.entries.length > 0) {
      this.entries = this.entries.filter((e) => e.at >= cutoff).slice(-MAX_LEDGER_ENTRIES);
    }
    for (const [ex, cd] of this.cooldowns) {
      if (cd.until <= now) this.cooldowns.delete(ex);
    }
    for (const [ex, list] of this.cliWindows) {
      const fresh = list.filter((w) => w.resetsAt === undefined || w.resetsAt > now);
      if (fresh.length > 0) this.cliWindows.set(ex, fresh);
      else this.cliWindows.delete(ex);
      for (const w of list) {
        if (w.resetsAt !== undefined && w.resetsAt <= now) {
          this.windowObservedAt.delete(`${ex}:${w.id}`);
        }
      }
    }
    for (const [key, list] of this.modelWindows) {
      const fresh = list.filter((w) => w.resetsAt === undefined || w.resetsAt > now);
      if (fresh.length > 0) this.modelWindows.set(key, fresh);
      else this.modelWindows.delete(key);
    }
    while (this.modelWindows.size > MAX_MODEL_WINDOWS) {
      const oldest = this.modelWindows.keys().next().value;
      if (oldest === undefined) break;
      this.modelWindows.delete(oldest);
    }
    while (this.windowObservedAt.size > MAX_OBSERVED_KEYS) {
      const oldest = this.windowObservedAt.keys().next().value;
      if (oldest === undefined) break;
      this.windowObservedAt.delete(oldest);
    }
  }

  private persist(): void {
    if (!this.file) return;
    const windows: Partial<Record<Executor, RateLimitWindow[]>> = {};
    for (const [ex, list] of this.cliWindows) {
      if (list.length > 0) windows[ex] = list.map(cloneWindow);
    }
    const cooldowns: Partial<Record<Executor, StoredCooldown>> = {};
    for (const [ex, cd] of this.cooldowns) {
      cooldowns[ex] = { ...cd };
    }
    try {
      writeJson(this.file, { version: 1, entries: this.entries, windows, cooldowns }, validUsageFile);
    } catch {
      /* Disk full or read-only directory must not crash active task execution. */
    }
  }

  private emit(now = this.nowFn()): void {
    this.onChange?.(this.snapshots(now));
  }

  setProviderAuthMode(executor: Executor, authMode: ProviderAuthMode): void {
    if (!VALID_EXECUTORS.has(executor)) return;
    if (this.authModes.get(executor) === authMode) return;
    this.authModes.set(executor, authMode);
  }

  recordRun(input: RecordRunInput): void {
    const now = input.at ?? this.nowFn();
    this.prune(now);

    const model = input.model.trim() || 'default';
    const isRateLimit = Boolean(input.rateLimited || (!input.ok && input.error && isRateLimitText(input.error)));
    const entry: UsageLedgerEntry = {
      at: now,
      executor: input.executor,
      model,
      ok: input.ok,
      inputTokens: safeNum(input.usage?.inputTokens),
      outputTokens: safeNum(input.usage?.outputTokens),
      cachedTokens: safeNum(input.usage?.cachedTokens),
      costUsd: safeNum(input.usage?.costUsd),
      ...(isRateLimit ? { rateLimited: true } : {}),
      ...(!input.ok && input.error ? { error: sanitizeError(input.error) } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_LEDGER_ENTRIES) {
      this.entries = this.entries.slice(-MAX_LEDGER_ENTRIES);
    }

    if (input.windows?.length) {
      this.mergeWindows(input.executor, input.windows, model, now);
    }
    if (isRateLimit) {
      this.applyCooldown(input.executor, model, input.error ?? 'Исчерпан лимит запросов', input.retryAfterMs, now);
    }

    this.persist();
    this.emit(now);
  }

  recordCliWindows(executor: Executor, windows: RateLimitWindow[], model?: string, at?: number, observedAt?: number): void {
    if (!windows.length) return;
    const now = at ?? this.nowFn();
    const seenAt = typeof observedAt === 'number' && Number.isFinite(observedAt) ? observedAt : now;
    this.prune(now);
    this.mergeWindows(executor, windows, model, seenAt);
    this.persist();
    this.emit(now);
  }

  recordRateLimit(executor: Executor, model: string | undefined, reason: string, retryAfterMs?: number, at?: number): void {
    const now = at ?? this.nowFn();
    this.prune(now);
    this.applyCooldown(executor, model, reason, retryAfterMs, now);
    this.persist();
    this.emit(now);
  }

  private mergeWindows(executor: Executor, incoming: readonly RateLimitWindow[], model?: string, observedAt?: number): void {
    const sanitized = incoming
      .map(sanitizeWindowMaybe)
      .filter((w): w is RateLimitWindow => w !== undefined);
    if (!sanitized.length) return;
    const byId = new Map<string, RateLimitWindow>((this.cliWindows.get(executor) ?? []).map((w) => [w.id, w]));
    const accepted: RateLimitWindow[] = [];
    for (const w of sanitized) {
      const obsKey = `${executor}:${w.id}`;
      const prevObs = this.windowObservedAt.get(obsKey);
      if (observedAt !== undefined && prevObs !== undefined && observedAt < prevObs) {
        continue;
      }
      if (observedAt !== undefined) {
        if (this.windowObservedAt.has(obsKey)) this.windowObservedAt.delete(obsKey);
        this.windowObservedAt.set(obsKey, observedAt);
      }
      byId.set(w.id, w);
      accepted.push(w);
    }
    if (!accepted.length) return;
    this.cliWindows.set(executor, [...byId.values()]);

    if (model) {
      const key = `${executor}:${model}`;
      const modelById = new Map<string, RateLimitWindow>((this.modelWindows.get(key) ?? []).map((w) => [w.id, w]));
      for (const w of accepted) modelById.set(w.id, w);
      if (this.modelWindows.has(key)) this.modelWindows.delete(key);
      this.modelWindows.set(key, [...modelById.values()]);
    }
  }

  private applyCooldown(executor: Executor, model: string | undefined, reason: string, retryAfterMs: number | undefined, now: number): void {
    const policy = resolveEffectiveOrchestration(this.getSettings());
    const fallbackMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(15_000, policy.defaultCooldownSec * 1_000));
    const waitMs = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(MAX_RETRY_AFTER_MS, Math.max(5_000, retryAfterMs))
      : fallbackMs;
    const nextUntil = now + waitMs;
    const prev = this.cooldowns.get(executor);
    if (!prev || nextUntil > prev.until) {
      this.cooldowns.set(executor, { until: nextUntil, reason: sanitizeError(reason), model });
    }
  }

  cooldownRemainingMs(executor: Executor, now = this.nowFn()): number {
    const cd = this.cooldowns.get(executor);
    if (!cd) return 0;
    const rem = cd.until - now;
    if (rem <= 0) {
      this.cooldowns.delete(executor);
      return 0;
    }
    return rem;
  }

  isCoolingDown(executor: Executor, now = this.nowFn()): boolean {
    return this.cooldownRemainingMs(executor, now) > 0;
  }

  reset(executor?: Executor): void {
    if (executor !== undefined) {
      if (typeof executor !== 'string' || !VALID_EXECUTORS.has(executor)) {
        throw new Error(`Неизвестный исполнитель: ${String(executor)}`);
      }
      this.entries = this.entries.filter((e) => e.executor !== executor);
      this.cliWindows.delete(executor);
      this.cooldowns.delete(executor);
      for (const key of [...this.modelWindows.keys()]) {
        if (key.startsWith(`${executor}:`)) this.modelWindows.delete(key);
      }
      for (const key of [...this.windowObservedAt.keys()]) {
        if (key.startsWith(`${executor}:`)) this.windowObservedAt.delete(key);
      }
    } else {
      this.entries = [];
      this.cliWindows.clear();
      this.modelWindows.clear();
      this.windowObservedAt.clear();
      this.cooldowns.clear();
    }
    this.persist();
    this.emit();
  }

  snapshots(now = this.nowFn()): ProviderQuotaSnapshot[] {
    this.prune(now);
    const policy = resolveEffectiveOrchestration(this.getSettings());
    const hourCutoff = now - HOUR_MS;
    const dayCutoff = now - DAY_MS;

    return EXECUTOR_IDS.map((executor): ProviderQuotaSnapshot => {
      const authMode = this.authModes.get(executor) ?? (executor === 'ollama' ? 'local' : 'unknown');
      const relevant = this.entries.filter((e) => e.executor === executor && e.at >= dayCutoff);

      let requestsHour = 0;
      let requestsDay = 0;
      let inputTokensDay = 0;
      let outputTokensDay = 0;
      const byModel = new Map<string, ModelUsageEntry>();

      for (const e of relevant) {
        requestsDay += 1;
        inputTokensDay += e.inputTokens;
        outputTokensDay += e.outputTokens;
        if (e.at >= hourCutoff) requestsHour += 1;

        let m = byModel.get(e.model);
        if (!m) {
          m = {
            executor,
            model: e.model,
            requestsSession: 0,
            requestsHour: 0,
            requestsDay: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            costUsd: 0,
            windows: (this.modelWindows.get(`${executor}:${e.model}`) ?? []).map(cloneWindow),
          };
          byModel.set(e.model, m);
        }
        m.requestsDay += 1;
        if (e.at >= hourCutoff) m.requestsHour += 1;
        if (e.at >= this.sessionStartAt) m.requestsSession += 1;
        m.inputTokens += e.inputTokens;
        m.outputTokens += e.outputTokens;
        m.cachedTokens = (m.cachedTokens ?? 0) + e.cachedTokens;
        m.costUsd = (m.costUsd ?? 0) + e.costUsd;
        if (!m.lastUsedAt || e.at >= m.lastUsedAt) {
          m.lastUsedAt = e.at;
          if (!e.ok && e.error) m.lastError = e.error;
        }
      }

      const windows: RateLimitWindow[] = (this.cliWindows.get(executor) ?? []).map(cloneWindow);
      const budget = policy.softBudgets[executor];
      if (budget?.hourlyRequests && budget.hourlyRequests > 0) {
        windows.push({
          id: `${executor}-budget-hour`,
          label: 'Мягкий лимит / час',
          used: requestsHour,
          limit: budget.hourlyRequests,
          usedPercent: Math.min(100, Math.round((requestsHour / budget.hourlyRequests) * 100)),
          unit: 'requests',
          source: 'local-session',
        });
      }
      if (budget?.dailyRequests && budget.dailyRequests > 0) {
        windows.push({
          id: `${executor}-budget-day`,
          label: 'Мягкий лимит / сутки',
          used: requestsDay,
          limit: budget.dailyRequests,
          usedPercent: Math.min(100, Math.round((requestsDay / budget.dailyRequests) * 100)),
          unit: 'requests',
          source: 'local-session',
        });
      }

      const cd = this.cooldowns.get(executor);
      const activeCooldown = cd && cd.until > now ? cd : undefined;
      if (activeCooldown?.model) {
        const entry = byModel.get(activeCooldown.model);
        if (entry) entry.rateLimitedUntil = activeCooldown.until;
      }

      const hasCliLive = windows.some((w) => w.source === 'cli-live');
      const maxUsedPct = windows.reduce((max, w) => Math.max(max, w.usedPercent ?? 0), 0);

      let source: LimitSource;
      if (executor === 'ollama') source = 'unlimited';
      else if (hasCliLive) source = 'cli-live';
      else if (requestsDay > 0 || windows.length > 0) source = 'local-session';
      else source = 'unavailable';

      let status: ProviderQuotaSnapshot['status'];
      if (activeCooldown) status = 'cooldown';
      else if (maxUsedPct >= NEAR_LIMIT_PERCENT) status = 'near-limit';
      else if (executor === 'ollama') status = 'unlimited';
      else if (source === 'unavailable') status = 'unknown';
      else status = 'ok';

      let note: string | undefined;
      if (activeCooldown) {
        note = activeCooldown.reason ?? 'Временная пауза после лимита запросов';
      } else if (executor === 'ollama') {
        note = 'Локальный запуск без внешних лимитов провайдера';
      } else if (source === 'cli-live') {
        note = 'Данные получены пассивно из вывода официального CLI';
      } else if (source === 'local-session') {
        note = 'Провайдер не передаёт процент квоты — показан локальный учёт';
      } else {
        note = 'Нет данных об использовании за последние 24 часа';
      }

      return {
        executor,
        authMode,
        status,
        source,
        ...(activeCooldown ? { cooldownUntil: activeCooldown.until, cooldownReason: activeCooldown.reason } : {}),
        requestsHour,
        requestsDay,
        inputTokensDay,
        outputTokensDay,
        windows,
        models: [...byModel.values()].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)),
        updatedAt: now,
        note,
      };
    });
  }
}
