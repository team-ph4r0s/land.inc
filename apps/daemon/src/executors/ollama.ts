import type { ModelOption, Task, TaskUsage } from '@land/protocol';
import { record } from '../json-store.ts';
import { findOllama } from './files.ts';
import type {
  AuthCheckResult,
  Command,
  Executor,
  ExecutorStatus,
  HttpRunHandle,
  OutputParser,
  PreparedRun,
  RunResult,
} from './types.ts';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

const PROBE_TIMEOUT_MS = 1_500;
const PROBE_CACHE_TTL_MS = 15_000;
const MAX_TAGS_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const DEFAULT_CAPTURE_LIMIT = 200_000;
const PORT_PATTERN = /^\d+$/;

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.azure.internal',
  'fd00:ec2::254',
]);

export interface OllamaOptions {
  baseUrl?: () => string | undefined;
  fetchImpl?: typeof fetch;
  models?: ModelOption[];
}

interface ProbeSnapshot {
  baseUrl: string;
  reachable: boolean;
  models: ModelOption[];
  error?: string;
  checkedAt: number;
}

function normalizeHost(rawHostname: string): string {
  return rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function decodeMappedIpv4(host: string): string | undefined {
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isBlockedMetadataHost(host: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  const candidate = decodeMappedIpv4(host) ?? host;
  if (BLOCKED_METADATA_HOSTS.has(candidate)) return true;
  return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(candidate);
}

/** Validates and normalizes an Ollama HTTP base URL, blocking unsafe schemes, credentials, and metadata endpoints. */
export function validateOllamaUrl(raw?: string): string {
  const trimmed = raw?.trim();
  const candidate = trimmed || DEFAULT_OLLAMA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Некорректный адрес сервера Ollama');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Адрес сервера Ollama должен использовать http или https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Адрес сервера Ollama не должен содержать логин или пароль');
  }
  if (parsed.port) {
    if (!PORT_PATTERN.test(parsed.port)) {
      throw new Error('Некорректный порт сервера Ollama');
    }
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error('Порт сервера Ollama должен быть в диапазоне от 1 до 65535');
    }
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Адрес сервера Ollama не должен содержать параметры запроса или фрагмент');
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new Error('Не указан хост сервера Ollama');
  }
  if (isBlockedMetadataHost(host)) {
    throw new Error('Адрес указывает на служебную точку метаданных и заблокирован');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

function cloneModels(models: readonly ModelOption[]): ModelOption[] {
  return models.map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {}),
  }));
}

function parseTagsPayload(raw: string): ModelOption[] {
  let root: Record<string, unknown> | undefined;
  try {
    root = record(JSON.parse(raw));
  } catch {
    return [];
  }
  const rows = Array.isArray(root?.models) ? root.models : [];
  const models: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    const obj = record(item);
    const id = typeof obj?.name === 'string' ? obj.name.trim() : typeof obj?.model === 'string' ? obj.model.trim() : '';
    if (!id || id.includes('\0') || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id });
  }
  return models;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let total = 0;
  let text = '';
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const slice = value.byteLength > maxBytes - total ? value.subarray(0, maxBytes - total) : value;
      total += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

function formatConnectionError(baseUrl: string, error: unknown): string {
  const err = error as { name?: string; cause?: { code?: string }; code?: string } | null;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return `Сервер Ollama (${baseUrl}) не ответил вовремя. Проверьте, что служба запущена (ollama serve).`;
  }
  const code = err?.code ?? err?.cause?.code;
  if (code === 'ECONNREFUSED') {
    return `Не удалось подключиться к Ollama (${baseUrl}). Запустите службу: ollama serve`;
  }
  return `Сервер Ollama недоступен (${baseUrl}). Проверьте, что служба запущена (ollama serve).`;
}

function extractOllamaError(raw: string): string | undefined {
  try {
    const obj = record(JSON.parse(raw));
    if (typeof obj?.error === 'string' && obj.error.trim()) return obj.error.trim().slice(0, 400);
  } catch {
    /* Fall back to raw text snippet. */
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 400) : undefined;
}

function formatOllamaApiError(status: number, rawBody: string, model: string): string {
  if (status === 404) {
    return `Модель не загружена в Ollama. Выполните: ollama pull ${model}`;
  }
  const detail = extractOllamaError(rawBody);
  if (detail && /model\s+.*\s+not found/i.test(detail)) {
    return `Модель не загружена в Ollama. Выполните: ollama pull ${model}`;
  }
  return detail ? `Ошибка Ollama (HTTP ${status}): ${detail}` : `Ошибка сервера Ollama (HTTP ${status})`;
}

/** Local HTTP streaming executor for Ollama (`POST /api/chat` NDJSON). */
export class OllamaExecutor implements Executor {
  readonly id = 'ollama' as const;
  readonly streamMode = 'parsed' as const;

  private readonly options: OllamaOptions;
  private found?: Command | null;
  private snapshot?: ProbeSnapshot;
  private probing?: { baseUrl: string; promise: Promise<ProbeSnapshot> };

  constructor(options: OllamaOptions = {}) {
    this.options = options;
  }

  refresh(): void {
    this.found = undefined;
    this.snapshot = undefined;
    this.probing = undefined;
  }

  capabilities(): string[] {
    return ['http', 'stream', 'local', 'free'];
  }

  command(): Command | undefined {
    if (this.found !== undefined) return this.found ?? undefined;
    this.found = findOllama() ?? null;
    return this.found ?? undefined;
  }

  private getFetch(): typeof fetch {
    return this.options.fetchImpl ?? globalThis.fetch;
  }

  private resolveBaseUrl(): string {
    return validateOllamaUrl(this.options.baseUrl?.());
  }

  private probe(baseUrl: string): Promise<ProbeSnapshot> {
    if (this.probing?.baseUrl === baseUrl) return this.probing.promise;
    const fetchFn = this.getFetch();
    const promise = (async (): Promise<ProbeSnapshot> => {
      try {
        const response = await fetchFn(`${baseUrl}/api/tags`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return {
            baseUrl,
            reachable: false,
            models: [],
            error: `Сервер Ollama (${baseUrl}) вернул HTTP ${response.status}`,
            checkedAt: Date.now(),
          };
        }
        const raw = await readBoundedText(response, MAX_TAGS_BYTES);
        return {
          baseUrl,
          reachable: true,
          models: parseTagsPayload(raw),
          checkedAt: Date.now(),
        };
      } catch (error) {
        return {
          baseUrl,
          reachable: false,
          models: [],
          error: formatConnectionError(baseUrl, error),
          checkedAt: Date.now(),
        };
      }
    })();
    const entry = { baseUrl, promise };
    this.probing = entry;
    void promise.then((result) => {
      if (this.probing === entry) this.probing = undefined;
      try {
        if (this.resolveBaseUrl() === baseUrl) this.snapshot = result;
      } catch {
        /* Ignore stale probe after URL configuration changed to invalid value. */
      }
    });
    return promise;
  }

  private statusFromSnapshot(snapshot: ProbeSnapshot, catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels?.length
      ? cloneModels(catalogModels)
      : this.options.models
        ? cloneModels(this.options.models)
        : cloneModels(snapshot.models);

    if (!snapshot.reachable) {
      return {
        available: false,
        models,
        note: snapshot.error ?? `Сервер Ollama недоступен (${snapshot.baseUrl})`,
      };
    }
    if (models.length === 0) {
      return {
        available: true,
        models,
        note: 'Сервер Ollama запущен, но модели не загружены. Выполните: ollama pull <model>',
      };
    }
    return { available: true, models };
  }

  status(catalogModels?: ModelOption[]): ExecutorStatus {
    let baseUrl: string;
    try {
      baseUrl = this.resolveBaseUrl();
    } catch (error) {
      return {
        available: false,
        models: [],
        note: error instanceof Error ? error.message : 'Некорректный адрес сервера Ollama',
      };
    }

    const snap = this.snapshot?.baseUrl === baseUrl ? this.snapshot : undefined;
    const stale = !snap || Date.now() - snap.checkedAt > PROBE_CACHE_TTL_MS;
    if (stale) void this.probe(baseUrl);

    if (snap) {
      return this.statusFromSnapshot(snap, catalogModels);
    }
    if (catalogModels?.length) {
      return { available: true, models: cloneModels(catalogModels) };
    }
    if (this.options.models?.length) {
      return { available: true, models: cloneModels(this.options.models) };
    }
    return {
      available: false,
      models: [],
      note: `Проверка доступности сервера Ollama (${baseUrl})`,
    };
  }

  async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    let baseUrl: string;
    try {
      baseUrl = this.resolveBaseUrl();
    } catch (error) {
      return {
        available: false,
        models: [],
        note: error instanceof Error ? error.message : 'Некорректный адрес сервера Ollama',
      };
    }
    const snap = await this.probe(baseUrl);
    return this.statusFromSnapshot(snap, catalogModels);
  }

  async checkAuthAsync(): Promise<AuthCheckResult> {
    let baseUrl: string;
    try {
      baseUrl = this.resolveBaseUrl();
    } catch (error) {
      return {
        state: 'unknown',
        detail: error instanceof Error ? error.message : 'Некорректный адрес сервера Ollama',
      };
    }
    const snap = await this.probe(baseUrl);
    if (snap.reachable) {
      return { state: 'authenticated', authMode: 'local', detail: 'Локальный сервер Ollama без ключа' };
    }
    return {
      state: 'unknown',
      authMode: 'local',
      detail: snap.error ?? `Сервер Ollama недоступен (${baseUrl})`,
    };
  }

  prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    _resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
  ): PreparedRun {
    const baseUrl = this.resolveBaseUrl();
    if (!task.model || task.model.length > 200 || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Ollama');
    }

    const fetchFn = this.getFetch();
    const agentId = `ollama:${task.model}`;
    let accumulated = '';
    const parser: OutputParser = {
      onStdout() {
        /* HTTP provider streams directly through httpRun. */
      },
      bindStreamDelta(emit) {
        parser.onStreamDelta = emit;
      },
      last() {
        return accumulated.trim() || undefined;
      },
      finish(code, _stdout, stderr) {
        if (code === 0) return { ok: true, text: accumulated };
        return { ok: false, text: stderr.trim() || 'Запрос к Ollama завершился с ошибкой' };
      },
    };

    const httpRun: HttpRunHandle = {
      start(onDelta, onDone, signal) {
        let doneCalled = false;
        const finishOnce = (result: RunResult) => {
          if (doneCalled) return;
          doneCalled = true;
          onDone(result);
        };
        void runOllamaChat({
          baseUrl,
          fetchFn,
          model: task.model,
          prompt: task.prompt,
          captureLimit,
          signal,
          onStart: () => onAgent(agentId),
          onChunk: (chunk) => {
            const remaining = captureLimit - accumulated.length;
            if (remaining <= 0) return;
            const clipped = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
            accumulated += clipped;
            onDelta(clipped);
          },
          getText: () => accumulated,
          onDone: finishOnce,
        }).catch(() => {
          if (!doneCalled) {
            try {
              finishOnce({ ok: false, text: 'Внутренняя ошибка выполнения запроса к Ollama' });
            } catch {
              /* Ignore throwing listener so the background promise never rejects unhandled. */
            }
          }
        });
      },
    };

    return {
      args: [],
      agentId,
      output: parser,
      httpRun,
    };
  }
}

interface ChatRunParams {
  baseUrl: string;
  fetchFn: typeof fetch;
  model: string;
  prompt: string;
  captureLimit: number;
  signal: AbortSignal;
  onStart: () => void;
  onChunk: (chunk: string) => void;
  getText: () => string;
  onDone: (result: RunResult) => void;
}

async function runOllamaChat(params: ChatRunParams): Promise<void> {
  let settled = false;
  const finish = (result: RunResult) => {
    if (settled) return;
    settled = true;
    params.onDone(result);
  };

  if (params.signal.aborted) {
    finish({ ok: false, text: 'Запрос к Ollama отменён' });
    return;
  }

  const pendingLimit = Math.max(1_000_000, params.captureLimit * 4);
  let pending = '';
  let usage: TaskUsage | undefined;

  const handleLine = (line: string): RunResult | undefined => {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    let obj: Record<string, unknown> | undefined;
    try {
      obj = record(JSON.parse(trimmed));
    } catch {
      return undefined;
    }
    if (!obj) return undefined;
    if (typeof obj.error === 'string' && obj.error.trim()) {
      const msg = obj.error.trim();
      const text = /model\s+.*\s+not found/i.test(msg)
        ? `Модель не загружена в Ollama. Выполните: ollama pull ${params.model}`
        : `Ошибка Ollama: ${msg.slice(0, 400)}`;
      return { ok: false, text };
    }
    const message = record(obj.message);
    if (typeof message?.content === 'string' && message.content.length > 0) {
      params.onChunk(message.content);
    }
    if (obj.done === true) {
      const inputTokens = typeof obj.prompt_eval_count === 'number' && Number.isFinite(obj.prompt_eval_count) && obj.prompt_eval_count >= 0
        ? obj.prompt_eval_count
        : undefined;
      const outputTokens = typeof obj.eval_count === 'number' && Number.isFinite(obj.eval_count) && obj.eval_count >= 0
        ? obj.eval_count
        : undefined;
      if (inputTokens !== undefined || outputTokens !== undefined) {
        usage = {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
        };
      }
    }
    return undefined;
  };

  let started = false;
  try {
    params.onStart();
    started = true;
    const response = await params.fetchFn(`${params.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: params.model,
        messages: [{ role: 'user', content: params.prompt }],
        stream: true,
      }),
      redirect: 'error',
      signal: params.signal,
    });

    if (!response.ok) {
      const body = await readBoundedText(response, MAX_ERROR_BYTES).catch(() => '');
      finish({ ok: false, text: formatOllamaApiError(response.status, body, params.model) });
      return;
    }

    if (!response.body) {
      finish({ ok: false, text: 'Сервер Ollama вернул пустой ответ' });
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        pending += decoder.decode(value, { stream: true });
        if (pending.length > pendingLimit) pending = pending.slice(-pendingLimit);
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const failure = handleLine(line);
          if (failure) {
            await reader.cancel().catch(() => undefined);
            finish(failure);
            return;
          }
        }
      }
      pending += decoder.decode();
      if (pending.trim()) {
        const failure = handleLine(pending);
        if (failure) {
          finish(failure);
          return;
        }
      }
      if (params.signal.aborted) {
        finish({ ok: false, text: 'Запрос к Ollama отменён' });
        return;
      }
      finish({ ok: true, text: params.getText(), ...(usage ? { usage } : {}) });
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    if (params.signal.aborted || (error as { name?: string } | null)?.name === 'AbortError') {
      finish({ ok: false, text: 'Запрос к Ollama отменён' });
      return;
    }
    if (!started) {
      finish({ ok: false, text: 'Не удалось запустить обработчик ответа Ollama' });
      return;
    }
    finish({ ok: false, text: formatConnectionError(params.baseUrl, error) });
  }
}
