import {
  type ClientMessage,
  type McpId,
  type McpStatus,
} from '@land/protocol';
import { icon } from './icons';
import { store } from './store';
import { esc, showToast } from './ui-kit';
import { randomId } from './utils';

type McpIconName = 'plug' | 'shield' | 'file' | 'check' | 'warn' | 'download' | 'close' | 'chevronDown';

interface McpMeta {
  name: string;
  desc: string;
  icon: McpIconName;
}

const DEFAULT_MAX_CHARS = 400_000;
const APPROX_CHARS_PER_TOKEN = 4;
const INSTALL_TIMEOUT_MS = 60_000;
const POPOVER_TITLE = 'Инструменты и контекст';
const POPOVER_OPEN_EVENT = 'land:popover-open';
const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

const VALID_STATES = new Set<McpStatus['state']>(['active', 'missing', 'installing', 'failed']);

const MCP_META: Record<McpId, McpMeta> = {
  markitdown: {
    name: 'MarkItDown',
    desc: 'Конвертация документов в Markdown',
    icon: 'file',
  },
  'context-budget': {
    name: 'Context Budget',
    desc: 'Контроль объёма текста и лимитов контекста',
    icon: 'plug',
  },
  'strategic-compact': {
    name: 'Strategic Compact',
    desc: 'Сжатие длинных цепочек рассуждений',
    icon: 'plug',
  },
  'agentic-shield': {
    name: 'Agentic Shield',
    desc: 'Проверка и защита от опасных команд',
    icon: 'shield',
  },
};

function safeState(state: McpStatus['state']): McpStatus['state'] {
  return VALID_STATES.has(state) ? state : 'missing';
}

function getMeta(id: McpId): McpMeta {
  return Object.hasOwn(MCP_META, id) ? MCP_META[id] : { name: String(id), desc: '', icon: 'plug' };
}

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

function resolveTopDotState(list: McpStatus[]): McpStatus['state'] | 'idle' {
  if (list.length === 0) return 'idle';
  if (list.some((m) => m.state === 'installing')) return 'installing';
  if (list.some((m) => m.state === 'failed')) return 'failed';
  if (list.some((m) => m.state === 'missing')) return 'missing';
  return 'active';
}

function renderStatusControl(item: McpStatus): string {
  const state = safeState(item.state);
  const safeId = esc(item.id);

  if (state === 'missing' || state === 'failed') {
    const label = state === 'failed' ? 'Повторить' : 'Установить';
    return `<button type="button" class="btn small" data-install="${safeId}">${icon('download', 14)}<span>${label}</span></button>`;
  }

  if (state === 'installing') {
    return `<span class="badge running">${icon('download', 12)}<span>Установка</span></span>`;
  }

  return `<span class="badge mcp">${icon('check', 12)}<span>Активен</span></span>`;
}

export class McpMenuComponent {
  private readonly wrap: HTMLElement;
  private readonly menu: HTMLElement;
  private readonly btn: HTMLButtonElement;
  private readonly popoverId: string;
  private readonly send: (m: ClientMessage) => boolean;
  private readonly pendingInstalls = new Map<McpId, string>();
  private readonly installErrors = new Map<McpId, string>();
  private readonly unsubscribeMcp: () => void;
  private isOpen = false;
  private destroyed = false;

  private readonly onTriggerClick = (event: MouseEvent): void => {
    event.stopPropagation();
    this.toggle();
  };

  private readonly onMenuClick = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    if (target.closest('[data-mcp-close]')) {
      event.stopPropagation();
      this.close(true);
      return;
    }

    const installBtn = target.closest<HTMLButtonElement>('[data-install]');
    if (!installBtn) return;

    event.stopPropagation();
    const rawId = installBtn.dataset.install ?? '';
    const item = store.mcp.find((m) => m.id === rawId);
    if (!item) return;

    this.installTool(item.id);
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

  constructor(targetHeader: HTMLElement, send: (m: ClientMessage) => boolean) {
    this.send = send;
    this.popoverId = randomId('mcp-popover');

    this.wrap = document.createElement('div');
    this.wrap.className = 'mcp-dropdown-wrap';

    this.btn = document.createElement('button');
    this.btn.type = 'button';
    this.btn.className = 'mcp-menu-btn';
    this.btn.setAttribute('aria-haspopup', 'true');
    this.btn.setAttribute('aria-expanded', 'false');
    this.btn.setAttribute('aria-controls', this.popoverId);
    this.btn.setAttribute('aria-label', POPOVER_TITLE);

    this.menu = document.createElement('div');
    this.menu.id = this.popoverId;
    this.menu.className = 'mcp-popover';
    this.menu.setAttribute('role', 'dialog');
    this.menu.setAttribute('aria-label', POPOVER_TITLE);
    this.menu.hidden = true;

    this.wrap.appendChild(this.btn);
    this.wrap.appendChild(this.menu);

    const { container, beforeEl } = resolveMountPoint(targetHeader);
    if (beforeEl) {
      container.insertBefore(this.wrap, beforeEl);
    } else {
      container.appendChild(this.wrap);
    }

    this.btn.addEventListener('click', this.onTriggerClick);
    this.menu.addEventListener('click', this.onMenuClick);
    document.addEventListener('pointerdown', this.onDocPointerDown);
    document.addEventListener('click', this.onDocClick);
    document.addEventListener('keydown', this.onDocKeyDown);
    document.addEventListener(POPOVER_OPEN_EVENT, this.onSiblingPopoverOpen);

    this.render();
    this.unsubscribeMcp = store.on('mcp', () => {
      this.clearResolvedErrors();
      this.render();
    });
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
    if (!wasOpen) {
      this.menu.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus({ preventScroll: true });
    }
  }

  close(restoreFocus = false): void {
    const wasOpen = this.isOpen;
    this.isOpen = false;
    this.btn.setAttribute('aria-expanded', 'false');
    this.menu.hidden = true;
    if (restoreFocus && wasOpen && !this.destroyed) {
      this.btn.focus();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.isOpen = false;
    this.pendingInstalls.clear();
    this.installErrors.clear();
    this.unsubscribeMcp();
    this.btn.removeEventListener('click', this.onTriggerClick);
    this.menu.removeEventListener('click', this.onMenuClick);
    document.removeEventListener('pointerdown', this.onDocPointerDown);
    document.removeEventListener('click', this.onDocClick);
    document.removeEventListener('keydown', this.onDocKeyDown);
    document.removeEventListener(POPOVER_OPEN_EVENT, this.onSiblingPopoverOpen);
    this.wrap.remove();
  }

  private clearResolvedErrors(): void {
    for (const item of store.mcp) {
      if (item.state === 'active') {
        this.installErrors.delete(item.id);
      }
    }
  }

  private updateItemState(
    id: McpId,
    state: McpStatus['state'],
    message?: string,
  ): void {
    const next = store.mcp.map((item) => {
      if (item.id !== id) return item;
      return message === undefined ? { ...item, state } : { ...item, state, message };
    });
    store.setMcp(next);
  }

  private installTool(id: McpId): void {
    if (this.destroyed || this.pendingInstalls.has(id)) return;

    const current = store.mcp.find((m) => m.id === id);
    if (!current || current.state === 'installing') return;

    const prevState: McpStatus['state'] = current.state === 'failed' ? 'failed' : 'missing';
    const meta = getMeta(id);
    const requestId = randomId('req');

    this.pendingInstalls.set(id, requestId);
    this.installErrors.delete(id);
    this.updateItemState(id, 'installing');

    const sent = this.send({ type: 'mcp.install', id, requestId });
    if (!sent) {
      this.pendingInstalls.delete(id);
      const offlineMsg = 'Нет соединения с демоном. Проверьте запуск офиса.';
      this.installErrors.set(id, offlineMsg);
      this.updateItemState(id, prevState, offlineMsg);
      showToast(`${meta.name}: ${offlineMsg}`, 'bad');
      return;
    }

    showToast(`Установка ${meta.name}`, 'info');

    void store.expectAck(requestId, INSTALL_TIMEOUT_MS).then((ack) => {
      if (this.destroyed || this.pendingInstalls.get(id) !== requestId) return;
      this.pendingInstalls.delete(id);

      if (!ack.ok) {
        const errMsg = ack.message?.trim() || 'Не удалось установить инструмент';
        this.installErrors.set(id, errMsg);
        const latest = store.mcp.find((m) => m.id === id);
        if (latest?.state === 'installing') {
          this.updateItemState(id, 'failed', errMsg);
        } else {
          this.render();
        }
        showToast(`${meta.name}: ${errMsg}`, 'bad');
        return;
      }

      const updated = store.mcp.find((m) => m.id === id);
      if (updated?.state === 'active') {
        this.installErrors.delete(id);
        this.render();
        showToast(`${meta.name} установлен`, 'ok');
        return;
      }

      if (updated?.state === 'failed') {
        const errMsg = updated.message?.trim() || 'Установка завершилась ошибкой';
        this.installErrors.set(id, errMsg);
        this.render();
        showToast(`${meta.name}: ${errMsg}`, 'bad');
        return;
      }

      const unconfirmedMsg = 'Демон не подтвердил установку инструмента';
      this.installErrors.set(id, unconfirmedMsg);
      if (updated?.state === 'installing') {
        this.updateItemState(id, prevState, unconfirmedMsg);
      } else {
        this.render();
      }
      showToast(`${meta.name}: ${unconfirmedMsg}`, 'warn');
    });
  }

  private captureFocusKey(): string | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.menu.contains(active)) return null;
    if (active.hasAttribute('data-mcp-close')) return 'close';
    const installId = active.dataset.install;
    return installId ? `install:${installId}` : null;
  }

  private restoreFocusKey(key: string | null): void {
    if (!key || !this.isOpen) return;
    if (key === 'close') {
      this.menu.querySelector<HTMLButtonElement>('[data-mcp-close]')?.focus();
      return;
    }
    if (key.startsWith('install:')) {
      const id = key.slice('install:'.length);
      const target = Array.from(this.menu.querySelectorAll<HTMLButtonElement>('[data-install]'))
        .find((el) => el.dataset.install === id);
      (target ?? this.menu.querySelector<HTMLButtonElement>('[data-mcp-close]'))?.focus();
    }
  }

  private render(): void {
    if (this.destroyed) return;

    const list: McpStatus[] = store.mcp;
    const activeCount = list.filter((m) => m.state === 'active').length;
    const topDotCls = resolveTopDotState(list);
    const labelText = list.length > 0 ? `Инструменты (${activeCount}/${list.length})` : 'Инструменты';

    this.btn.innerHTML = [
      icon('plug', 14),
      `<span class="mcp-dot ${topDotCls}" aria-hidden="true"></span>`,
      `<span>${esc(labelText)}</span>`,
      icon('chevronDown', 14),
    ].join('');

    const focusKey = this.captureFocusKey();

    let itemsHtml = '';
    if (list.length === 0) {
      itemsHtml = `<div class="note">Ожидаем ответ демона со списком инструментов.</div>`;
    } else {
      for (const item of list) {
        const meta = getMeta(item.id);
        const state = safeState(item.state);
        const versionBadge = item.version
          ? `<small class="badge default mcp-version-badge">v${esc(item.version)}</small>`
          : '';
        const errorNote = this.installErrors.get(item.id)
          ?? (state === 'failed' || state === 'missing' ? item.message : undefined);
        const noteHtml = errorNote
          ? `<div class="note">${icon('warn', 12)} <span>${esc(errorNote)}</span></div>`
          : '';

        itemsHtml += `
          <div class="mcp-item" data-id="${esc(item.id)}">
            <div class="mcp-item-info">
              <span class="mcp-dot ${state}" aria-hidden="true"></span>
              ${icon(meta.icon, 16)}
              <div>
                <strong>${esc(meta.name)}</strong>${versionBadge}
                <div class="note">${esc(meta.desc)}</div>
                ${noteHtml}
              </div>
            </div>
            <div>${renderStatusControl(item)}</div>
          </div>
        `;
      }
    }

    this.menu.innerHTML = `
      <div class="mcp-dropdown-title task-head">
        <span>${POPOVER_TITLE}</span>
        <button type="button" class="modal-close" data-mcp-close aria-label="Закрыть">${icon('close', 14)}</button>
      </div>
      ${itemsHtml}
      <div class="note">Объём контекста оценивается приблизительно по числу символов (около 4 символов на токен).</div>
    `;

    this.restoreFocusKey(focusKey);
  }
}

/** Formatter for character counts. */
export function formatChars(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(Math.round(n));
}

function formatApproxTokens(chars: number): string {
  const safeChars = Number.isFinite(chars) && chars > 0 ? chars : 0;
  const approxTokens = Math.round(safeChars / APPROX_CHARS_PER_TOKEN);

  if (approxTokens <= 0) {
    return '0 токенов (оценка по объёму текста)';
  }
  if (approxTokens >= 1_000_000) {
    const millions = (approxTokens / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `~${millions} млн токенов (оценка по объёму текста)`;
  }
  if (approxTokens >= 1_000) {
    const thousands = (approxTokens / 1_000).toFixed(1).replace(/\.0$/, '');
    return `~${thousands} тыс. токенов (оценка по объёму текста)`;
  }
  return `~${approxTokens} токенов (оценка по объёму текста)`;
}

/**
 * Renders an HTML string for the context budget gauge meter.
 */
export function renderContextBudgetGauge(usedChars: number, maxChars = DEFAULT_MAX_CHARS): string {
  const safeUsed = Number.isFinite(usedChars) && usedChars > 0 ? usedChars : 0;
  const safeMax = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
  const rawPct = Math.min(100, Math.round((safeUsed / safeMax) * 100));
  const roundedPct = Math.min(100, Math.max(0, Math.round(rawPct / 5) * 5));
  const isOverflow = safeUsed > safeMax;

  return `
    <div class="context-meter" role="progressbar" aria-label="Оценка объёма контекста" aria-valuenow="${rawPct}" aria-valuemin="0" aria-valuemax="100">
      <div class="context-meter-head">
        <span>Контекст</span>
        <strong>${esc(formatChars(safeUsed))} / ${esc(formatChars(safeMax))} симв. (${rawPct}%)</strong>
      </div>
      <div class="context-bar">
        <div class="context-bar-fill ${isOverflow ? 'overflow' : ''}" data-pct="${roundedPct}"></div>
      </div>
      <div class="note">${esc(formatApproxTokens(safeUsed))}</div>
    </div>
  `;
}
