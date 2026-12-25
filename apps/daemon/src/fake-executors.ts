import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { CatalogModel, ModelOption, Task } from '@land/protocol';
import { AntigravityExecutor } from './executors/antigravity.ts';
import { ClaudeExecutor } from './executors/claude.ts';
import { CodexExecutor } from './executors/codex.ts';
import { GeminiExecutor } from './executors/gemini.ts';
import { OllamaExecutor } from './executors/ollama.ts';
import { DevinExecutor } from './executors/devin.ts';
import type {
  AuthCheckResult,
  Command,
  Executor,
  ExecutorStatus,
  HttpRunHandle,
  OutputParser,
  PreparedRun,
  RunResult,
} from './executors/types.ts';
import type { TaskUsage } from '@land/protocol';

const fake = (name: string) => fileURLToPath(new URL(`../test/fakes/${name}`, import.meta.url));

const DEFAULT_CAPTURE_LIMIT = 200_000;
const SESSION_ID_PATTERN = /^[0-9a-z][0-9a-z-]{7,63}$/i;
const MAX_MODEL_ID_LENGTH = 200;
const SLEEP_SENTINEL_MS = 60_000;
const STREAM_CHUNK_CHARS = 32;

const FAKE_CLAUDE_MODELS: readonly CatalogModel[] = [
  { executor: 'claude', origin: 'builtin', id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', efforts: ['low', 'medium', 'high'], badges: ['reasoning'] },
  { executor: 'claude', origin: 'builtin', id: 'claude-opus-4-7', label: 'Opus 4.7', efforts: ['low', 'medium', 'high', 'xhigh'], badges: ['reasoning'] },
  { executor: 'claude', origin: 'builtin', id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high'], badges: ['reasoning'] },
  { executor: 'claude', origin: 'builtin', id: 'claude-sonnet-4-5', label: 'Sonnet 4.5' },
  { executor: 'claude', origin: 'builtin', id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];

export const FAKE_CODEX_MODELS: ModelOption[] = [
  { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'o4-mini', label: 'o4-mini', efforts: ['low', 'medium', 'high'] },
];

const FAKE_ANTIGRAVITY_MODELS: readonly ModelOption[] = [
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', efforts: ['low', 'medium', 'high'] },
];

const FAKE_GEMINI_MODELS: readonly ModelOption[] = [
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
];

const FAKE_OLLAMA_MODELS: readonly ModelOption[] = [
  { id: 'llama3.2:latest', label: 'llama3.2' },
  { id: 'qwen2.5-coder:7b', label: 'qwen2.5-coder:7b' },
];

const FAKE_DEVIN_MODELS: readonly ModelOption[] = [
  { id: 'swe-2.1', label: 'SWE-2.1', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
  { id: 'swe-2.1-ultrafast', label: 'SWE-2.1 Ultrafast' },
];

function toCatalogModels(executor: CatalogModel['executor'], models: readonly ModelOption[]): CatalogModel[] {
  return models.map((model) => ({
    executor,
    origin: 'builtin' as const,
    id: model.id,
    label: model.label,
    ...(model.efforts ? { efforts: [...model.efforts], badges: ['reasoning'] } : {}),
    ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
  }));
}

function cloneModels(models: readonly ModelOption[]): ModelOption[] {
  return models.map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {}),
  }));
}

/** Deterministic catalog entries covering all five fake providers for `--fake-agents` mode. */
export const FAKE_CATALOG_MODELS: CatalogModel[] = [
  ...FAKE_CLAUDE_MODELS.map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {}),
    ...(model.badges ? { badges: [...model.badges] } : {}),
  })),
  ...toCatalogModels('codex', FAKE_CODEX_MODELS),
  ...toCatalogModels('antigravity', FAKE_ANTIGRAVITY_MODELS),
  ...toCatalogModels('gemini', FAKE_GEMINI_MODELS),
  ...toCatalogModels('ollama', FAKE_OLLAMA_MODELS),
  ...toCatalogModels('devin', FAKE_DEVIN_MODELS),
];

function readFakeDelayMs(): number {
  const parsed = Number(process.env.FAKE_DELAY_MS ?? 0);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

function splitStreamChunks(text: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += STREAM_CHUNK_CHARS) {
    chunks.push(text.slice(i, i + STREAM_CHUNK_CHARS));
  }
  return chunks.length > 0 ? chunks : [''];
}

interface FakeStreamSpec {
  readonly providerLabel: string;
  readonly agentId: string;
  readonly prompt: string;
  readonly responseText: string;
  readonly captureLimit: number;
  readonly onAgent: (agentId: string) => void;
}

function createFakeHttpPreparedRun(spec: FakeStreamSpec): PreparedRun {
  let accumulated = '';
  const parser: OutputParser = {
    onStdout() {
      /* Fake HTTP provider streams directly through httpRun. */
    },
    bindStreamDelta(emit) {
      parser.onStreamDelta = emit;
    },
    last() {
      return accumulated.trim() || undefined;
    },
    finish(code, _stdout, stderr) {
      if (code === 0) return { ok: true, text: accumulated };
      return { ok: false, text: stderr.trim() || `Запрос к ${spec.providerLabel} завершился с ошибкой` };
    },
  };

  const httpRun: HttpRunHandle = {
    start(onDelta, onDone, signal) {
      let settled = false;
      const timers = new Set<NodeJS.Timeout>();

      const clearTimers = () => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      };

      const finish = (result: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener('abort', onAbort);
        onDone(result);
      };

      const onAbort = () => {
        finish({ ok: false, text: `Запрос к ${spec.providerLabel} отменён` });
      };

      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });
      spec.onAgent(spec.agentId);

      const schedule = (fn: () => void, ms: number, unref = false) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fn();
        }, ms);
        if (unref) timer.unref();
        timers.add(timer);
      };

      const delayMs = readFakeDelayMs();

      const execute = () => {
        if (settled) return;
        if (spec.prompt.includes('[sleep]')) {
          schedule(() => finish({ ok: true, text: accumulated }), SLEEP_SENTINEL_MS, true);
          return;
        }
        if (spec.prompt.includes('[429]')) {
          finish({ ok: false, rateLimited: true, retryAfterMs: 30_000, text: 'Исчерпан лимит запросов (пауза ~30 с)' });
          return;
        }
        if (spec.prompt.includes('[fail]')) {
          finish({ ok: false, text: `fake ${spec.providerLabel.toLowerCase()}: boom` });
          return;
        }

        const usage: TaskUsage = {
          inputTokens: Math.max(120, Math.round(spec.prompt.length / 4)),
          outputTokens: Math.max(60, Math.round(spec.responseText.length / 4)),
        };
        const chunks = splitStreamChunks(spec.responseText);
        const stepMs = delayMs > 0 ? Math.max(10, Math.floor(delayMs / Math.max(1, chunks.length))) : 0;
        let index = 0;

        const emitNext = () => {
          if (settled) return;
          if (index >= chunks.length) {
            finish({ ok: true, text: accumulated, usage });
            return;
          }
          const chunk = chunks[index++];
          const remaining = spec.captureLimit - accumulated.length;
          if (remaining > 0) {
            const clipped = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
            accumulated += clipped;
            onDelta(clipped);
            parser.onStreamDelta?.(clipped);
          }
          if (index >= chunks.length) {
            finish({ ok: true, text: accumulated, usage });
            return;
          }
          if (stepMs > 0) schedule(emitNext, stepMs);
          else emitNext();
        };

        emitNext();
      };

      if (delayMs > 0) schedule(execute, Math.min(delayMs, 250));
      else execute();
    },
  };

  return {
    args: [],
    agentId: spec.agentId,
    output: parser,
    httpRun,
  };
}

class FakeGeminiExecutor extends GeminiExecutor {
  override command(): Command | undefined {
    return undefined;
  }

  override status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels?.length ? cloneModels(catalogModels) : cloneModels(FAKE_GEMINI_MODELS);
    return { available: true, models };
  }

  override async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    return this.status(catalogModels);
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    return { state: 'authenticated', authMode: 'subscription-cli', detail: 'Тестовый режим Gemini' };
  }

  override prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
  ): PreparedRun {
    if (!task.model || task.model.length > MAX_MODEL_ID_LENGTH || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Gemini');
    }
    if (resume !== undefined && !SESSION_ID_PATTERN.test(resume)) {
      throw new Error('Некорректный идентификатор сессии Gemini');
    }
    const sessionId = resume ?? randomUUID();
    const responseText = [
      'fake gemini answer',
      `MODEL ${task.model}`,
      `ACCESS ${task.access}`,
      `PROMPT_CHARS ${task.prompt.length}`,
      '',
      '## Коллеге',
      `Сообщение от gemini (${task.access})`,
    ].join('\n');

    return createFakeHttpPreparedRun({
      providerLabel: 'Gemini',
      agentId: `gemini:${sessionId}`,
      prompt: task.prompt,
      responseText,
      captureLimit,
      onAgent,
    });
  }
}

class FakeOllamaExecutor extends OllamaExecutor {
  override command(): Command | undefined {
    return undefined;
  }

  override status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels?.length ? cloneModels(catalogModels) : cloneModels(FAKE_OLLAMA_MODELS);
    return { available: true, models };
  }

  override async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    return this.status(catalogModels);
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    return { state: 'authenticated', authMode: 'local', detail: 'Тестовый локальный сервер Ollama' };
  }

  override prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    _resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
  ): PreparedRun {
    if (!task.model || task.model.length > MAX_MODEL_ID_LENGTH || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Ollama');
    }
    const responseText = [
      'fake ollama answer',
      `MODEL ${task.model}`,
      `PROMPT_CHARS ${task.prompt.length}`,
      '',
      '## Коллеге',
      `Сообщение от ollama (${task.model})`,
    ].join('\n');

    return createFakeHttpPreparedRun({
      providerLabel: 'Ollama',
      agentId: `ollama:${task.model}`,
      prompt: task.prompt,
      responseText,
      captureLimit,
      onAgent,
    });
  }
}

class FakeDevinExecutor extends DevinExecutor {
  override command(): Command | undefined {
    return undefined;
  }

  override status(catalogModels?: ModelOption[]): ExecutorStatus {
    const models = catalogModels?.length ? cloneModels(catalogModels) : cloneModels(FAKE_DEVIN_MODELS);
    return { available: true, models };
  }

  override async statusAsync(catalogModels?: ModelOption[]): Promise<ExecutorStatus> {
    return this.status(catalogModels);
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    return { state: 'authenticated', authMode: 'subscription-cli', detail: 'Тестовый режим Devin CLI' };
  }

  override prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit = DEFAULT_CAPTURE_LIMIT,
  ): PreparedRun {
    if (!task.model || task.model.length > MAX_MODEL_ID_LENGTH || task.model.startsWith('-') || task.model.includes('\0')) {
      throw new Error('Некорректный ID модели Devin');
    }
    const sessionId = resume ?? randomUUID();
    const responseText = [
      'fake devin answer',
      `MODEL ${task.model}`,
      ...(task.effort ? [`EFFORT ${task.effort}`] : []),
      `ACCESS ${task.access}`,
      `PROMPT_CHARS ${task.prompt.length}`,
      '',
      '## Коллеге',
      `Сообщение от devin (${task.model}${task.effort ? ` ${task.effort}` : ''}, ${task.access})`,
    ].join('\n');

    return createFakeHttpPreparedRun({
      providerLabel: 'Devin',
      agentId: `devin:${sessionId}`,
      prompt: task.prompt,
      responseText,
      captureLimit,
      onAgent,
    });
  }
}

const SYNTHETIC_PROJECT_AGE_MS = 3_600_000;

function syntheticProjects(): [string, number][] {
  const now = Date.now();
  return [
    ['/workspace/atlas-web', now],
    ['/workspace/northwind-cli', now - SYNTHETIC_PROJECT_AGE_MS],
  ];
}

const FAKE_AUTH_RESULT: AuthCheckResult = { state: 'authenticated', authMode: 'subscription-cli', detail: 'Тестовый режим' };

class FakeClaudeExecutor extends ClaudeExecutor {
  override projects(): [string, number][] {
    return syntheticProjects();
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    if (process.env.FAKE_SIGNED_OUT === '1' || process.env.FAKE_CLAUDE_SIGNED_OUT === '1') {
      return super.checkAuthAsync();
    }
    return { ...FAKE_AUTH_RESULT };
  }
}

class FakeCodexExecutor extends CodexExecutor {
  override projects(): [string, number][] {
    return syntheticProjects();
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    return { ...FAKE_AUTH_RESULT };
  }
}

class FakeAntigravityExecutor extends AntigravityExecutor {
  override projects(): [string, number][] {
    return syntheticProjects();
  }

  override async checkAuthAsync(): Promise<AuthCheckResult> {
    return { ...FAKE_AUTH_RESULT };
  }
}

/**
 * Fake executors for all five providers: Claude, Codex and Antigravity use the
 * real CLI executors pointed at local fake scripts with synthetic `projects()`
 * isolation (never reading local user directories), while Gemini and Ollama
 * stream deterministic in-memory responses with zero network or CLI requirements.
 */
export function fakeExecutors(): Executor[] {
  return [
    new FakeClaudeExecutor({ command: { command: process.execPath, args: [fake('fake-claude.mjs')] } }),
    new FakeCodexExecutor({ command: { command: process.execPath, args: [fake('fake-codex.mjs')] }, models: cloneModels(FAKE_CODEX_MODELS) }),
    new FakeAntigravityExecutor({ command: { command: process.execPath, args: [fake('fake-antigravity.mjs')] }, models: cloneModels(FAKE_ANTIGRAVITY_MODELS) }),
    new FakeGeminiExecutor({ models: cloneModels(FAKE_GEMINI_MODELS) }),
    new FakeOllamaExecutor({ models: cloneModels(FAKE_OLLAMA_MODELS) }),
    new FakeDevinExecutor({ models: cloneModels(FAKE_DEVIN_MODELS) }),
  ];
}
