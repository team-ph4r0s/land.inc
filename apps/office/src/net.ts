import { DAEMON_PORT, type ClientMessage, type ServerMessage } from '@land/protocol';

const TOKEN_TIMEOUT_MS = 4_000;
const BASE_RETRY_MS = 500;
const MAX_RETRY_VISIBLE_MS = 5_000;
const MAX_RETRY_HIDDEN_MS = 15_000;
const TOKEN_ROTATED_RETRY_MS = 100;
const MIN_BACKOFF_MS = 50;
const PING_INTERVAL_MS = 20_000;
const WATCHDOG_TIMEOUT_MS = 15_000;
const MAX_TOKEN_LENGTH = 2_048;

const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_HEARTBEAT_TIMEOUT = 4000;
const WS_CLOSE_TOKEN_ROTATED = 4001;
const WS_CLOSE_UNAUTHORIZED = 4401;

const WS_SUBPROTOCOL_APP = 'land.v1';
const WS_SUBPROTOCOL_TOKEN_PREFIX = 'land-token.';
const CLIENT_HEADER_NAME = 'X-Land-Client';
const CLIENT_HEADER_VALUE = '1';

const LEGACY_HTTP_BASE = `http://127.0.0.1:${DAEMON_PORT}`;
const LEGACY_WS_URL = `ws://127.0.0.1:${DAEMON_PORT}`;
const WS_PROTOCOL_TOKEN_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
const INVALID_TOKEN_CHAR_PATTERN = /[\s\x00-\x1f\x7f]/;
const BLOCKED_ERROR_PATTERN = /blocked|blocker|extension/i;
const EXTENSION_URL_PATTERN = /^(?:chrome|moz|safari|safari-web|ms-browser)-extension:/i;
const WS_CLOSE_ABNORMAL = 1006;
const WS_HANDSHAKE_BLOCKED_THRESHOLD = 2;

const EXTENSION_BLOCKED_DETAIL =
  'Отключите блокировщик рекламы или щиты браузера (uBlock, AdGuard, Privacy Badger, Brave Shields) для 127.0.0.1 и обновите страницу';
const WS_HANDSHAKE_BLOCKED_DETAIL =
  'Токен получен, но постоянное соединение отклонено. Отключите блокировщик рекламы или щиты браузера для 127.0.0.1 и обновите страницу';
const FORBIDDEN_ORIGIN_DETAIL =
  'Откройте интерфейс по адресу 127.0.0.1 или проверьте, не блокирует ли расширение заголовки запроса';

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_failed'
  | 'forbidden_origin'
  | 'extension_blocked'
  | 'daemon_unreachable';

export interface ConnectionInfo {
  state: ConnectionState;
  attempt: number;
  endpoint: string;
  detail?: string;
  lastErrorAt?: number;
}

export interface ConnectionHandle {
  send(m: ClientMessage): boolean;
  reconnect(): void;
  close(): void;
}

export type SendFn = ((m: ClientMessage) => boolean) & {
  reconnect?: () => void;
  close?: () => void;
};

interface ResolvedTarget {
  wsUrl: string;
  displayEndpoint: string;
  sameOrigin: boolean;
  protocols?: string[];
}

type TokenResult =
  | { ok: true; target: ResolvedTarget }
  | { ok: false; state: ConnectionState; detail: string };

interface FetchAttemptResult {
  ok: true;
  token: string;
}

interface FetchAttemptFailure {
  ok: false;
  status?: number;
  state: ConnectionState;
  detail: string;
  aborted?: boolean;
}

function getCustomWsUrl(): string | undefined {
  const raw = import.meta.env.VITE_DAEMON_URL;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

function makeInfo(
  state: ConnectionState,
  attempt: number,
  endpoint: string,
  detail?: string,
  lastErrorAt?: number,
): ConnectionInfo {
  return {
    state,
    attempt,
    endpoint,
    ...(detail !== undefined ? { detail } : {}),
    ...(lastErrorAt !== undefined ? { lastErrorAt } : {}),
  };
}

function computeBackoffMs(attemptNumber: number, hidden: boolean): number {
  const cap = hidden ? MAX_RETRY_HIDDEN_MS : MAX_RETRY_VISIBLE_MS;
  const exponent = Math.max(0, attemptNumber - 1);
  const ceiling = Math.min(BASE_RETRY_MS * Math.pow(2, exponent), cap);
  return Math.max(MIN_BACKOFF_MS, Math.floor(Math.random() * ceiling));
}

function parseCustomEndpoint(wsUrl: string): { httpBase: string; displayEndpoint: string } | null {
  try {
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    const httpProtocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const httpPath = cleanPath === '/ws' ? '' : cleanPath;
    return {
      httpBase: `${httpProtocol}//${parsed.host}${httpPath}`,
      displayEndpoint: `${parsed.protocol}//${parsed.host}${cleanPath}`,
    };
  } catch {
    return null;
  }
}

function getSameOriginEndpoint(): { wsUrl: string; displayEndpoint: string } {
  if (typeof window === 'undefined') {
    return { wsUrl: LEGACY_WS_URL, displayEndpoint: LEGACY_WS_URL };
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;
  return { wsUrl, displayEndpoint: wsUrl };
}

function getCurrentDisplayEndpoint(): string {
  const custom = getCustomWsUrl();
  if (custom) {
    return parseCustomEndpoint(custom)?.displayEndpoint ?? LEGACY_WS_URL;
  }
  return getSameOriginEndpoint().displayEndpoint;
}

function normalizeToken(value: string): string | null {
  const token = value.trim();
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  if (INVALID_TOKEN_CHAR_PATTERN.test(token)) return null;
  return token;
}

function extractToken(rawText: string): string | null {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (typeof parsed === 'string') return normalizeToken(parsed);
    if (parsed !== null && typeof parsed === 'object') {
      const value = (parsed as { token?: unknown }).token;
      return typeof value === 'string' ? normalizeToken(value) : null;
    }
  } catch {
    // plain-text token fallback
  }
  return normalizeToken(rawText);
}

function appendTokenQuery(baseUrl: string, token: string): string {
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}token=${encodeURIComponent(token)}`;
}

function isHostLoaded(): boolean {
  return typeof window !== 'undefined' && window.location.host.length > 0;
}

function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function isExtensionBlockedError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  return name === 'SecurityError' || BLOCKED_ERROR_PATTERN.test(message);
}

function classifyHttpStatus(status: number): { state: ConnectionState; detail: string } {
  if (status === 403) {
    return { state: 'forbidden_origin', detail: FORBIDDEN_ORIGIN_DETAIL };
  }
  if (status === 401) {
    return { state: 'auth_failed', detail: 'Не удалось подтвердить сессию' };
  }
  return { state: 'daemon_unreachable', detail: `Служба вернула ошибку (${status})` };
}

function classifyFetchError(
  error: unknown,
  sameOrigin: boolean,
  timedOut: boolean,
): { state: ConnectionState; detail: string } {
  if (timedOut) {
    return { state: 'daemon_unreachable', detail: 'Превышено время ожидания ответа службы' };
  }
  if (sameOrigin && isHostLoaded() && isExtensionBlockedError(error)) {
    return {
      state: 'extension_blocked',
      detail: EXTENSION_BLOCKED_DETAIL,
    };
  }
  return { state: 'daemon_unreachable', detail: 'Не удалось связаться со службой' };
}

function isExtensionBlockedResponse(res: Response): boolean {
  return (
    res.type === 'opaque'
    || res.type === 'opaqueredirect'
    || res.type === 'error'
    || res.status === 0
    || (typeof res.url === 'string' && EXTENSION_URL_PATTERN.test(res.url))
  );
}

async function fetchTokenFromUrl(
  url: string,
  init: RequestInit,
  sameOrigin: boolean,
  parentController: AbortController,
): Promise<FetchAttemptResult | FetchAttemptFailure> {
  let timedOut = false;
  const timeoutId = globalThis.setTimeout(() => {
    timedOut = true;
    parentController.abort();
  }, TOKEN_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: parentController.signal,
    });
    if (sameOrigin && isHostLoaded() && isExtensionBlockedResponse(res)) {
      return {
        ok: false,
        state: 'extension_blocked',
        detail: EXTENSION_BLOCKED_DETAIL,
      };
    }
    if (!res.ok) {
      const classified = classifyHttpStatus(res.status);
      return { ok: false, status: res.status, state: classified.state, detail: classified.detail };
    }
    const token = extractToken(await res.text());
    if (!token) {
      return { ok: false, state: 'auth_failed', detail: 'Получен пустой или некорректный токен' };
    }
    return { ok: true, token };
  } catch (error) {
    if (parentController.signal.aborted && !timedOut) {
      return { ok: false, state: 'reconnecting', detail: 'Запрос отменён', aborted: true };
    }
    const classified = classifyFetchError(error, sameOrigin, timedOut);
    return { ok: false, state: classified.state, detail: classified.detail };
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

async function resolveConnectionTarget(controller: AbortController): Promise<TokenResult> {
  const customWsUrl = getCustomWsUrl();
  if (customWsUrl) {
    const custom = parseCustomEndpoint(customWsUrl);
    if (!custom) {
      return { ok: false, state: 'daemon_unreachable', detail: 'Указан некорректный адрес службы' };
    }
    const res = await fetchTokenFromUrl(
      `${custom.httpBase}/token`,
      { method: 'GET', headers: { [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE } },
      false,
      controller,
    );
    if (!res.ok) return res;
    return {
      ok: true,
      target: {
        wsUrl: appendTokenQuery(customWsUrl, res.token),
        displayEndpoint: custom.displayEndpoint,
        sameOrigin: false,
      },
    };
  }

  const sameOrigin = getSameOriginEndpoint();
  const primary = await fetchTokenFromUrl(
    '/api/token',
    { method: 'POST', headers: { [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE } },
    true,
    controller,
  );
  if (primary.ok) {
    if (!WS_PROTOCOL_TOKEN_PATTERN.test(primary.token)) {
      return { ok: false, state: 'auth_failed', detail: 'Недопустимый формат токена сессии' };
    }
    return {
      ok: true,
      target: {
        wsUrl: sameOrigin.wsUrl,
        displayEndpoint: sameOrigin.displayEndpoint,
        sameOrigin: true,
        protocols: [WS_SUBPROTOCOL_APP, `${WS_SUBPROTOCOL_TOKEN_PREFIX}${primary.token}`],
      },
    };
  }

  if (primary.aborted || primary.status !== 404) {
    return primary;
  }

  const legacy = await fetchTokenFromUrl(
    `${LEGACY_HTTP_BASE}/token`,
    { method: 'GET', headers: { [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE } },
    false,
    controller,
  );
  if (!legacy.ok) return legacy;
  return {
    ok: true,
    target: {
      wsUrl: appendTokenQuery(LEGACY_WS_URL, legacy.token),
      displayEndpoint: LEGACY_WS_URL,
      sameOrigin: false,
    },
  };
}

function safeSendJson(socket: WebSocket | null, message: ClientMessage): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function isPongMessage(value: unknown): boolean {
  return (
    value !== null
    && typeof value === 'object'
    && 'type' in value
    && (value as { type?: unknown }).type === 'pong'
  );
}

/** Managed WebSocket connection to land-daemon with same-origin auth, heartbeat, and reconnect. */
export function createConnection(
  onMessage: (m: ServerMessage) => void,
  onStatus: (online: boolean, info: ConnectionInfo) => void,
): ConnectionHandle {
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let pingTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let tokenController: AbortController | null = null;
  let isConnecting = false;
  let closed = false;
  let attempt = 0;
  let consecutiveWsHandshakeFailures = 0;
  let activeGeneration = 0;
  let lastReceivedAt = 0;
  let currentEndpoint = getCurrentDisplayEndpoint();

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const clearWatchdog = (): void => {
    if (watchdogTimer !== undefined) {
      globalThis.clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };

  const stopHeartbeat = (): void => {
    clearWatchdog();
    if (pingTimer !== undefined) {
      globalThis.clearInterval(pingTimer);
      pingTimer = undefined;
    }
  };

  const abortPendingToken = (): void => {
    if (tokenController) {
      tokenController.abort();
      tokenController = null;
    }
  };

  const detachAndClose = (socket: WebSocket | null, code = WS_CLOSE_NORMAL, reason = 'Client reset'): void => {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      try {
        socket.close(code, reason);
      } catch {
        // ignore close race
      }
    }
  };

  const emitStatus = (
    online: boolean,
    state: ConnectionState,
    detail?: string,
    lastErrorAt?: number,
  ): void => {
    if (closed) return;
    onStatus(online, makeInfo(state, attempt, currentEndpoint, detail, lastErrorAt));
  };

  const scheduleReconnect = (delayMs: number): void => {
    if (closed) return;
    clearRetryTimer();
    retryTimer = globalThis.setTimeout(() => {
      retryTimer = undefined;
      void open();
    }, delayMs);
  };

  const handleHalfOpenSocket = (socket: WebSocket): void => {
    if (closed || socket !== ws) return;
    stopHeartbeat();
    ws = null;
    detachAndClose(socket, WS_CLOSE_HEARTBEAT_TIMEOUT, 'Heartbeat timeout');
    attempt += 1;
    emitStatus(false, 'reconnecting', 'Нет ответа от службы, выполняется переподключение', Date.now());
    scheduleReconnect(computeBackoffMs(attempt, isDocumentHidden()));
  };

  const sendHeartbeatPing = (socket: WebSocket): void => {
    if (closed || socket !== ws || socket.readyState !== WebSocket.OPEN) return;
    if (!safeSendJson(socket, { type: 'ping', ts: Date.now() })) {
      handleHalfOpenSocket(socket);
      return;
    }
    clearWatchdog();
    watchdogTimer = globalThis.setTimeout(() => {
      watchdogTimer = undefined;
      if (Date.now() - lastReceivedAt >= WATCHDOG_TIMEOUT_MS) {
        handleHalfOpenSocket(socket);
      }
    }, WATCHDOG_TIMEOUT_MS);
  };

  const startHeartbeat = (socket: WebSocket): void => {
    stopHeartbeat();
    lastReceivedAt = Date.now();
    pingTimer = globalThis.setInterval(() => {
      sendHeartbeatPing(socket);
    }, PING_INTERVAL_MS);
  };

  const open = async (): Promise<void> => {
    if (closed || isConnecting) return;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;

    clearRetryTimer();
    isConnecting = true;
    const gen = ++activeGeneration;
    const controller = new AbortController();
    tokenController = controller;
    currentEndpoint = getCurrentDisplayEndpoint();
    emitStatus(false, attempt > 0 ? 'reconnecting' : 'connecting');

    try {
      const tokenResult = await resolveConnectionTarget(controller);
      if (closed || gen !== activeGeneration) return;

      if (!tokenResult.ok) {
        consecutiveWsHandshakeFailures = 0;
        attempt += 1;
        emitStatus(false, tokenResult.state, tokenResult.detail, Date.now());
        scheduleReconnect(computeBackoffMs(attempt, isDocumentHidden()));
        return;
      }

      const { target } = tokenResult;
      currentEndpoint = target.displayEndpoint;
      const socket = target.protocols
        ? new WebSocket(target.wsUrl, target.protocols)
        : new WebSocket(target.wsUrl);
      let opened = false;
      ws = socket;

      socket.onopen = () => {
        if (closed || socket !== ws) return;
        opened = true;
        attempt = 0;
        consecutiveWsHandshakeFailures = 0;
        startHeartbeat(socket);
        emitStatus(true, 'connected');
      };

      socket.onmessage = (event) => {
        if (closed || socket !== ws) return;
        lastReceivedAt = Date.now();
        clearWatchdog();
        if (typeof event.data !== 'string') return;
        try {
          const data = JSON.parse(event.data) as unknown;
          if (isPongMessage(data)) return;
          if (data && typeof data === 'object' && 'type' in data && typeof (data as { type?: unknown }).type === 'string') {
            onMessage(data as ServerMessage);
          }
        } catch {
          // invalid JSON payload ignored
        }
      };

      socket.onclose = (event) => {
        if (closed || socket !== ws) return;
        stopHeartbeat();
        ws = null;
        if (event.code === WS_CLOSE_TOKEN_ROTATED || event.code === WS_CLOSE_UNAUTHORIZED) {
          consecutiveWsHandshakeFailures = 0;
          emitStatus(false, 'auth_failed', 'Сессия обновлена, выполняется переподключение', Date.now());
          scheduleReconnect(TOKEN_ROTATED_RETRY_MS);
          return;
        }
        attempt += 1;
        if (!opened && event.code === WS_CLOSE_ABNORMAL) {
          consecutiveWsHandshakeFailures += 1;
          if (
            target.sameOrigin
            && isHostLoaded()
            && isBrowserOnline()
            && consecutiveWsHandshakeFailures >= WS_HANDSHAKE_BLOCKED_THRESHOLD
          ) {
            emitStatus(false, 'extension_blocked', WS_HANDSHAKE_BLOCKED_DETAIL, Date.now());
            scheduleReconnect(computeBackoffMs(attempt, isDocumentHidden()));
            return;
          }
        } else {
          consecutiveWsHandshakeFailures = 0;
        }
        emitStatus(false, 'reconnecting', 'Соединение прервано, выполняется переподключение', Date.now());
        scheduleReconnect(computeBackoffMs(attempt, isDocumentHidden()));
      };

      socket.onerror = () => {
        // close event drives recovery
      };
    } catch (error) {
      if (closed || gen !== activeGeneration) return;
      consecutiveWsHandshakeFailures = 0;
      const blocked = isExtensionBlockedError(error);
      const state: ConnectionState = blocked ? 'extension_blocked' : 'daemon_unreachable';
      const detail = blocked
        ? EXTENSION_BLOCKED_DETAIL
        : 'Не удалось открыть соединение со службой';
      attempt += 1;
      emitStatus(false, state, detail, Date.now());
      scheduleReconnect(computeBackoffMs(attempt, isDocumentHidden()));
    } finally {
      if (gen === activeGeneration) {
        if (tokenController === controller) tokenController = null;
        isConnecting = false;
      }
    }
  };

  const reconnect = (): void => {
    if (closed) return;
    attempt = 0;
    consecutiveWsHandshakeFailures = 0;
    activeGeneration += 1;
    clearRetryTimer();
    stopHeartbeat();
    abortPendingToken();
    isConnecting = false;
    const oldSocket = ws;
    ws = null;
    detachAndClose(oldSocket, WS_CLOSE_NORMAL, 'Manual reconnect');
    void open();
  };

  const onOnline = (): void => {
    if (closed) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reconnect();
    }
  };

  const onOffline = (): void => {
    if (closed) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      emitStatus(false, 'daemon_unreachable', 'Отсутствует подключение к сети', Date.now());
    }
  };

  const onVisibilityChange = (): void => {
    if (closed || isDocumentHidden()) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (Date.now() - lastReceivedAt >= WATCHDOG_TIMEOUT_MS) {
        sendHeartbeatPing(ws);
      }
      return;
    }
    if (!isConnecting) {
      reconnect();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const close = (): void => {
    if (closed) return;
    closed = true;
    consecutiveWsHandshakeFailures = 0;
    activeGeneration += 1;
    clearRetryTimer();
    stopHeartbeat();
    abortPendingToken();
    isConnecting = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    const oldSocket = ws;
    ws = null;
    detachAndClose(oldSocket, WS_CLOSE_NORMAL, 'Client closed');
  };

  const send = (m: ClientMessage): boolean => safeSendJson(ws, m);

  void open();

  return { send, reconnect, close };
}

/** WebSocket to land-daemon returning a callable send function with reconnect/close helpers. */
export function connect(
  onMessage: (m: ServerMessage) => void,
  onStatus: (online: boolean, info: ConnectionInfo) => void,
): SendFn {
  const handle = createConnection(onMessage, onStatus);
  const sendFn: SendFn = (m: ClientMessage) => handle.send(m);
  sendFn.reconnect = handle.reconnect;
  sendFn.close = handle.close;
  return sendFn;
}
