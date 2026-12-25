import { icon, type IconName } from './icons';
import type { StoreEvent } from './store';
import { esc } from './utils';

export interface ConnectionBannerHandle {
  update(): void;
  destroy(): void;
}

export interface ConnectionSnapshot {
  state?: string;
  detail?: string;
  message?: string;
  attempt?: number;
  nextDelayMs?: number;
}

export interface ConnectionBannerStore {
  online: boolean;
  connectionState?: string;
  connectionDetail?: string;
  connection?: ConnectionSnapshot;
  on(event: StoreEvent, listener: () => void): () => void;
}

type BannerRole = 'status' | 'alert';

interface BannerDescriptor {
  icon: IconName;
  text: string;
  role: BannerRole;
  toneClass: '' | 'is-info' | 'is-reconnecting' | 'is-error';
  disabled: boolean;
}

const MODIFIER_CLASSES = ['is-bad', 'is-error', 'is-info', 'is-reconnecting', 'is-ok'] as const;
const MAX_DETAIL_LENGTH = 240;
const RECONNECT_ACTION = 'reconnect';
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;

function sanitizeDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_DETAIL_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_DETAIL_LENGTH - 3).trimEnd()}...`;
}

function withDetail(baseText: string, detail?: string): string {
  if (!detail) return baseText;
  if (detail.toLowerCase() === baseText.toLowerCase()) return baseText;
  return `${baseText}: ${detail}`;
}

function formatDelaySeconds(delayMs: number): string {
  return `${Math.max(1, Math.ceil(delayMs / 1000))} с`;
}

function formatReconnectingText(snapshot: ConnectionSnapshot, detail?: string): string {
  const parts: string[] = ['Потеряна связь с сервером. Переподключение'];

  if (typeof snapshot.attempt === 'number' && Number.isFinite(snapshot.attempt) && snapshot.attempt > 0) {
    parts.push(`(попытка ${Math.round(snapshot.attempt)})`);
  }

  if (
    typeof snapshot.nextDelayMs === 'number' &&
    Number.isFinite(snapshot.nextDelayMs) &&
    snapshot.nextDelayMs > 0
  ) {
    parts.push(`через ${formatDelaySeconds(snapshot.nextDelayMs)}`);
  }

  return withDetail(parts.join(' '), detail);
}

function readSnapshot(store: ConnectionBannerStore): ConnectionSnapshot {
  const conn = store.connection;
  if (conn && typeof conn === 'object') {
    return {
      state: conn.state ?? store.connectionState ?? (store.online ? 'connected' : 'closed'),
      detail: conn.detail ?? store.connectionDetail,
      message: conn.message,
      attempt: conn.attempt,
      nextDelayMs: conn.nextDelayMs,
    };
  }

  return {
    state: store.connectionState ?? (store.online ? 'connected' : 'closed'),
    detail: store.connectionDetail,
  };
}

function describeState(snapshot: ConnectionSnapshot): BannerDescriptor | null {
  const state = (snapshot.state ?? '').trim().toLowerCase();
  const detail = sanitizeDetail(snapshot.message) ?? sanitizeDetail(snapshot.detail);

  if (state === 'connected' || state === 'open') {
    return null;
  }

  switch (state) {
    case 'connecting':
      return {
        icon: 'refresh',
        text: 'Подключение к серверу',
        role: 'status',
        toneClass: 'is-info',
        disabled: true,
      };
    case 'reconnecting':
      return {
        icon: 'warn',
        text: formatReconnectingText(snapshot, detail),
        role: 'status',
        toneClass: 'is-reconnecting',
        disabled: false,
      };
    case 'offline':
      return {
        icon: 'wifi',
        text: 'Нет подключения к сети',
        role: 'status',
        toneClass: '',
        disabled: false,
      };
    case 'auth_error':
    case 'unauthorized':
    case 'auth_failed':
      return {
        icon: 'error',
        text: 'Сессия истекла или требуется обновление подключения',
        role: 'alert',
        toneClass: 'is-error',
        disabled: false,
      };
    case 'forbidden_origin':
      return {
        icon: 'error',
        text: withDetail('Доступ с этого адреса отклонён', detail),
        role: 'alert',
        toneClass: 'is-error',
        disabled: false,
      };
    case 'extension_blocked':
      return {
        icon: 'error',
        text: withDetail(
          'Подключение заблокировано расширением браузера или политикой безопасности',
          detail,
        ),
        role: 'alert',
        toneClass: 'is-error',
        disabled: false,
      };
    case 'daemon_unreachable':
      return {
        icon: 'error',
        text: withDetail('Не удалось связаться с сервером', detail),
        role: 'alert',
        toneClass: 'is-error',
        disabled: false,
      };
    case 'closed':
      return {
        icon: 'warn',
        text: withDetail('Соединение с сервером закрыто', detail),
        role: 'status',
        toneClass: '',
        disabled: false,
      };
    case 'error':
    default:
      return {
        icon: 'error',
        text: withDetail('Не удалось установить соединение с сервером', detail),
        role: 'alert',
        toneClass: 'is-error',
        disabled: false,
      };
  }
}

function renderBannerHtml(descriptor: BannerDescriptor): string {
  const disabledAttr = descriptor.disabled ? ' disabled' : '';
  return [
    `<span style="display:inline-flex;align-items:center;gap:0.5rem;min-width:0;overflow-wrap:anywhere;">`,
    icon(descriptor.icon, 14),
    `<span>${esc(descriptor.text)}</span>`,
    `</span>`,
    `<div class="connection-banner-actions">`,
    `<button type="button" class="btn btn-sm btn-ghost" data-action="${RECONNECT_ACTION}"${disabledAttr}>Переподключить</button>`,
    `</div>`,
  ].join('');
}

export function mountConnectionBanner(
  el: HTMLElement,
  store: ConnectionBannerStore,
  onReconnect: () => void,
): ConnectionBannerHandle {
  let destroyed = false;
  let lastRenderKey = '';

  const render = (): void => {
    if (destroyed) return;

    const snapshot = readSnapshot(store);
    const descriptor = describeState(snapshot);

    if (!descriptor) {
      if (lastRenderKey !== 'hidden') {
        el.hidden = true;
        el.classList.remove(...MODIFIER_CLASSES);
        el.removeAttribute('aria-busy');
        el.setAttribute('aria-live', 'polite');
        el.innerHTML = '';
        lastRenderKey = 'hidden';
      }
      return;
    }

    const renderKey = `${descriptor.role}|${descriptor.toneClass}|${descriptor.icon}|${descriptor.disabled ? '1' : '0'}|${descriptor.text}`;
    if (renderKey === lastRenderKey) return;

    el.hidden = false;
    el.classList.remove(...MODIFIER_CLASSES);
    if (descriptor.toneClass) {
      el.classList.add(descriptor.toneClass);
    }
    el.setAttribute('role', descriptor.role);
    el.setAttribute('aria-live', 'polite');
    if (descriptor.disabled) {
      el.setAttribute('aria-busy', 'true');
    } else {
      el.removeAttribute('aria-busy');
    }
    el.innerHTML = renderBannerHtml(descriptor);
    lastRenderKey = renderKey;
  };

  const handleClick = (event: MouseEvent): void => {
    if (destroyed) return;
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>(`button[data-action="${RECONNECT_ACTION}"]`);
    if (!button || button.disabled) return;
    onReconnect();
  };

  el.addEventListener('click', handleClick);
  const unsubscribe = store.on('connection', render);
  render();

  return {
    update: render,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      el.removeEventListener('click', handleClick);
    },
  };
}
