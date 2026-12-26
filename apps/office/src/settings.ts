// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import {
  DEFAULT_ORCHESTRATION,
  EXECUTOR_IDS,
  MCP_IDS,
  type BackupFile,
  type ClientMessage,
  type DeepPartial,
  type DoctorCheck,
  type Executor,
  type LandSettings,
  type McpId,
  type McpStatus,
  type OrchestrationPolicyPreset,
  type ProviderAuthMode,
  type ProviderAuthState,
  type ProviderInfo,
  type RateLimitWindow,
} from '@land/protocol';
import { icon } from './icons';
import { store } from './store';
import {
  esc,
  notifyDesktop,
  requestDesktopNotificationPermission,
  showModal,
  showToast,
} from './ui-kit';
import {
  AUTHORS_LABEL,
  COPYRIGHT_LABEL,
  DONATION_URL,
  LICENSE_SPDX,
  LICENSE_SUMMARY,
  PROVIDER_META,
  REPO_URL,
  detectOs,
  downloadBlob,
  formatBytes,
  formatCountdown,
  formatTokens,
  providerLabel,
  providerShort,
  randomId,
  safeHref,
} from './utils';

export type SettingsSection =
  | 'general'
  | 'providers'
  | 'mcp'
  | 'teams'
  | 'security'
  | 'dns'
  | 'about';

export interface ServerDiagnostics {
  host?: string;
  origin?: string | null;
  port?: number;
  platform?: string;
  node?: string;
  sameOrigin?: boolean;
  uptimeSec?: number;
  memoryRss?: number;
  activeTasks?: number;
}

type DiagnosticsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ServerDiagnostics; fetchedAt: number };

interface FocusSnapshot {
  id: string;
  value?: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  scrollTop: number;
  parentScrollTops: Array<{ el: HTMLElement; top: number }>;
}

interface AckOptions {
  pendingMsg?: string;
  okMsg?: string;
  failMsg: string;
  timeoutMs?: number;
}

const SECTION_ORDER: readonly SettingsSection[] = [
  'general',
  'providers',
  'mcp',
  'teams',
  'security',
  'dns',
  'about',
];

const SECTION_LABELS: Record<SettingsSection, string> = {
  general: 'Общие и интерфейс',
  providers: 'Провайдеры и сканер',
  mcp: 'Инструменты MCP',
  teams: 'Команды и оркестрация',
  security: 'Безопасность и диагностика',
  dns: 'Сеть и DNS',
  about: 'О проекте',
};

const MCP_META: Record<McpId, { name: string; desc: string }> = {
  markitdown: {
    name: 'MarkItDown',
    desc: 'Конвертация документов в Markdown',
  },
  'context-budget': {
    name: 'Context Budget',
    desc: 'Контроль объёма текста и лимитов контекста',
  },
  'strategic-compact': {
    name: 'Strategic Compact',
    desc: 'Сжатие длинных цепочек рассуждений',
  },
  'agentic-shield': {
    name: 'Agentic Shield',
    desc: 'Проверка и защита от опасных команд',
  },
};

const CAPABILITY_LABEL: Record<string, string> = {
  stream: 'Потоковый вывод',
  streaming: 'Потоковый вывод',
  cli: 'CLI',
  resume: 'Продолжение сессий',
  'local-http': 'Локальный HTTP',
  'read-only': 'Только чтение',
  write: 'Редактирование файлов',
  mcp: 'Поддержка MCP',
  vision: 'Изображения',
  tools: 'Инструменты',
};

const PLATFORM_LABEL: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
const VALID_BACKUP_VERSIONS = new Set(['1.5', '2.0']);
const OFFLINE_MESSAGE = 'Нет соединения с демоном. Повторите действие после подключения.';
const DIAGNOSTICS_TIMEOUT_MS = 8_000;
const MCP_INSTALL_TIMEOUT_MS = 60_000;
const UI_SCALE_MIN = 0.8;
const UI_SCALE_MAX = 1.4;
const CLIENT_HEADER_NAME = 'X-Land-Client';
const CLIENT_HEADER_VALUE = '1';

function isSettingsSection(value: string | undefined): value is SettingsSection {
  return value !== undefined && (SECTION_ORDER as readonly string[]).includes(value);
}

function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, value)) * 100) / 100;
}

function formatScalePercent(scale: number): string {
  return `${Math.round(clampUiScale(scale) * 100)}%`;
}

function resolveSyncedTheme(s: LandSettings): 'system' | 'light' | 'dark' {
  const pinned =
    typeof document !== 'undefined' ? document.documentElement.dataset.theme : undefined;
  if (pinned === 'light' || pinned === 'dark') {
    return pinned;
  }
  const stored = s.general.theme;
  return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system';
}

function validateHttpUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, url: DEFAULT_OLLAMA_URL };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Укажите адрес с протоколом http:// или https://' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Адрес сервера не должен содержать логин или пароль' };
    }
    if (!parsed.hostname) {
      return { ok: false, error: 'Укажите корректное имя хоста или IP-адрес' };
    }
    return { ok: true, url: parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')) };
  } catch {
    return { ok: false, error: 'Некорректный адрес сервера Ollama (пример: http://127.0.0.1:11434)' };
  }
}

function formatUptime(uptimeSec: number): string {
  const total = Math.max(0, Math.round(uptimeSec));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours} ч ${minutes} мин`;
  if (minutes > 0) return `${minutes} мин ${seconds} с`;
  return `${seconds} с`;
}

function currentAppVersion(): string {
  const fromStore = (store as { updates?: { current?: string } }).updates?.current;
  if (typeof fromStore === 'string' && fromStore.trim()) {
    return fromStore.trim().replace(/^v/i, '');
  }
  if (typeof document !== 'undefined') {
    const badgeEl = document.getElementById('office-version');
    const text = badgeEl?.textContent?.trim() ?? '';
    const match = text.match(/^v?(\d+\.\d+\.\d+(?:-[\w.]+)?)$/i);
    if (match) return match[1];
  }
  return '2.0.0';
}

const AUTH_MODE_LABEL: Record<ProviderAuthMode, string> = {
  'subscription-cli': 'Подписка (CLI)',
  'api-key': 'API-ключ',
  local: 'Локально',
  unknown: 'Не проверено',
};

const POLICY_PRESET_VALUES: Readonly<Record<'safe' | 'balanced', {
  maxConcurrentPerProvider: number;
  minStepDelayMs: number;
  stopOnRateLimit: boolean;
  pauseBeforeWrite: boolean;
  maxStepsPerRun: number;
  defaultCooldownSec: number;
}>> = {
  safe: {
    maxConcurrentPerProvider: 1,
    minStepDelayMs: 3_000,
    stopOnRateLimit: true,
    pauseBeforeWrite: true,
    maxStepsPerRun: 8,
    defaultCooldownSec: 60,
  },
  balanced: {
    maxConcurrentPerProvider: 2,
    minStepDelayMs: 1_500,
    stopOnRateLimit: true,
    pauseBeforeWrite: false,
    maxStepsPerRun: 10,
    defaultCooldownSec: 45,
  },
};

const COMPLIANCE_RULES: readonly string[] = [
  'Запускаются только официальные локальные CLI (или локальный Ollama HTTP) — без извлечения и проксирования OAuth-токенов.',
  'По умолчанию выполняется не более 1 активной задачи на каждого провайдера с паузой между шагами конвейера.',
  'При ответе 429 или исчерпании квоты автоповтор сразу останавливается, включается период охлаждения провайдера.',
  'Перед этапом с правом записи файлов в кросс-ИИ конвейере ставится пауза до вашего явного подтверждения.',
];

function pctBucket(raw: number): number {
  const clamped = Math.min(100, Math.max(0, raw));
  return Math.round(clamped / 5) * 5;
}

function windowPercent(w: RateLimitWindow): number | undefined {
  if (typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)) {
    return Math.min(100, Math.max(0, Math.round(w.usedPercent)));
  }
  if (typeof w.used === 'number' && typeof w.limit === 'number' && Number.isFinite(w.used) && Number.isFinite(w.limit) && w.limit > 0) {
    return Math.min(100, Math.max(0, Math.round((w.used / w.limit) * 100)));
  }
  return undefined;
}

function renderQuotaWindow(w: RateLimitWindow, now: number): string {
  const pct = windowPercent(w);
  const resetText = w.resetsAt && w.resetsAt > now ? ` · сброс через ${formatCountdown(w.resetsAt, now)}` : '';
  const valueText = pct !== undefined
    ? `${pct}%`
    : typeof w.used === 'number' && typeof w.limit === 'number' && w.limit > 0
      ? `${w.used} / ${w.limit}`
      : typeof w.used === 'number'
        ? String(w.used)
        : '';
  const bar = pct !== undefined
    ? `<div class="limit-bar" role="progressbar" aria-label="${esc(w.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" data-pct="${pctBucket(pct)}"><span></span></div>`
    : '';
  const tone = pct !== undefined && pct >= 95 ? 'is-bad' : pct !== undefined && pct >= 80 ? 'is-warn' : '';
  return `<div class="limit-window ${tone}">
    <div class="limit-window-head"><span>${esc(w.label)}</span><span class="limit-window-val">${esc(valueText)}${esc(resetText)}</span></div>
    ${bar}
  </div>`;
}

function authBadge(auth?: ProviderAuthState): { cls: string; text: string } {
  if (auth === 'authenticated') return { cls: 'badge done', text: 'Авторизован' };
  if (auth === 'unauthenticated') return { cls: 'badge warn', text: 'Требуется вход' };
  return { cls: 'badge default', text: 'Авторизация не проверена' };
}

function mcpMeta(id: McpId): { name: string; desc: string } {
  return Object.hasOwn(MCP_META, id) ? MCP_META[id] : { name: String(id), desc: '' };
}

function mergeSettingsSnapshot(current: LandSettings, patch: DeepPartial<LandSettings>): LandSettings {
  const next = structuredClone(current);
  if (patch.general) Object.assign(next.general, patch.general);
  if (patch.providers) {
    for (const [key, val] of Object.entries(patch.providers)) {
      if (val && Object.hasOwn(next.providers, key)) {
        const ex = key as Executor;
        next.providers[ex] = { ...next.providers[ex], ...val };
      }
    }
  }
  if (patch.mcp) {
    if (patch.mcp.enabled) {
      next.mcp.enabled = { ...next.mcp.enabled, ...patch.mcp.enabled };
    }
    if (patch.mcp.compactThresholdChars !== undefined) {
      next.mcp.compactThresholdChars = patch.mcp.compactThresholdChars;
    }
  }
  if (patch.teams) Object.assign(next.teams, patch.teams);
  if (patch.security) Object.assign(next.security, patch.security);
  if (patch.orchestration) {
    const curOrch = next.orchestration ?? structuredClone(DEFAULT_ORCHESTRATION);
    const nextOrch = { ...curOrch, softBudgets: { ...(curOrch.softBudgets ?? {}) } };
    const { softBudgets, ...scalarPatch } = patch.orchestration;
    Object.assign(nextOrch, scalarPatch);
    if (softBudgets) {
      for (const [key, entry] of Object.entries(softBudgets)) {
        if (!entry || !EXECUTOR_IDS.includes(key as Executor)) continue;
        const ex = key as Executor;
        const merged = { ...(nextOrch.softBudgets[ex] ?? {}) };
        if (entry.hourlyRequests !== undefined) {
          if (entry.hourlyRequests > 0) merged.hourlyRequests = entry.hourlyRequests;
          else delete merged.hourlyRequests;
        }
        if (entry.dailyRequests !== undefined) {
          if (entry.dailyRequests > 0) merged.dailyRequests = entry.dailyRequests;
          else delete merged.dailyRequests;
        }
        if (merged.hourlyRequests !== undefined || merged.dailyRequests !== undefined) {
          nextOrch.softBudgets[ex] = merged;
        } else {
          delete nextOrch.softBudgets[ex];
        }
      }
    }
    next.orchestration = nextOrch;
  }
  return next;
}

function isEditableField(node: EventTarget | null): node is HTMLInputElement | HTMLTextAreaElement {
  if (node instanceof HTMLTextAreaElement) return true;
  if (!(node instanceof HTMLInputElement)) return false;
  return node.type === 'text' || node.type === 'url' || node.type === 'number' || node.type === 'search';
}

function captureParentScrolls(panel: HTMLElement): Array<{ el: HTMLElement; top: number }> {
  const result: Array<{ el: HTMLElement; top: number }> = [];
  let cursor: HTMLElement | null = panel;
  while (cursor && cursor !== document.body) {
    if (cursor.scrollHeight > cursor.clientHeight) {
      result.push({ el: cursor, top: cursor.scrollTop });
    }
    cursor = cursor.parentElement;
  }
  return result;
}

function restoreParentScrolls(items: Array<{ el: HTMLElement; top: number }>): void {
  for (const item of items) {
    if (item.el.isConnected) item.el.scrollTop = item.top;
  }
}

function validateNumericSetting(path: string, raw: number): { ok: true; value: number } | { ok: false; error: string } {
  if (!Number.isFinite(raw)) {
    return { ok: false, error: 'Введите корректное число' };
  }
  if (path === 'teams.maxConcurrentTasks') {
    const clamped = Math.round(raw);
    if (clamped < 1 || clamped > 8) {
      return { ok: false, error: 'Лимит параллельных задач должен быть от 1 до 8' };
    }
    return { ok: true, value: clamped };
  }
  if (path === 'teams.captureLimitChars') {
    const clamped = Math.round(raw);
    if (clamped < 200_000 || clamped > 2_000_000) {
      return { ok: false, error: 'Лимит захвата вывода должен быть от 200 000 до 2 000 000 символов' };
    }
    return { ok: true, value: clamped };
  }
  if (path === 'mcp.compactThresholdChars') {
    const clamped = Math.round(raw);
    if (clamped < 50_000) {
      return { ok: false, error: 'Порог сжатия контекста должен быть не менее 50 000 символов' };
    }
    return { ok: true, value: clamped };
  }
  if (path === 'orchestration.maxConcurrentPerProvider') {
    const clamped = Math.round(raw);
    if (clamped < 1 || clamped > 8) return { ok: false, error: 'Максимум на провайдера должен быть от 1 до 8' };
    return { ok: true, value: clamped };
  }
  if (path === 'orchestration.minStepDelaySec') {
    const clamped = Math.round(raw);
    if (clamped < 0 || clamped > 30) return { ok: false, error: 'Пауза между шагами должна быть от 0 до 30 с' };
    return { ok: true, value: clamped };
  }
  if (path === 'orchestration.maxStepsPerRun') {
    const clamped = Math.round(raw);
    if (clamped < 2 || clamped > 12) return { ok: false, error: 'Лимит этапов за запуск должен быть от 2 до 12' };
    return { ok: true, value: clamped };
  }
  if (path === 'orchestration.defaultCooldownSec') {
    const clamped = Math.round(raw);
    if (clamped < 15 || clamped > 3_600) return { ok: false, error: 'Охлаждение должно быть от 15 до 3600 с' };
    return { ok: true, value: clamped };
  }
  return { ok: true, value: raw };
}

function revertSettingsPatch(current: LandSettings, previous: LandSettings, patch: DeepPartial<LandSettings>): LandSettings {
  const next = structuredClone(current);
  if (patch.general) {
    for (const key of Object.keys(patch.general) as Array<keyof LandSettings['general']>) {
      (next.general as Record<string, unknown>)[key] = previous.general[key];
    }
  }
  if (patch.providers) {
    for (const [exKey, provPatch] of Object.entries(patch.providers)) {
      if (!provPatch || !Object.hasOwn(next.providers, exKey)) continue;
      const ex = exKey as Executor;
      const updated = { ...next.providers[ex] };
      for (const field of Object.keys(provPatch) as Array<'pathOverride' | 'baseUrl'>) {
        updated[field] = previous.providers[ex][field];
      }
      next.providers[ex] = updated;
    }
  }
  if (patch.mcp) {
    if (patch.mcp.enabled) {
      const enabled = { ...next.mcp.enabled };
      for (const id of Object.keys(patch.mcp.enabled) as McpId[]) {
        enabled[id] = previous.mcp.enabled[id];
      }
      next.mcp.enabled = enabled;
    }
    if (patch.mcp.compactThresholdChars !== undefined) {
      next.mcp.compactThresholdChars = previous.mcp.compactThresholdChars;
    }
  }
  if (patch.teams) {
    for (const key of Object.keys(patch.teams) as Array<keyof LandSettings['teams']>) {
      (next.teams as Record<string, unknown>)[key] = previous.teams[key];
    }
  }
  if (patch.security) {
    for (const key of Object.keys(patch.security) as Array<keyof LandSettings['security']>) {
      (next.security as Record<string, unknown>)[key] = previous.security[key];
    }
  }
  if (patch.orchestration) {
    const prevOrch = previous.orchestration ?? DEFAULT_ORCHESTRATION;
    const nextOrch = { ...(next.orchestration ?? DEFAULT_ORCHESTRATION), softBudgets: { ...((next.orchestration ?? DEFAULT_ORCHESTRATION).softBudgets ?? {}) } };
    for (const key of Object.keys(patch.orchestration) as Array<keyof LandSettings['orchestration']>) {
      if (key === 'softBudgets' && patch.orchestration.softBudgets) {
        for (const exKey of Object.keys(patch.orchestration.softBudgets)) {
          if (!EXECUTOR_IDS.includes(exKey as Executor)) continue;
          const ex = exKey as Executor;
          const prevEntry = prevOrch.softBudgets?.[ex];
          if (prevEntry) nextOrch.softBudgets[ex] = { ...prevEntry };
          else delete nextOrch.softBudgets[ex];
        }
      } else {
        (nextOrch as Record<string, unknown>)[key] = prevOrch[key];
      }
    }
    next.orchestration = nextOrch;
  }
  return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeIntAttr(value: unknown, fallback: number, min: number, max: number): string {
  const num = typeof value === 'number' ? value : Number(value);
  const rounded = Number.isFinite(num) ? Math.round(num) : fallback;
  const clamped = Math.min(max, Math.max(min, rounded));
  return esc(String(clamped));
}

function isValidBackup(raw: unknown): raw is BackupFile {
  if (!isPlainObject(raw)) return false;
  return (
    raw.format === 'land-backup' &&
    typeof raw.version === 'string' &&
    VALID_BACKUP_VERSIONS.has(raw.version) &&
    isPlainObject(raw.settings) &&
    Array.isArray(raw.agents) &&
    Array.isArray(raw.presets) &&
    Array.isArray(raw.conversations)
  );
}

async function defaultDiagnosticsFetcher(): Promise<ServerDiagnostics> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), DIAGNOSTICS_TIMEOUT_MS);
  try {
    const tokenRes = await fetch('/api/token', {
      method: 'POST',
      headers: { [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (tokenRes.status === 401 || tokenRes.status === 403) {
      throw new Error('Нет доступа к диагностике сервера. Проверьте активную сессию.');
    }
    if (!tokenRes.ok) {
      throw new Error(`Не удалось подтвердить сессию (код ${tokenRes.status}).`);
    }
    const tokenPayload = (await tokenRes.json()) as { token?: unknown };
    const sessionToken = typeof tokenPayload.token === 'string' ? tokenPayload.token.trim() : '';
    if (!sessionToken) {
      throw new Error('Сервер вернул пустой токен сессии.');
    }

    const diagRes = await fetch('/api/diagnostics', {
      method: 'GET',
      headers: { Authorization: `Bearer ${sessionToken}` },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (diagRes.status === 401 || diagRes.status === 403) {
      throw new Error('Нет доступа к диагностике сервера (ошибка авторизации).');
    }
    if (!diagRes.ok) {
      throw new Error(`Сервер диагностики ответил ошибкой (${diagRes.status}).`);
    }
    return (await diagRes.json()) as ServerDiagnostics;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Превышено время ожидания ответа от сервера.');
    }
    if (err instanceof Error) throw err;
    throw new Error('Не удалось загрузить диагностику сервера.');
  } finally {
    window.clearTimeout(timer);
  }
}

export class SettingsPanel {
  private readonly el: HTMLElement;
  private readonly send: (m: ClientMessage) => boolean;
  private readonly dnsPane: HTMLElement | null;
  private readonly navButtons = new Map<SettingsSection, HTMLButtonElement>();
  private readonly sectionPanels = new Map<SettingsSection, HTMLElement>();
  private readonly renderedHtml = new Map<SettingsSection, string>();
  private readonly dirtySections = new Set<SettingsSection>();
  private readonly pendingMcpInstalls = new Map<McpId, string>();
  private readonly unsubscribers: Array<() => void> = [];

  private activeSection: SettingsSection = 'general';
  private backupExportReqId?: string;
  private diagnostics: DiagnosticsState = { status: 'idle' };
  private diagnosticsFetcher: () => Promise<ServerDiagnostics> = defaultDiagnosticsFetcher;
  private dnsObserver?: MutationObserver;
  private themeObserver?: MutationObserver;
  private draggingUiScale = false;
  private destroyed = false;

  readonly dnsMount: HTMLElement;

  onThemeChange?: (theme: 'system' | 'dark' | 'light') => void;
  onScaleChange?: (scale: number) => void;
  onFpsChange?: (fps: 30 | 60, powerSave: boolean) => void;
  onResidentsChange?: (mode: 'on' | 'calm' | 'off') => void;
  onReplayOnboarding?: () => void;

  constructor(
    el: HTMLElement,
    send: (m: ClientMessage) => boolean,
    dnsPane?: HTMLElement,
  ) {
    this.el = el;
    this.send = send;
    this.dnsPane = dnsPane ?? el.parentElement?.querySelector<HTMLElement>(':scope > .pane.dns') ?? null;

    this.buildShell();
    this.dnsMount = this.sectionPanels.get('dns')!;
    this.attachDnsPane();
    this.bindDelegatedEvents();

    this.renderSection('general', true);
    this.syncSectionVisibility();

    this.unsubscribers.push(
      store.on('settings', () => {
        this.markDirtyAndRefresh(['general', 'providers', 'mcp', 'teams', 'security']);
      }),
      store.on('doctor', () => {
        this.markDirtyAndRefresh(['security']);
      }),
      store.on('providers.scan', () => {
        this.markDirtyAndRefresh(['providers']);
      }),
      store.on('mcp', () => {
        this.markDirtyAndRefresh(['mcp']);
      }),
      store.on('quotas', () => {
        this.markDirtyAndRefresh(['providers', 'teams']);
      }),
    );
  }

  setSection(sec: SettingsSection): void {
    this.showSection(sec);
  }

  showSection(sec: SettingsSection): void {
    if (!isSettingsSection(sec) || this.destroyed) return;
    this.activeSection = sec;
    this.syncSectionVisibility();

    if (sec === 'dns') {
      this.ensureDnsVisible();
      this.dnsPane?.dispatchEvent(new Event('dns-open'));
      return;
    }

    if (this.dirtySections.has(sec) || !this.renderedHtml.has(sec)) {
      this.renderSection(sec, true);
    }
  }

  setOnReplayOnboarding(cb: () => void): void {
    this.onReplayOnboarding = cb;
  }

  setDiagnosticsFetcher(fn: () => Promise<ServerDiagnostics>): void {
    this.diagnosticsFetcher = fn;
  }

  handleBackupResult(requestId: string, backup?: unknown, error?: string): void {
    if (requestId !== this.backupExportReqId) return;
    this.backupExportReqId = undefined;

    if (error || !backup) {
      showToast(error ?? 'Не удалось экспортировать резервную копию', 'bad');
      return;
    }

    try {
      const version =
        typeof backup === 'object' && backup !== null && (backup as { version?: unknown }).version === '1.5'
          ? '1.5'
          : '2.0';
      const filename = `land-backup-v${version}.json`;
      downloadBlob(JSON.stringify(backup, null, 2), filename, 'application/json;charset=utf-8');
      showToast(`Резервная копия ${filename} скачана`, 'ok');
    } catch {
      showToast('Ошибка при сохранении файла резервной копии', 'bad');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.dnsObserver?.disconnect();
    this.dnsObserver = undefined;
    this.themeObserver?.disconnect();
    this.themeObserver = undefined;
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
    this.el.removeEventListener('click', this.onClick);
    this.el.removeEventListener('input', this.onInput);
    this.el.removeEventListener('change', this.onChange);
    this.el.removeEventListener('keydown', this.onKeydown);
    this.el.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointerup', this.onPointerEnd);
    window.removeEventListener('pointercancel', this.onPointerEnd);
    window.removeEventListener('blur', this.onPointerEnd);
  }

  private buildShell(): void {
    const navHtml = SECTION_ORDER.map((sec) => {
      const active = sec === this.activeSection;
      return `<button type="button" role="tab" id="settings-tab-${sec}" data-sec="${sec}" aria-controls="settings-panel-${sec}" aria-selected="${active}" tabindex="${active ? '0' : '-1'}" class="${active ? 'on' : ''}">${esc(SECTION_LABELS[sec])}</button>`;
    }).join('');

    const panelsHtml = SECTION_ORDER.map((sec) => {
      const hiddenAttr = sec === this.activeSection ? '' : ' hidden';
      const extraAttr = sec === 'dns' ? ' data-dns-slot' : '';
      return `<div id="settings-panel-${sec}" role="tabpanel" aria-labelledby="settings-tab-${sec}" data-section-panel="${sec}"${extraAttr}${hiddenAttr}></div>`;
    }).join('');

    this.el.innerHTML = `
      <section class="settings-panel">
        <div class="settings-nav" role="tablist" aria-label="Разделы настроек">${navHtml}</div>
        <div class="settings-body">${panelsHtml}</div>
      </section>
    `;

    for (const sec of SECTION_ORDER) {
      const btn = this.el.querySelector<HTMLButtonElement>(`.settings-nav button[data-sec="${sec}"]`);
      const panel = this.el.querySelector<HTMLElement>(`[data-section-panel="${sec}"]`);
      if (btn) this.navButtons.set(sec, btn);
      if (panel) this.sectionPanels.set(sec, panel);
    }
  }

  private attachDnsPane(): void {
    if (!this.dnsPane) {
      this.dnsMount.innerHTML = `
        <div class="settings-section">
          <div class="doctor-item">
            <div class="note">Раздел управления DNS появится после подключения панели сети.</div>
          </div>
        </div>
      `;
      return;
    }

    this.dnsMount.innerHTML = '';
    this.dnsMount.appendChild(this.dnsPane);

    // Keep the shared dnsPane visible inside the settings drawer even after Sidebar.presentDrawer('settings') toggles sibling hidden flags.
    this.dnsObserver = new MutationObserver(() => {
      if (this.destroyed || this.activeSection !== 'dns' || this.el.hidden) return;
      if (this.dnsPane?.hidden) {
        this.dnsPane.hidden = false;
      }
    });
    this.dnsObserver.observe(this.dnsPane, { attributes: true, attributeFilter: ['hidden'] });
  }

  private ensureDnsVisible(): void {
    if (!this.dnsPane) return;
    this.dnsPane.hidden = false;
    queueMicrotask(() => {
      if (!this.destroyed && this.activeSection === 'dns' && !this.el.hidden && this.dnsPane) {
        this.dnsPane.hidden = false;
      }
    });
  }

  private syncSectionVisibility(): void {
    for (const sec of SECTION_ORDER) {
      const active = sec === this.activeSection;
      const btn = this.navButtons.get(sec);
      if (btn) {
        btn.classList.toggle('on', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
      }
      const panel = this.sectionPanels.get(sec);
      if (panel) {
        panel.hidden = !active;
      }
    }
  }

  private markDirtyAndRefresh(sections: readonly SettingsSection[]): void {
    if (this.destroyed) return;
    for (const sec of sections) {
      if (sec === 'dns') continue;
      if (sec === this.activeSection) {
        this.renderSection(sec, false);
      } else {
        this.dirtySections.add(sec);
      }
    }
  }

  private captureFocus(panel: HTMLElement): FocusSnapshot | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !panel.contains(active) || !active.id) {
      return null;
    }

    const snap: FocusSnapshot = {
      id: active.id,
      scrollTop: this.el.scrollTop,
      parentScrollTops: captureParentScrolls(panel),
    };

    if (isEditableField(active)) {
      snap.value = active.value;
      try {
        snap.selectionStart = active.selectionStart;
        snap.selectionEnd = active.selectionEnd;
      } catch {
        snap.selectionStart = null;
        snap.selectionEnd = null;
      }
    }

    return snap;
  }

  private restoreFocus(panel: HTMLElement, snap: FocusSnapshot | null): void {
    if (!snap) return;
    const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(snap.id)
      : snap.id.replace(/["\\]/g, '\\$&');
    const target = panel.querySelector<HTMLElement>(`#${escapedId}`);

    if (target) {
      if (snap.value !== undefined && isEditableField(target)) {
        target.value = snap.value;
        target.focus({ preventScroll: true });
        if (snap.selectionStart !== null && snap.selectionStart !== undefined) {
          try {
            target.setSelectionRange(
              snap.selectionStart,
              snap.selectionEnd ?? snap.selectionStart,
            );
          } catch {
            // Input types like number do not support setSelectionRange.
          }
        }
      } else {
        target.focus({ preventScroll: true });
      }
    }

    this.el.scrollTop = snap.scrollTop;
    for (const item of snap.parentScrollTops) {
      if (item.el.isConnected) item.el.scrollTop = item.top;
    }
  }

  private renderSection(sec: SettingsSection, force: boolean): void {
    if (sec === 'dns' || this.destroyed) return;
    const panel = this.sectionPanels.get(sec);
    if (!panel) return;

    if (sec === 'general' && panel.querySelector('#setting-ui-scale')) {
      this.syncGeneralControls(panel, store.settings);
      this.renderedHtml.set(sec, this.buildSectionHtml(sec));
      this.dirtySections.delete(sec);
      return;
    }

    const html = this.buildSectionHtml(sec);
    if (!force && this.renderedHtml.get(sec) === html) {
      if (sec === 'general') {
        this.syncThemeSelect(panel, store.settings);
      }
      this.dirtySections.delete(sec);
      return;
    }

    const focusSnap = this.captureFocus(panel);
    const parentScrolls = focusSnap?.parentScrollTops ?? captureParentScrolls(panel);
    const panelScroll = panel.scrollTop;
    const elScroll = this.el.scrollTop;

    panel.innerHTML = html;
    if (sec === 'general') {
      this.syncThemeSelect(panel, store.settings);
    }
    this.renderedHtml.set(sec, html);
    this.dirtySections.delete(sec);

    panel.scrollTop = panelScroll;
    this.el.scrollTop = elScroll;
    this.restoreFocus(panel, focusSnap);
    restoreParentScrolls(parentScrolls);
  }

  private syncThemeSelect(panel: HTMLElement, s: LandSettings): void {
    const themeSelect = panel.querySelector<HTMLSelectElement>('#setting-theme');
    if (!themeSelect) return;
    const theme = resolveSyncedTheme(s);
    if (themeSelect.value !== theme) {
      themeSelect.value = theme;
    }
  }

  private syncGeneralControls(panel: HTMLElement, s: LandSettings): void {
    this.syncThemeSelect(panel, s);

    if (!this.draggingUiScale) {
      const scale = clampUiScale(s.general.uiScale);
      const scaleInput = panel.querySelector<HTMLInputElement>('#setting-ui-scale');
      if (scaleInput && scaleInput.value !== String(scale)) {
        scaleInput.value = String(scale);
      }
      const scaleLabel = panel.querySelector<HTMLElement>('[data-scale-label]');
      const formatted = formatScalePercent(scale);
      if (scaleLabel && scaleLabel.textContent !== formatted) {
        scaleLabel.textContent = formatted;
      }
    }

    const fpsSelect = panel.querySelector<HTMLSelectElement>('#setting-fps');
    const fpsValue = String(s.general.fps === 30 ? 30 : 60);
    if (fpsSelect && fpsSelect.value !== fpsValue) {
      fpsSelect.value = fpsValue;
    }

    const powerSave = panel.querySelector<HTMLInputElement>('#setting-power-save');
    if (powerSave) powerSave.checked = Boolean(s.general.backgroundPowerSave);

    const residentsSelect = panel.querySelector<HTMLSelectElement>('#setting-residents');
    if (residentsSelect && residentsSelect.value !== s.general.residents) {
      residentsSelect.value = s.general.residents;
    }

    const sound = panel.querySelector<HTMLInputElement>('#setting-sound');
    if (sound) sound.checked = Boolean(s.general.soundOnFinish);

    const notifications = panel.querySelector<HTMLInputElement>('#setting-browser-notifications');
    if (notifications) notifications.checked = Boolean(s.general.browserNotifications);
  }

  private buildSectionHtml(sec: SettingsSection): string {
    switch (sec) {
      case 'general':
        return this.renderGeneral(store.settings);
      case 'providers':
        return this.renderProviders(store.settings, store.providers);
      case 'mcp':
        return this.renderMcp(store.settings, store.mcp);
      case 'teams':
        return this.renderTeams(store.settings);
      case 'security':
        return this.renderSecurity(store.settings, store.doctorChecks);
      case 'about':
        return this.renderAbout();
      default:
        return '';
    }
  }

  private renderGeneral(s: LandSettings): string {
    const scale = clampUiScale(s.general.uiScale);
    const theme = resolveSyncedTheme(s);
    return `
      <div class="settings-section">
        <div class="settings-row">
          <div>
            <label for="setting-theme">Тема оформления</label>
            <small>Системная или принудительно светлая либо тёмная</small>
          </div>
          <select id="setting-theme" data-setting="general.theme">
            <option value="system" ${theme === 'system' ? 'selected' : ''}>Системная (по умолчанию)</option>
            <option value="light" ${theme === 'light' ? 'selected' : ''}>Светлая</option>
            <option value="dark" ${theme === 'dark' ? 'selected' : ''}>Тёмная</option>
          </select>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-ui-scale">Масштаб интерфейса</label>
            <small>От 80% до 140% с мгновенным предпросмотром</small>
          </div>
          <div class="budget-row">
            <input id="setting-ui-scale" type="range" min="${UI_SCALE_MIN}" max="${UI_SCALE_MAX}" step="0.05" value="${scale}" data-setting="general.uiScale" />
            <span class="badge default" data-scale-label>${formatScalePercent(scale)}</span>
          </div>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-fps">Частота кадров сцены</label>
            <small>30 FPS экономит заряд батареи, 60 FPS даёт максимальную плавность</small>
          </div>
          <select id="setting-fps" data-setting="general.fps">
            <option value="60" ${s.general.fps === 60 ? 'selected' : ''}>60 FPS (плавный рендер)</option>
            <option value="30" ${s.general.fps === 30 ? 'selected' : ''}>30 FPS (энергосбережение)</option>
          </select>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-power-save">Энергосбережение в фоне</label>
            <small>Снижать нагрузку на GPU при неактивной вкладке</small>
          </div>
          <input id="setting-power-save" type="checkbox" data-setting="general.backgroundPowerSave" ${s.general.backgroundPowerSave ? 'checked' : ''} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-residents">Жизнь кампуса</label>
            <small>Поведение жителей офиса между задачами</small>
          </div>
          <select id="setting-residents" data-setting="general.residents">
            <option value="on" ${s.general.residents === 'on' ? 'selected' : ''}>Активные</option>
            <option value="calm" ${s.general.residents === 'calm' ? 'selected' : ''}>Спокойные</option>
            <option value="off" ${s.general.residents === 'off' ? 'selected' : ''}>Отключены</option>
          </select>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-sound">Звуковой сигнал завершения</label>
            <small>Короткий перезвон при готовности задачи</small>
          </div>
          <input id="setting-sound" type="checkbox" data-setting="general.soundOnFinish" ${s.general.soundOnFinish ? 'checked' : ''} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-browser-notifications">Браузерные уведомления</label>
            <small>Запрашивает разрешение браузера только при включении</small>
          </div>
          <input id="setting-browser-notifications" type="checkbox" data-setting="general.browserNotifications" ${s.general.browserNotifications ? 'checked' : ''} />
        </div>
      </div>
    `;
  }

  private renderProviders(s: LandSettings, providers: ProviderInfo[]): string {
    const os = detectOs();
    const scan = store.providerScan;
    const providerCards = EXECUTOR_IDS.map((ex) => {
      const info = providers.find((p) => p.executor === ex);
      const override = s.providers[ex]?.pathOverride ?? '';
      const baseUrl = s.providers[ex]?.baseUrl ?? DEFAULT_OLLAMA_URL;
      const meta = PROVIDER_META[ex];
      const name = providerLabel(ex);
      const statusCls = info?.available ? 'badge done' : 'badge failed';
      const statusText = info?.available ? 'Доступен' : 'Не найден';
      const auth = authBadge(info?.auth);
      const quota = store.getProviderQuota(ex);
      const authModeLabel = AUTH_MODE_LABEL[info?.authMode ?? quota?.authMode ?? 'unknown'] ?? AUTH_MODE_LABEL.unknown;
      const now = Date.now();
      const cooling = typeof quota?.cooldownUntil === 'number' && quota.cooldownUntil > now;
      const quotaWindowsHtml = (quota?.windows ?? []).map((w) => renderQuotaWindow(w, now)).join('');
      const quotaSummaryHtml = quota
        ? `<div class="provider-quota-block">
            ${cooling ? `<div class="note limit-error">${icon('pause', 12)} На паузе из-за лимита: осталось ~${esc(formatCountdown(quota.cooldownUntil!, now))}</div>` : ''}
            ${quotaWindowsHtml}
            <div class="note">За сутки: ${quota.requestsDay} запр.${quota.inputTokensDay > 0 || quota.outputTokensDay > 0 ? ` · ${formatTokens(quota.inputTokensDay)} → ${formatTokens(quota.outputTokensDay)} ток` : ''}</div>
            ${quota.models.length > 0 ? `<details class="limit-models"><summary>По моделям (${quota.models.length})</summary><div class="limit-models-list">${quota.models.map((m) => `<div class="limit-model-row"><div class="limit-model-head"><code>${esc(m.model)}</code></div><div class="note">${m.requestsDay} за сут. · ${formatTokens(m.inputTokens)} → ${formatTokens(m.outputTokens)} ток</div>${m.lastError ? `<div class="note limit-error">${esc(m.lastError)}</div>` : ''}</div>`).join('')}</div></details>` : ''}
          </div>`
        : '';
      const caps = (info?.capabilities ?? []).filter(Boolean);
      const candidates = scan?.candidates.filter((c) => c.executor === ex) ?? [];
      const wasApplied = Boolean(scan?.applied.includes(ex));

      const capsHtml = caps.length > 0
        ? `<div class="chips-row">${caps.map((cap) => `<span class="badge default">${esc(CAPABILITY_LABEL[cap] ?? cap)}</span>`).join('')}</div>`
        : '';

      const endpointHtml = ex === 'ollama'
        ? `
          <div class="constructor-field">
            <label for="provider-ollama-url">Адрес сервера Ollama</label>
            <input id="provider-ollama-url" type="url" data-provider-url="ollama" value="${esc(baseUrl)}" placeholder="${DEFAULT_OLLAMA_URL}" spellcheck="false" autocomplete="off" />
          </div>
        `
        : `
          <div class="constructor-field">
            <label for="provider-path-${esc(ex)}">Путь к CLI вручную</label>
            <input id="provider-path-${esc(ex)}" type="text" data-provider-override="${esc(ex)}" value="${esc(override)}" placeholder="Оставьте пустым для автоматического поиска" spellcheck="false" autocomplete="off" />
          </div>
        `;

      const scanHtml = scan
        ? `
          <div class="doctor-list provider-scan-list">
            ${wasApplied ? `<div class="note">${icon('check', 13)} <span>Рабочий путь применён автоматически.</span></div>` : ''}
            ${
              candidates.length > 0
                ? candidates
                    .map(
                      (candidate) => `
                        <div class="doctor-item">
                          <code class="provider-scan-path">${esc(candidate.path)}</code>
                          <div class="doctor-head">
                            <span class="note">${esc(candidate.source)}${candidate.version ? `, v${esc(candidate.version)}` : ''}</span>
                            <span class="badge ${candidate.works ? 'done' : 'failed'}">${candidate.works ? 'Работает' : 'Не запускается'}</span>
                          </div>
                          ${
                            candidate.works && candidate.path !== override
                              ? `<button type="button" class="btn small" data-scan-use="${esc(ex)}" data-path="${esc(candidate.path)}">Использовать</button>`
                              : ''
                          }
                        </div>
                      `,
                    )
                    .join('')
                : '<div class="note">Исполняемые файлы на диске не найдены.</div>'
            }
          </div>
        `
        : '';

      return `
        <div class="doctor-item" data-provider-card="${esc(ex)}">
          <div class="doctor-head">
            <div class="chips-row">
              <strong>${esc(name)}</strong>
              <span class="${statusCls}">${statusText}</span>
              <span class="${auth.cls}">${auth.text}</span>
              <span class="badge default">${esc(authModeLabel)}</span>
            </div>
            ${info?.version ? `<span class="badge default">v${esc(info.version)}</span>` : ''}
          </div>
          ${info?.authDetail ? `<div class="note">${esc(info.authDetail)}</div>` : ''}
          ${info?.note ? `<div class="note">${esc(info.note)}</div>` : ''}
          ${info?.path ? `<div class="note">Найденный путь: <code class="provider-scan-path">${esc(info.path)}</code></div>` : ''}
          ${quotaSummaryHtml}
          ${capsHtml}
          <div class="note">Установка: ${esc(meta.installHint[os])}</div>
          ${endpointHtml}
          ${scanHtml}
        </div>
      `;
    }).join('');

    return `
      <div class="settings-section">
        <div class="settings-row">
          <div class="note">Сканер проверяет все ${EXECUTOR_IDS.length} провайдеров (${EXECUTOR_IDS.map((id) => esc(providerLabel(id))).join(', ')}) и подставляет рабочий путь при необходимости.</div>
          <button type="button" class="btn small primary" data-act="providers-scan" ${store.scanning ? 'disabled' : ''}>
            ${icon(store.scanning ? 'refresh' : 'search', 14)}
            <span>${store.scanning ? 'Сканирование…' : 'Сканировать'}</span>
          </button>
        </div>

        ${providerCards}

        <div class="chips-row">
          <button type="button" class="btn" data-act="rescan-models">${icon('refresh', 14)}<span>Обновить каталог моделей</span></button>
        </div>
      </div>
    `;
  }

  private renderMcp(s: LandSettings, mcpList: McpStatus[]): string {
    const cardsHtml = mcpList.length === 0
      ? '<div class="doctor-item"><div class="note">Ожидается список инструментов от демона.</div></div>'
      : mcpList
          .map((m) => {
            const meta = mcpMeta(m.id);
            const isEnabled = Boolean(s.mcp.enabled[m.id]);
            const installing = m.state === 'installing' || this.pendingMcpInstalls.has(m.id);
            const stateBadge = m.state === 'active'
              ? `<span class="badge done">${icon('check', 12)}<span>Активен</span></span>`
              : installing
                ? `<span class="badge running">${icon('download', 12)}<span>Установка…</span></span>`
                : m.state === 'failed'
                  ? `<span class="badge failed">${icon('error', 12)}<span>Ошибка</span></span>`
                  : `<span class="badge warn">${icon('warn', 12)}<span>Не установлен</span></span>`;
            const installBtn = m.state === 'missing' || m.state === 'failed'
              ? `<button type="button" class="btn small" data-mcp-install="${esc(m.id)}" ${installing ? 'disabled' : ''}>${icon('download', 13)}<span>${m.state === 'failed' ? 'Повторить' : 'Установить'}</span></button>`
              : '';
            const toggleId = `mcp-toggle-${m.id}`;

            return `
              <div class="doctor-item">
                <div class="doctor-head">
                  <strong>${esc(meta.name)}</strong>
                  ${stateBadge}
                </div>
                ${meta.desc ? `<div class="note">${esc(meta.desc)}</div>` : ''}
                ${m.message || m.version ? `<div class="note">${esc(m.message ?? '')}${m.version ? ` v${esc(m.version)}` : ''}</div>` : ''}
                <div class="doctor-head">
                  <label class="mcp-toggle-label" for="${esc(toggleId)}">
                    <input id="${esc(toggleId)}" type="checkbox" data-mcp-toggle="${esc(m.id)}" ${isEnabled ? 'checked' : ''} />
                    <span>Включён в сессиях</span>
                  </label>
                  ${installBtn}
                </div>
              </div>
            `;
          })
          .join('');

    return `
      <div class="settings-section">
        <div class="note">Подключаемые инструменты расширяют возможности агентов при работе с файлами и контекстом.</div>
        <div class="settings-row">
          <div>
            <label for="setting-mcp-compact">Порог сжатия контекста (символов)</label>
            <small>При превышении объёма ранние сообщения сжимаются</small>
          </div>
          <input id="setting-mcp-compact" type="number" data-setting="mcp.compactThresholdChars" value="${safeIntAttr(s.mcp.compactThresholdChars, 300_000, 50_000, 2_000_000)}" step="10000" min="50000" />
        </div>
        <div class="mcp-checks-grid">${cardsHtml}</div>
      </div>
    `;
  }

  private renderTeams(s: LandSettings): string {
    const orch = s.orchestration ?? DEFAULT_ORCHESTRATION;
    const policy: OrchestrationPolicyPreset = orch.policy === 'balanced' || orch.policy === 'custom' ? orch.policy : 'safe';
    const isCustom = policy === 'custom';
    const effective = isCustom ? orch : POLICY_PRESET_VALUES[policy];
    const delaySec = Math.round((effective.minStepDelayMs ?? 0) / 1000);
    const budgetRows = EXECUTOR_IDS.map((ex) => {
      const b = orch.softBudgets?.[ex];
      const quota = store.getProviderQuota(ex);
      const usageNote = quota ? `${quota.requestsHour}/ч · ${quota.requestsDay}/сут.` : '0/ч · 0/сут.';
      return `<tr>
        <td><span class="provider-tag ${esc(ex)}" data-provider="${esc(ex)}">${esc(providerShort(ex))}</span></td>
        <td><input id="budget-${esc(ex)}-hourlyRequests" type="number" min="0" max="10000" placeholder="—" aria-label="Лимит в час для ${esc(providerLabel(ex))}" data-budget-executor="${esc(ex)}" data-budget-field="hourlyRequests" value="${b?.hourlyRequests ? esc(String(b.hourlyRequests)) : ''}" /></td>
        <td><input id="budget-${esc(ex)}-dailyRequests" type="number" min="0" max="100000" placeholder="—" aria-label="Лимит в сутки для ${esc(providerLabel(ex))}" data-budget-executor="${esc(ex)}" data-budget-field="dailyRequests" value="${b?.dailyRequests ? esc(String(b.dailyRequests)) : ''}" /></td>
        <td class="note">${esc(usageNote)}</td>
      </tr>`;
    }).join('');
    return `
      <div class="settings-section">
        <div class="settings-row">
          <div>
            <label for="setting-max-concurrent">Параллельный лимит задач (1–8)</label>
            <small>Сколько агентов могут работать одновременно</small>
          </div>
          <input id="setting-max-concurrent" type="number" min="1" max="8" value="${safeIntAttr(s.teams.maxConcurrentTasks, 3, 1, 8)}" data-setting="teams.maxConcurrentTasks" />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-artifacts-dir">Папка сохранения артефактов</label>
            <small>Путь к директории готовых документов и файлов</small>
          </div>
          <input id="setting-artifacts-dir" type="text" value="${esc(s.teams.artifactsDir)}" placeholder="По умолчанию: папка проекта" data-setting="teams.artifactsDir" />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-autosave-drafts">Автосохранение черновиков</label>
            <small>Запоминать незаконченный ввод в полях задач и шагов</small>
          </div>
          <input id="setting-autosave-drafts" type="checkbox" data-setting="teams.autosaveDrafts" ${s.teams.autosaveDrafts ? 'checked' : ''} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-capture-limit">Лимит захвата вывода (символов)</label>
            <small>От 200 000 до 2 000 000 символов в памяти</small>
          </div>
          <input id="setting-capture-limit" type="number" min="200000" max="2000000" step="50000" value="${safeIntAttr(s.teams.captureLimitChars, 400_000, 200_000, 2_000_000)}" data-setting="teams.captureLimitChars" />
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>${icon('shield', 14)} Кросс-ИИ оркестрация и защита аккаунта</strong>
          </div>
          <ul class="compliance-list">
            ${COMPLIANCE_RULES.map((rule) => `<li>${esc(rule)}</li>`).join('')}
          </ul>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-policy">Профиль безопасности</label>
            <small>${isCustom ? 'Ручная настройка всех ограничений' : 'Выберите «Свои правила», чтобы менять значения вручную'}</small>
          </div>
          <select id="setting-orch-policy" data-setting="orchestration.policy">
            <option value="safe" ${policy === 'safe' ? 'selected' : ''}>Безопасный (по умолчанию)</option>
            <option value="balanced" ${policy === 'balanced' ? 'selected' : ''}>Сбалансированный</option>
            <option value="custom" ${policy === 'custom' ? 'selected' : ''}>Свои правила</option>
          </select>
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-concurrent">Максимум задач на провайдера (1–8)</label>
            <small>Ограничение одновременных запросов к одному CLI</small>
          </div>
          <input id="setting-orch-concurrent" type="number" min="1" max="8" value="${safeIntAttr(effective.maxConcurrentPerProvider, 1, 1, 8)}" data-setting="orchestration.maxConcurrentPerProvider" ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-delay">Пауза между шагами (с, 0–30)</label>
            <small>К базовой задержке добавляется разброс ±15%</small>
          </div>
          <input id="setting-orch-delay" type="number" min="0" max="30" value="${safeIntAttr(delaySec, 3, 0, 30)}" data-setting="orchestration.minStepDelaySec" ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-stop-429">Стоп при ответе 429 / лимите</label>
            <small>Отключает автоповтор и включает охлаждение провайдера</small>
          </div>
          <input id="setting-orch-stop-429" type="checkbox" data-setting="orchestration.stopOnRateLimit" ${effective.stopOnRateLimit ? 'checked' : ''} ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-pause-write">Подтверждение перед записью файлов</label>
            <small>Ставит конвейер на паузу перед этапом с правом правки</small>
          </div>
          <input id="setting-orch-pause-write" type="checkbox" data-setting="orchestration.pauseBeforeWrite" ${effective.pauseBeforeWrite ? 'checked' : ''} ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-max-steps">Максимум этапов за запуск (2–12)</label>
            <small>Защита от бесконечных цепочек между моделями</small>
          </div>
          <input id="setting-orch-max-steps" type="number" min="2" max="12" value="${safeIntAttr(effective.maxStepsPerRun, 8, 2, 12)}" data-setting="orchestration.maxStepsPerRun" ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="settings-row">
          <div>
            <label for="setting-orch-cooldown">Охлаждение по умолчанию (с, 15–3600)</label>
            <small>Если CLI не прислал Retry-After при ошибке 429</small>
          </div>
          <input id="setting-orch-cooldown" type="number" min="15" max="3600" value="${safeIntAttr(effective.defaultCooldownSec, 60, 15, 3600)}" data-setting="orchestration.defaultCooldownSec" ${isCustom ? '' : 'disabled'} />
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Мягкие бюджеты запросов</strong>
            <button type="button" class="btn small" data-act="quotas-reset">${icon('retry', 13)} Сбросить локальные счётчики</button>
          </div>
          <p class="note">Оставьте поле пустым, чтобы не показывать предупреждение для этого провайдера.</p>
          <div class="md-table-wrap">
            <table class="budget-table">
              <thead><tr><th>Провайдер</th><th>Лимит / час</th><th>Лимит / сутки</th><th>Факт</th></tr></thead>
              <tbody>${budgetRows}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  private renderDiagnosticsCard(): string {
    const diag = this.diagnostics;
    let bodyHtml = '<div class="note">Запросите снимок состояния локального сервера для проверки версии Node, платформы и времени работы.</div>';

    if (diag.status === 'loading') {
      bodyHtml = `<div class="note">${icon('refresh', 13)} <span>Загрузка диагностики сервера…</span></div>`;
    } else if (diag.status === 'error') {
      bodyHtml = `<div class="note doctor-status-fail">${icon('error', 13)} <span>${esc(diag.message)}</span></div>`;
    } else if (diag.status === 'ready') {
      const d = diag.data;
      const platform = d.platform ? (PLATFORM_LABEL[d.platform] ?? d.platform) : undefined;
      const rows: Array<[string, string]> = [];
      if (d.node) rows.push(['Версия Node', d.node]);
      if (platform) rows.push(['Платформа', platform]);
      if (typeof d.uptimeSec === 'number' && Number.isFinite(d.uptimeSec)) {
        rows.push(['Время работы', formatUptime(d.uptimeSec)]);
      }
      if (typeof d.memoryRss === 'number' && Number.isFinite(d.memoryRss)) {
        rows.push(['Память (RSS)', formatBytes(d.memoryRss)]);
      }
      if (typeof d.activeTasks === 'number' && Number.isFinite(d.activeTasks)) {
        rows.push(['Активные задачи', String(d.activeTasks)]);
      }
      if (typeof d.port === 'number' && Number.isFinite(d.port)) {
        rows.push(['Порт', String(d.port)]);
      }
      if (typeof d.sameOrigin === 'boolean') {
        rows.push(['Единый источник', d.sameOrigin ? 'Да' : 'Нет']);
      }
      if (d.host) rows.push(['Хост', d.host]);

      bodyHtml = rows.length > 0
        ? `
          <div class="doctor-list">
            ${rows
              .map(
                ([label, val]) => `
                  <div class="doctor-head">
                    <span class="note">${esc(label)}</span>
                    <strong>${esc(val)}</strong>
                  </div>
                `,
              )
              .join('')}
          </div>
          <div class="note">Обновлено: ${esc(new Date(diag.fetchedAt).toLocaleTimeString('ru-RU'))}</div>
        `
        : '<div class="note">Сервер вернул пустой ответ диагностики.</div>';
    }

    return `
      <div class="doctor-item">
        <div class="doctor-head">
          <strong>Снимок состояния сервера</strong>
          <button type="button" class="btn small" data-act="diagnostics-fetch" ${diag.status === 'loading' ? 'disabled' : ''}>
            ${icon('info', 13)}
            <span>Диагностика сервера</span>
          </button>
        </div>
        ${bodyHtml}
      </div>
    `;
  }

  private renderSecurity(s: LandSettings, checks: DoctorCheck[]): string {
    const checksHtml = checks.length === 0
      ? '<p class="note">Нажмите «Проверить систему» для диагностики CLI, прав доступа и портов.</p>'
      : checks
          .map((c) => {
            const statusCls = c.status === 'ok'
              ? 'doctor-status-ok'
              : c.status === 'warn'
                ? 'doctor-status-warn'
                : 'doctor-status-fail';
            const statusSvg = c.status === 'ok'
              ? icon('check', 14)
              : c.status === 'warn'
                ? icon('warn', 14)
                : icon('error', 14);
            const fixBtn = c.fix
              ? `<button type="button" class="btn small primary" data-doctor-fix="${esc(c.fix)}">Исправить автоматически</button>`
              : '';
            return `
              <div class="doctor-item">
                <div class="doctor-head">
                  <div class="chips-row">
                    <span class="${statusCls}">${statusSvg}</span>
                    <strong>${esc(c.title)}</strong>
                  </div>
                  ${fixBtn}
                </div>
                <div class="note">${esc(c.detail)}</div>
              </div>
            `;
          })
          .join('');

    return `
      <div class="settings-section">
        <div class="settings-row">
          <div>
            <label for="setting-shield">Защитный экран Agentic Shield</label>
            <small>Блокирует опасные команды и выход за пределы проекта</small>
          </div>
          <input id="setting-shield" type="checkbox" data-setting="security.shieldEnabled" ${s.security.shieldEnabled ? 'checked' : ''} />
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Безопасность сессий</strong>
          </div>
          <div class="note">Клиент авторизуется по локальному токену WebSocket. Токен не отображается и не сохраняется в интерфейсе.</div>
          <div class="chips-row">
            <button type="button" class="btn" data-act="rotate-token">${icon('shield', 14)}<span>Сменить токен авторизации</span></button>
            <button type="button" class="btn" data-act="clear-cache">Очистить локальный кеш</button>
          </div>
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Резервное копирование</strong>
          </div>
          <div class="note">Экспорт и импорт настроек, сотрудников, пресетов команд и метаданных разговоров.</div>
          <div class="chips-row">
            <button type="button" class="btn primary" data-act="export-backup">${icon('download', 14)}<span>Экспорт резервной копии</span></button>
            <button type="button" class="btn" data-act="trigger-import">${icon('upload', 14)}<span>Импорт из файла…</span></button>
            <label for="backup-file-input" class="sr-only">Файл резервной копии JSON</label>
            <input type="file" id="backup-file-input" accept=".json,application/json" hidden />
          </div>
        </div>

        ${this.renderDiagnosticsCard()}

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Диагностика системы (Doctor)</strong>
            <button type="button" class="btn small" data-act="doctor-run">${icon('refresh', 13)}<span>Проверить систему</span></button>
          </div>
          <div class="doctor-list">${checksHtml}</div>
        </div>
      </div>
    `;
  }

  private renderAbout(): string {
    const version = currentAppVersion();
    const repoHref = safeHref(REPO_URL);
    const licenseHref = safeHref(`${REPO_URL}/blob/main/LICENSE`);
    const noticeHref = safeHref(`${REPO_URL}/blob/main/NOTICE`);
    const donateHref = safeHref(DONATION_URL);

    return `
      <div class="settings-section">
        <div class="doctor-item">
          <div class="doctor-head">
            <strong>land.inc</strong>
            <span class="badge default">v${esc(version)}</span>
          </div>
          <div class="note">Локальная среда управления CLI-агентами и командными сценариями.</div>
          <div class="note">${esc(COPYRIGHT_LABEL)}</div>
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Лицензия</strong>
          </div>
          <div class="note">${esc(LICENSE_SUMMARY)}</div>
          <div class="note">Программа распространяется без гарантий. Она свободно доступна для использования, изучения, изменения и распространения на условиях ${esc(LICENSE_SPDX)}.</div>
          ${
            licenseHref || noticeHref
              ? `<div class="chips-row">
                  ${licenseHref ? `<a class="btn small" href="${esc(licenseHref)}" target="_blank" rel="noopener noreferrer">${icon('external', 13)}<span>LICENSE</span></a>` : ''}
                  ${noticeHref ? `<a class="btn small" href="${esc(noticeHref)}" target="_blank" rel="noopener noreferrer">${icon('external', 13)}<span>NOTICE</span></a>` : ''}
                </div>`
              : ''
          }
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Авторы и репозиторий</strong>
          </div>
          <div class="note">${esc(AUTHORS_LABEL)}</div>
          ${
            repoHref
              ? `<div class="chips-row"><a class="btn small" href="${esc(repoHref)}" target="_blank" rel="noopener noreferrer">${icon('external', 13)}<span>${esc(REPO_URL)}</span></a></div>`
              : ''
          }
        </div>

        <div class="doctor-item">
          <div class="doctor-head">
            <strong>Правила атрибуции и ссылка поддержки</strong>
          </div>
          <div class="note">При создании форка или распространении изменённой версии необходимо сохранять ссылку на оригинальный репозиторий, никнеймы авторов и ссылку для поддержки проекта.</div>
          <div class="note">Сохранение ссылки поддержки (${esc(DONATION_URL)}) носит информационный и добровольный характер и не накладывает обязательств по оплате.</div>
        </div>

        <div class="chips-row">
          ${
            donateHref
              ? `<a class="btn primary" href="${esc(donateHref)}" target="_blank" rel="noopener noreferrer">${icon('heart', 15)}<span>Поддержать проект на Lava.top</span></a>`
              : ''
          }
          <button type="button" class="btn" data-act="replay-onboarding">${icon('compass', 15)}<span>Повторить обучение</span></button>
        </div>
      </div>
    `;
  }

  private bindDelegatedEvents(): void {
    this.el.addEventListener('click', this.onClick);
    this.el.addEventListener('input', this.onInput);
    this.el.addEventListener('change', this.onChange);
    this.el.addEventListener('keydown', this.onKeydown);
    this.el.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointerup', this.onPointerEnd);
    window.addEventListener('pointercancel', this.onPointerEnd);
    window.addEventListener('blur', this.onPointerEnd);

    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      this.themeObserver = new MutationObserver(() => {
        if (this.destroyed) return;
        const panel = this.sectionPanels.get('general');
        if (panel) this.syncThemeSelect(panel, store.settings);
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }
  }

  private readonly onPointerDown = (event: Event): void => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.dataset.setting === 'general.uiScale') {
      this.draggingUiScale = true;
    }
  };

  private readonly onPointerEnd = (): void => {
    this.draggingUiScale = false;
  };

  private readonly onKeydown = (event: KeyboardEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target || !target.matches('.settings-nav button[data-sec]')) return;
    const current = target.dataset.sec;
    if (!isSettingsSection(current)) return;

    const idx = SECTION_ORDER.indexOf(current);
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % SECTION_ORDER.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + SECTION_ORDER.length) % SECTION_ORDER.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = SECTION_ORDER.length - 1;
    if (nextIdx < 0) return;

    event.preventDefault();
    const nextSec = SECTION_ORDER[nextIdx];
    this.showSection(nextSec);
    this.navButtons.get(nextSec)?.focus();
  };

  private readonly onInput = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.dataset.setting !== 'general.uiScale') return;

    const scale = clampUiScale(Number(target.value));
    document.documentElement.style.setProperty('--ui-scale', String(scale));
    const label = this.el.querySelector<HTMLElement>('[data-scale-label]');
    if (label) label.textContent = formatScalePercent(scale);
    this.onScaleChange?.(scale);
  };

  private readonly onChange = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;

    if (target.id === 'backup-file-input' && target instanceof HTMLInputElement) {
      this.handleBackupImportInput(target);
      return;
    }

    if (target.dataset.setting) {
      if (target.dataset.setting === 'general.uiScale') {
        this.draggingUiScale = false;
      }
      void this.handleSettingChange(target);
      return;
    }

    if (target.dataset.providerOverride && target instanceof HTMLInputElement) {
      const ex = target.dataset.providerOverride as Executor;
      if (!EXECUTOR_IDS.includes(ex)) return;
      const val = target.value.trim() || undefined;
      void this.update(
        { providers: { [ex]: { pathOverride: val } } },
        `Путь для ${providerLabel(ex)} сохранён`,
      );
      return;
    }

    if (target.dataset.providerUrl === 'ollama' && target instanceof HTMLInputElement) {
      const check = validateHttpUrl(target.value);
      if (!check.ok) {
        target.setAttribute('aria-invalid', 'true');
        showToast(check.error, 'bad');
        return;
      }
      target.removeAttribute('aria-invalid');
      target.value = check.url;
      void this.update(
        { providers: { ollama: { baseUrl: check.url } } },
        'Адрес сервера Ollama сохранён',
      );
      return;
    }

    if (target.dataset.budgetExecutor && target.dataset.budgetField && target instanceof HTMLInputElement) {
      const ex = target.dataset.budgetExecutor as Executor;
      const field = target.dataset.budgetField;
      if (!EXECUTOR_IDS.includes(ex) || (field !== 'hourlyRequests' && field !== 'dailyRequests')) return;
      const raw = target.value.trim();
      const max = field === 'hourlyRequests' ? 10_000 : 100_000;
      const parsed = raw === '' ? 0 : Math.round(Number(raw));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
        target.setAttribute('aria-invalid', 'true');
        showToast(`Укажите число от 0 до ${max}`, 'bad');
        return;
      }
      target.removeAttribute('aria-invalid');
      target.value = parsed > 0 ? String(parsed) : '';
      void this.update(
        { orchestration: { softBudgets: { [ex]: { [field]: parsed } } } },
        parsed > 0 ? `Мягкий бюджет для ${providerLabel(ex)} сохранён` : `Мягкий бюджет для ${providerLabel(ex)} сброшен`,
      );
      return;
    }

    if (target.dataset.mcpToggle && target instanceof HTMLInputElement) {
      const id = target.dataset.mcpToggle as McpId;
      const meta = mcpMeta(id);
      void this.update(
        { mcp: { enabled: { [id]: target.checked } as Record<McpId, boolean> } },
        `${meta.name}: ${target.checked ? 'включён' : 'выключен'}`,
      );
    }
  };

  private readonly onClick = (event: Event): void => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const navBtn = target.closest<HTMLButtonElement>('.settings-nav button[data-sec]');
    if (navBtn && isSettingsSection(navBtn.dataset.sec)) {
      this.showSection(navBtn.dataset.sec);
      return;
    }

    const scanUseBtn = target.closest<HTMLButtonElement>('[data-scan-use]');
    if (scanUseBtn) {
      const ex = scanUseBtn.dataset.scanUse as Executor;
      if (!EXECUTOR_IDS.includes(ex)) return;
      const path = scanUseBtn.dataset.path ?? '';
      if (!path) return;
      void this.update(
        { providers: { [ex]: { pathOverride: path } } },
        `Выбран путь для ${providerLabel(ex)}`,
      );
      return;
    }

    const mcpInstallBtn = target.closest<HTMLButtonElement>('[data-mcp-install]');
    if (mcpInstallBtn) {
      const id = mcpInstallBtn.dataset.mcpInstall as McpId;
      if (!MCP_IDS.includes(id)) return;
      void this.installMcp(id);
      return;
    }

    const fixBtn = target.closest<HTMLButtonElement>('[data-doctor-fix]');
    if (fixBtn) {
      const fixId = fixBtn.dataset.doctorFix?.trim();
      if (!fixId) return;
      if (!this.send({ type: 'doctor.fix', id: fixId })) {
        showToast(OFFLINE_MESSAGE, 'bad');
        return;
      }
      showToast('Запущено автоматическое исправление', 'info');
      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-act]');
    if (!actionEl) return;
    this.handleAction(actionEl.dataset.act ?? '');
  };

  private handleAction(action: string): void {
    switch (action) {
      case 'providers-scan':
        this.runProviderScan();
        return;
      case 'rescan-models':
        if (!this.send({ type: 'models.rescan' })) {
          showToast(OFFLINE_MESSAGE, 'bad');
          return;
        }
        showToast('Запрошено обновление каталога моделей', 'info');
        return;
      case 'rotate-token':
        this.confirmRotateToken();
        return;
      case 'clear-cache':
        void this.sendWithAck(
          (requestId) => ({ type: 'cache.clear', requestId }),
          { okMsg: 'Локальный кеш очищен', failMsg: 'Не удалось очистить локальный кеш' },
        );
        return;
      case 'export-backup':
        this.exportBackup();
        return;
      case 'trigger-import':
        this.el.querySelector<HTMLInputElement>('#backup-file-input')?.click();
        return;
      case 'doctor-run':
        if (!this.send({ type: 'doctor.run' })) {
          showToast(OFFLINE_MESSAGE, 'bad');
          return;
        }
        showToast('Запущена диагностика системы', 'info');
        return;
      case 'diagnostics-fetch':
        void this.loadDiagnostics();
        return;
      case 'replay-onboarding':
        this.replayOnboarding();
        return;
      case 'quotas-reset':
        void this.sendWithAck(
          (requestId) => ({ type: 'quotas.reset', requestId }),
          { okMsg: 'Локальные счётчики сброшены', failMsg: 'Не удалось сбросить счётчики' },
        );
        return;
    }
  }

  private async handleSettingChange(input: HTMLInputElement | HTMLSelectElement): Promise<void> {
    const path = input.dataset.setting;
    if (!path) return;

    let val: unknown;
    if (input instanceof HTMLInputElement && input.type === 'checkbox') {
      val = input.checked;
    } else if (input instanceof HTMLInputElement && input.type === 'range') {
      val = path === 'general.uiScale' ? clampUiScale(Number(input.value)) : Number(input.value);
    } else if (input instanceof HTMLInputElement && input.type === 'number') {
      const checked = validateNumericSetting(path, Number(input.value));
      if (!checked.ok) {
        input.setAttribute('aria-invalid', 'true');
        showToast(checked.error, 'bad');
        return;
      }
      input.removeAttribute('aria-invalid');
      input.value = String(checked.value);
      val = checked.value;
    } else if (path === 'general.fps') {
      val = Number(input.value) === 30 ? 30 : 60;
    } else {
      val = input.value;
    }

    if (path === 'general.uiScale') {
      const scale = val as number;
      const label = this.el.querySelector<HTMLElement>('[data-scale-label]');
      if (label) label.textContent = formatScalePercent(scale);
      document.documentElement.style.setProperty('--ui-scale', String(scale));
    }

    if (path === 'general.browserNotifications' && val === true) {
      const permission = await requestDesktopNotificationPermission();
      if (permission !== 'granted') {
        if (input instanceof HTMLInputElement) input.checked = false;
        showToast(
          permission === 'unsupported'
            ? 'Браузер не поддерживает системные уведомления'
            : 'Разрешение на уведомления не выдано в браузере',
          'warn',
        );
        if (store.settings.general.browserNotifications) {
          void this.update({ general: { browserNotifications: false } });
        }
        return;
      }
      notifyDesktop('land.inc', 'Уведомления браузера включены');
    }

    const parts = path.split('.');
    if (parts.length !== 2) return;
    const section = parts[0] as keyof LandSettings;
    const field = parts[1];
    if (section === 'orchestration' && field === 'minStepDelaySec') {
      await this.update({ orchestration: { minStepDelayMs: Number(val) * 1_000 } });
      return;
    }
    await this.update({ [section]: { [field]: val } } as DeepPartial<LandSettings>);
  }

  private runProviderScan(): void {
    if (store.scanning) return;
    store.scanning = true;
    store.emit('providers.scan');

    const sent = this.send({ type: 'providers.scan', apply: true, requestId: randomId('req') });
    if (!sent) {
      store.scanning = false;
      store.emit('providers.scan');
      showToast(OFFLINE_MESSAGE, 'bad');
    }
  }

  private async installMcp(id: McpId): Promise<void> {
    if (this.pendingMcpInstalls.has(id)) return;
    const meta = mcpMeta(id);
    const requestId = randomId('req');
    this.pendingMcpInstalls.set(id, requestId);
    this.renderSection('mcp', true);

    const res = await this.sendWithAck(
      () => ({ type: 'mcp.install', id, requestId }),
      {
        pendingMsg: `Установка ${meta.name}…`,
        okMsg: `${meta.name} установлен`,
        failMsg: `Не удалось установить ${meta.name}`,
        timeoutMs: MCP_INSTALL_TIMEOUT_MS,
      },
      requestId,
    );

    this.pendingMcpInstalls.delete(id);
    if (!res.ok) {
      this.renderSection('mcp', true);
    }
  }

  private confirmRotateToken(): void {
    showModal({
      title: 'Сменить токен авторизации',
      content: '<p class="note">Текущая сессия WebSocket будет обновлена, и клиент автоматически переподключится с новым токеном.</p>',
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        {
          label: 'Сменить токен',
          kind: 'primary',
          onClick: (m) => {
            m.close();
            void this.sendWithAck(
              (requestId) => ({ type: 'token.rotate', requestId }),
              {
                okMsg: 'Токен авторизации обновлён',
                failMsg: 'Не удалось обновить токен авторизации',
              },
            );
          },
        },
      ],
    });
  }

  private exportBackup(): void {
    const requestId = randomId('req');
    this.backupExportReqId = requestId;
    if (!this.send({ type: 'backup.export', requestId })) {
      this.backupExportReqId = undefined;
      showToast(OFFLINE_MESSAGE, 'bad');
      return;
    }
    showToast('Подготовка резервной копии…', 'info');
  }

  private handleBackupImportInput(fileInput: HTMLInputElement): void {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) {
      showToast(`Файл резервной копии слишком большой (максимум ${formatBytes(MAX_BACKUP_BYTES)})`, 'bad');
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(String(e.target?.result ?? '')) as unknown;
        if (!isValidBackup(parsed)) {
          showToast('Неверный формат файла резервной копии (ожидается land-backup 1.5 или 2.0)', 'bad');
          return;
        }
        void this.sendWithAck(
          (requestId) => ({ type: 'backup.import', requestId, backup: parsed }),
          {
            pendingMsg: 'Импорт резервной копии…',
            okMsg: 'Резервная копия импортирована',
            failMsg: 'Не удалось импортировать резервную копию',
          },
        );
      } catch {
        showToast('Ошибка при чтении JSON-файла', 'bad');
      }
    };
    reader.onerror = () => {
      showToast('Не удалось прочитать выбранный файл', 'bad');
    };
    reader.readAsText(file);
  }

  private async loadDiagnostics(): Promise<void> {
    if (this.diagnostics.status === 'loading') return;
    this.diagnostics = { status: 'loading' };
    this.renderSection('security', true);

    try {
      const data = await this.diagnosticsFetcher();
      if (this.destroyed) return;
      this.diagnostics = { status: 'ready', data, fetchedAt: Date.now() };
    } catch (err) {
      if (this.destroyed) return;
      const message = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : 'Не удалось загрузить диагностику сервера.';
      this.diagnostics = { status: 'error', message };
    }
    this.renderSection('security', true);
  }

  private replayOnboarding(): void {
    if (this.onReplayOnboarding) {
      this.onReplayOnboarding();
      return;
    }
    window.dispatchEvent(new CustomEvent('land:replay-onboarding'));
  }

  private async sendWithAck(
    build: (requestId: string) => ClientMessage,
    opts: AckOptions,
    presetRequestId?: string,
  ): Promise<{ ok: boolean; message?: string }> {
    const requestId = presetRequestId ?? randomId('req');
    const sent = this.send(build(requestId));
    if (!sent) {
      showToast(OFFLINE_MESSAGE, 'bad');
      return { ok: false, message: OFFLINE_MESSAGE };
    }
    if (opts.pendingMsg) {
      showToast(opts.pendingMsg, 'info');
    }

    const ack = await store.expectAck(requestId, opts.timeoutMs);
    if (ack.ok) {
      if (opts.okMsg) showToast(opts.okMsg, 'ok');
    } else {
      showToast(ack.message?.trim() || opts.failMsg, 'bad');
    }
    return ack;
  }

  private async update(patch: DeepPartial<LandSettings>, okMsg?: string): Promise<void> {
    const previous = structuredClone(store.settings);
    const next = mergeSettingsSnapshot(previous, patch);
    store.settings = next;
    this.applySideEffects(patch, next);
    store.emit('settings');

    const res = await this.sendWithAck(
      (requestId) => ({ type: 'settings.update', patch, requestId }),
      {
        ...(okMsg ? { okMsg } : {}),
        failMsg: 'Не удалось сохранить настройки',
      },
    );

    if (!res.ok) {
      const reverted = revertSettingsPatch(store.settings, previous, patch);
      store.settings = reverted;
      this.applySideEffects(patch, reverted);
      store.emit('settings');
    }
  }

  private applySideEffects(patch: DeepPartial<LandSettings>, next: LandSettings): void {
    if (patch.general?.theme) this.onThemeChange?.(next.general.theme);
    if (patch.general?.uiScale !== undefined) {
      const scale = clampUiScale(next.general.uiScale);
      document.documentElement.style.setProperty('--ui-scale', String(scale));
      this.onScaleChange?.(scale);
    }
    if (patch.general?.fps !== undefined || patch.general?.backgroundPowerSave !== undefined) {
      this.onFpsChange?.(next.general.fps, next.general.backgroundPowerSave);
    }
    if (patch.general?.residents !== undefined) {
      this.onResidentsChange?.(next.general.residents);
    }
  }
}
