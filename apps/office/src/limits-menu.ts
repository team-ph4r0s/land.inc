// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import {
  EXECUTOR_IDS,
  type ClientMessage,
  type Executor,
  type ModelUsageEntry,
  type ProviderAuthMode,
  type ProviderQuotaSnapshot,
  type RateLimitWindow,
} from '@land/protocol';
import { icon } from './icons';
import { store } from './store';
import { esc } from './ui-kit';
import { formatCountdown, formatTokens, providerLabel, providerShort, randomId } from './utils';

const POPOVER_TITLE = 'Лимиты и квоты';
const COUNTDOWN_TICK_MS = 1_000;
const POPOVER_OPEN_EVENT = 'land:popover-open';
const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

const AUTH_MODE_LABEL: Record<ProviderAuthMode, string> = {
  'subscription-cli': 'Подписка (CLI)',
  'api-key': 'API-ключ',
  local: 'Локально',
  unknown: 'Не проверено',
};

function resolveMountPoint(targetHeader: HTMLElement): {
  container: HTMLElement;
  beforeEl: ChildNode | null;
} {
  const barActions = targetHeader.matches('.bar-actions')
    ? targetHeader
    : targetHeader.querySelector<HTMLElement>('.bar-actions');

  if (barActions) {
    const versionEl = barActions.querySelector<HTMLElement>('#office-version');
    const beforeEl = versionEl && versionEl.parentElement === barActions
      ? versionEl
      : barActions.firstChild;
    return { container: barActions, beforeEl };
  }

  const appBar = targetHeader.matches('.app-bar')
    ? targetHeader
    : targetHeader.querySelector<HTMLElement>('.app-bar');
  return { container: appBar ?? targetHeader, beforeEl: null };
}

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

function resolveDotState(list: readonly ProviderQuotaSnapshot[], now: number): 'ok' | 'warn' | 'bad' | 'idle' {
  if (list.length === 0) return 'idle';
  if (list.some((q) => (q.cooldownUntil ?? 0) > now || q.status === 'cooldown')) return 'bad';
  if (list.some((q) => q.status === 'near-limit')) return 'warn';
  if (list.some((q) => q.status === 'ok' || q.status === 'unlimited')) return 'ok';
  return 'idle';
}

function hasActiveCooldown(list: readonly ProviderQuotaSnapshot[], now: number): boolean {
  return list.some((q) => typeof q.cooldownUntil === 'number' && q.cooldownUntil > now);
}

function renderWindow(w: RateLimitWindow, now: number): string {
  const pct = windowPercent(w);
  const resetHtml = w.resetsAt && w.resetsAt > now
    ? ` · сброс через <span data-countdown-until="${Math.floor(w.resetsAt)}">${esc(formatCountdown(w.resetsAt, now))}</span>`
    : '';
  const numericText = pct !== undefined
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
  return `
    <div class="limit-window ${tone}">
      <div class="limit-window-head">
        <span>${esc(w.label)}</span>
        <span class="limit-window-val">${esc(numericText)}${resetHtml}</span>
      </div>
      ${bar}
    </div>
  `;
}

function renderModelRow(m: ModelUsageEntry, now: number): string {
  const tokens = m.inputTokens > 0 || m.outputTokens > 0
    ? `${formatTokens(m.inputTokens)} → ${formatTokens(m.outputTokens)} ток`
    : '';
  const cool = m.rateLimitedUntil && m.rateLimitedUntil > now
    ? `<span class="badge failed">пауза <span data-countdown-until="${Math.floor(m.rateLimitedUntil)}">${esc(formatCountdown(m.rateLimitedUntil, now))}</span></span>`
    : '';
  const parts = [
    `${m.requestsDay} за сут.`,
    m.requestsHour > 0 ? `${m.requestsHour} за час` : '',
    tokens,
  ].filter(Boolean).join(' · ');
  return `
    <div class="limit-model-row">
      <div class="limit-model-head">
        <code>${esc(m.model)}</code>
        ${cool}
      </div>
      <div class="note">${esc(parts)}</div>
      ${m.lastError ? `<div class="note limit-error">${esc(m.lastError)}</div>` : ''}
    </div>
  `;
}

function renderProviderCard(executor: Executor, snap: ProviderQuotaSnapshot | undefined, now: number): string {
  const name = providerLabel(executor);
  const authMode = snap?.authMode ?? 'unknown';
  const authLabel = AUTH_MODE_LABEL[authMode] ?? AUTH_MODE_LABEL.unknown;
  const cooling = typeof snap?.cooldownUntil === 'number' && snap.cooldownUntil > now;
  const nearLimit = !cooling && snap?.status === 'near-limit';

  const statusBadge = cooling
    ? `<span class="badge failed">${icon('pause', 11)}<span>Пауза <span data-countdown-until="${Math.floor(snap!.cooldownUntil!)}">${esc(formatCountdown(snap!.cooldownUntil!, now))}</span></span></span>`
    : nearLimit
      ? '<span class="badge warn">Близко к лимиту</span>'
      : '';

  const windows = (snap?.windows ?? []).map((w) => renderWindow(w, now)).join('');
  const dayTotal = snap
    ? snap.inputTokensDay > 0 || snap.outputTokensDay > 0
      ? `Сегодня: ${snap.requestsDay} запр. · ${formatTokens(snap.inputTokensDay)} → ${formatTokens(snap.outputTokensDay)} ток`
      : snap.requestsDay > 0
        ? `Сегодня: ${snap.requestsDay} запр. (${snap.requestsHour} за час)`
        : 'Сегодня: 0 запросов'
    : 'Нет данных телеметрии';

  const unlimitedNote = snap?.source === 'unlimited'
    ? '<span class="note">Локальный запуск без внешнего лимита</span>'
    : '';

  const models = snap?.models ?? [];
  const modelsDetails = models.length > 0
    ? `<details class="limit-models"><summary>По моделям (${models.length})</summary><div class="limit-models-list">${models.map((m) => renderModelRow(m, now)).join('')}</div></details>`
    : '';

  return `
    <div class="limit-provider" data-limit-provider="${esc(executor)}">
      <div class="limit-provider-head">
        <div class="limit-provider-title">
          <span class="provider-tag ${esc(executor)}" data-provider="${esc(executor)}">${esc(providerShort(executor))}</span>
          <strong>${esc(name)}</strong>
        </div>
        <div class="limit-provider-badges">
          <span class="badge default">${esc(authLabel)}</span>
          ${statusBadge}
        </div>
      </div>
      ${cooling && snap?.cooldownReason ? `<div class="note limit-error">${esc(snap.cooldownReason)}</div>` : ''}
      ${windows}
      <div class="note">${esc(dayTotal)}</div>
      ${unlimitedNote}
      ${snap?.note && snap.source !== 'unlimited' ? `<div class="note">${esc(snap.note)}</div>` : ''}
      ${modelsDetails}
    </div>
  `;
}

export interface LimitsMenuOptions {
  onOpenSettings?: () => void;
}

export class LimitsMenuComponent {
  private readonly wrap: HTMLElement;
  private readonly menu: HTMLElement;
  private readonly btn: HTMLButtonElement;
  private readonly popoverId: string;
  private readonly send: (m: ClientMessage) => boolean;
  private readonly onOpenSettings?: () => void;
  private readonly unsubscribe: () => void;
  private isOpen = false;
  private destroyed = false;
  private countdownTimer: number | null = null;

  private readonly onTriggerClick = (event: MouseEvent): void => {
    event.stopPropagation();
    this.toggle();
  };

  private readonly onMenuClick = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    if (target.closest('[data-limits-close]')) {
      event.stopPropagation();
      this.close(true);
      return;
    }

    if (target.closest('[data-limits-refresh]')) {
      event.stopPropagation();
      this.send({ type: 'quotas.refresh' });
      return;
    }

    if (target.closest('[data-limits-settings]')) {
      event.stopPropagation();
      this.close(false);
      this.onOpenSettings?.();
    }
  };

  private readonly onDocPointerDown = (event: Event): void => {
    if (!this.isOpen) return;
    const target = event.target;
    if (target instanceof Node && this.wrap.contains(target)) return;
    this.close(false);
  };

  private readonly onDocClick = (event: MouseEvent): void => {
    if (!this.isOpen) return;
    const target = event.target;
    if (target instanceof Node && this.wrap.contains(target)) return;
    this.close(false);
  };

  private readonly onDocKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    event.stopPropagation();
    this.close(true);
  };

  private readonly onSiblingPopoverOpen = (event: Event): void => {
    if (!this.isOpen) return;
    if (event instanceof CustomEvent && event.detail === this.popoverId) return;
    this.close(false);
  };

  constructor(targetHeader: HTMLElement, send: (m: ClientMessage) => boolean, options: LimitsMenuOptions = {}) {
    this.send = send;
    this.onOpenSettings = options.onOpenSettings;
    this.popoverId = randomId('limits-popover');

    this.wrap = document.createElement('div');
    this.wrap.className = 'mcp-dropdown-wrap limits-dropdown-wrap';

    this.btn = document.createElement('button');
    this.btn.type = 'button';
    this.btn.className = 'mcp-menu-btn limits-menu-btn';
    this.btn.setAttribute('aria-haspopup', 'true');
    this.btn.setAttribute('aria-expanded', 'false');
    this.btn.setAttribute('aria-controls', this.popoverId);
    this.btn.setAttribute('aria-label', POPOVER_TITLE);
    this.btn.setAttribute('title', `${POPOVER_TITLE} (L)`);

    this.menu = document.createElement('div');
    this.menu.id = this.popoverId;
    this.menu.className = 'mcp-popover limits-popover';
    this.menu.setAttribute('role', 'dialog');
    this.menu.setAttribute('aria-label', POPOVER_TITLE);
    this.menu.hidden = true;

    this.wrap.appendChild(this.btn);
    this.wrap.appendChild(this.menu);

    const { container, beforeEl } = resolveMountPoint(targetHeader);
    if (beforeEl) container.insertBefore(this.wrap, beforeEl);
    else container.appendChild(this.wrap);

    this.btn.addEventListener('click', this.onTriggerClick);
    this.menu.addEventListener('click', this.onMenuClick);
    document.addEventListener('pointerdown', this.onDocPointerDown);
    document.addEventListener('click', this.onDocClick);
    document.addEventListener('keydown', this.onDocKeyDown);
    document.addEventListener(POPOVER_OPEN_EVENT, this.onSiblingPopoverOpen);

    this.render();
    this.unsubscribe = store.on('quotas', () => {
      this.render();
      this.syncCountdownTimer();
    });
  }

  isOpenState(): boolean {
    return this.isOpen;
  }

  toggle(): void {
    if (this.isOpen) this.close(false);
    else this.open();
  }

  open(): void {
    if (this.destroyed) return;
    const wasOpen = this.isOpen;
    this.isOpen = true;
    if (!wasOpen) {
      document.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: this.popoverId }));
    }
    this.btn.setAttribute('aria-expanded', 'true');
    this.menu.hidden = false;
    this.render();
    this.syncCountdownTimer();
    if (!wasOpen) {
      this.menu.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus({ preventScroll: true });
    }
  }

  close(restoreFocus = false): void {
    const wasOpen = this.isOpen;
    this.isOpen = false;
    this.btn.setAttribute('aria-expanded', 'false');
    this.menu.hidden = true;
    this.clearCountdownTimer();
    if (restoreFocus && wasOpen && !this.destroyed) {
      this.btn.focus();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.isOpen = false;
    this.clearCountdownTimer();
    this.unsubscribe();
    this.btn.removeEventListener('click', this.onTriggerClick);
    this.menu.removeEventListener('click', this.onMenuClick);
    document.removeEventListener('pointerdown', this.onDocPointerDown);
    document.removeEventListener('click', this.onDocClick);
    document.removeEventListener('keydown', this.onDocKeyDown);
    document.removeEventListener(POPOVER_OPEN_EVENT, this.onSiblingPopoverOpen);
    this.wrap.remove();
  }

  private clearCountdownTimer(): void {
    if (this.countdownTimer !== null) {
      window.clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  private updateCountdowns(now: number): boolean {
    let expired = false;
    this.menu.querySelectorAll<HTMLElement>('[data-countdown-until]').forEach((el) => {
      const until = Number(el.dataset.countdownUntil);
      if (!Number.isFinite(until)) return;
      if (until <= now) {
        expired = true;
        el.textContent = '0 с';
        return;
      }
      el.textContent = formatCountdown(until, now);
    });
    return expired;
  }

  private syncCountdownTimer(): void {
    if (this.destroyed || !this.isOpen || !hasActiveCooldown(store.quotas, Date.now())) {
      this.clearCountdownTimer();
      return;
    }
    if (this.countdownTimer !== null) return;
    this.countdownTimer = window.setInterval(() => {
      if (this.destroyed || !this.isOpen) {
        this.clearCountdownTimer();
        return;
      }
      const now = Date.now();
      const expired = this.updateCountdowns(now);
      const stillCooling = hasActiveCooldown(store.quotas, now);
      if (expired || !stillCooling) {
        this.render();
      }
      if (!stillCooling) {
        this.clearCountdownTimer();
      }
    }, COUNTDOWN_TICK_MS);
  }

  private captureFocusKey(): string | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.menu.contains(active)) return null;
    if (active.hasAttribute('data-limits-refresh')) return 'refresh';
    if (active.hasAttribute('data-limits-close')) return 'close';
    if (active.hasAttribute('data-limits-settings')) return 'settings';
    if (active.tagName === 'SUMMARY') {
      const id = active.closest<HTMLElement>('[data-limit-provider]')?.dataset.limitProvider;
      if (id) return `models:${id}`;
    }
    return null;
  }

  private restoreFocusKey(key: string | null): void {
    if (!key || !this.isOpen) return;
    if (key === 'refresh') {
      this.menu.querySelector<HTMLElement>('[data-limits-refresh]')?.focus({ preventScroll: true });
      return;
    }
    if (key === 'close') {
      this.menu.querySelector<HTMLElement>('[data-limits-close]')?.focus({ preventScroll: true });
      return;
    }
    if (key === 'settings') {
      this.menu.querySelector<HTMLElement>('[data-limits-settings]')?.focus({ preventScroll: true });
      return;
    }
    if (key.startsWith('models:')) {
      const id = key.slice('models:'.length);
      const target = Array.from(this.menu.querySelectorAll<HTMLElement>('[data-limit-provider]'))
        .find((el) => el.dataset.limitProvider === id)
        ?.querySelector<HTMLElement>('details.limit-models > summary');
      target?.focus({ preventScroll: true });
    }
  }

  private render(): void {
    if (this.destroyed) return;
    const now = Date.now();
    const dotState = resolveDotState(store.quotas, now);
    const dotClass = dotState === 'ok' ? 'active' : dotState === 'warn' ? 'missing' : dotState === 'bad' ? 'failed' : 'idle';
    this.btn.innerHTML = `${icon('gauge', 15)}<span>Лимиты</span><span class="mcp-dot ${dotClass}" aria-hidden="true"></span>${icon('chevronDown', 12)}`;

    if (!this.isOpen) return;

    const focusKey = this.captureFocusKey();
    const openModels = new Set<string>();
    this.menu.querySelectorAll<HTMLDetailsElement>('.limit-provider[data-limit-provider] details[open]').forEach((d) => {
      const id = d.closest<HTMLElement>('[data-limit-provider]')?.dataset.limitProvider;
      if (id) openModels.add(id);
    });

    const cards = EXECUTOR_IDS.map((ex) => {
      const snap = store.getProviderQuota(ex);
      const html = renderProviderCard(ex, snap, now);
      return openModels.has(ex) ? html.replace('<details class="limit-models">', '<details class="limit-models" open>') : html;
    }).join('');

    this.menu.innerHTML = `
      <div class="limits-popover-head">
        <div class="mcp-dropdown-title">${esc(POPOVER_TITLE)}</div>
        <div class="limits-head-actions">
          <button type="button" class="btn small" data-limits-refresh aria-label="Обновить лимиты">${icon('refresh', 13)}</button>
          <button type="button" class="btn small" data-limits-close aria-label="Закрыть">${icon('close', 13)}</button>
        </div>
      </div>
      <div class="limits-list">${cards}</div>
      <p class="note limits-source-note">По данным CLI и локальному учёту — без проксирования токенов.</p>
      <div class="limits-footer">
        <button type="button" class="btn small" data-limits-settings>${icon('sliders', 13)} Правила и бюджеты</button>
      </div>
    `;

    this.restoreFocusKey(focusKey);
  }
}
