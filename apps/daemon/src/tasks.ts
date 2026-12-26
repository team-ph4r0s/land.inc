import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DEFAULT_SETTINGS,
  EXECUTOR_IDS,
  isCustomModelId,
  type Access,
  type BoardConfig,
  type Executor as ExecutorId,
  type LandSettings,
  type McpId,
  type NewTask,
  type Task,
} from '@land/protocol';
import type { Store } from './store.ts';
import type { Executor, McpLaunchConfig, OutputParser, PrepareExtras, PreparedRun } from './executors/types.ts';
import { ClaudeExecutor } from './executors/claude.ts';
import { CodexExecutor } from './executors/codex.ts';
import { AntigravityExecutor } from './executors/antigravity.ts';
import { GeminiExecutor } from './executors/gemini.ts';
import { OllamaExecutor } from './executors/ollama.ts';
import { DevinExecutor } from './executors/devin.ts';
import { sanitizedChildEnv } from './executors/files.ts';
import { sanitizeWorkspacePath } from './workspace-path.ts';
import { HangDetector, killTree, ProcessSupervisor } from './process-supervisor.ts';
import { readJson, record, writeJson } from './json-store.ts';
import { applyMcpPipeline, maskSecrets, type McpPipelineOptions } from './mcp.ts';
import type { ModelCatalogService } from './model-catalog.ts';
import { resolveEffectiveOrchestration } from './orchestration-policy.ts';
import type { QuotaService } from './quota.ts';

const MAX_RUNNING = 4;
const MAX_PROMPT = 100_000;
const KEEP_TASKS = 100;
const CONFIG_TTL_MS = 60_000;
const PREVIEW_LIMIT = 8_000;
const FULL_CACHE_LIMIT = 40;
const MAX_RESULT_DISK_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_DISK_CHARS = 2_000_000;
const STREAM_FLUSH_MS = 60;
const STREAM_BUFFER_LIMIT = 64_000;
const REDACT_OVERLAP = 256;
const MAX_PEM_HOLD = 8_192;
const STDERR_CAPTURE_LIMIT = 8_000;
const SAFE_TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;

const SECRET_PREFIXES = [
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'akia',
  'asia',
  '-----begin',
  'anthropic_api_key',
  'openai_api_key',
  'github_token',
  'aws_secret_access_key',
] as const;

const PEM_BEGIN_RE = /-----begin(?:\s+[a-z ]*)?$/i;
const PEM_BEGIN_GLOBAL_RE = /-----begin\s+[a-z ]*private key-----/gi;
const PEM_END_RE = /-----end\s+[a-z ]*private key-----/i;
const ENV_SECRET_TAIL_RE = /(?:^|[^a-z0-9_])([a-z_][a-z0-9_]*(?:\s*[:=]\s*["']?[\w+/=-]*)?)$/i;

export interface BoardOptions {
  /** The agents tasks can go to; tests pass executors that start fake CLIs. */
  executors?: Executor[];
  /** Where the task history lives; null keeps it in memory only. */
  file?: string | null;
  catalog?: ModelCatalogService;
  settings?: () => LandSettings;
  quota?: QuotaService;
  supervisor?: ProcessSupervisor;
  convertAttachment?: McpPipelineOptions['convert'];
  mcpConfig?: (executor: ExecutorId, cwd: string, agentMcp?: readonly McpId[]) => McpLaunchConfig | undefined;
  onTaskDone?: (task: Task) => void;
  onStreamStatus?: (taskId: string, status: string) => void;
}

export interface ResumeOptions {
  resume: string;
  continues: string;
  agentId?: string;
}

export interface CreateTaskOptions {
  /** Enqueue the task in FIFO order instead of throwing when concurrency or write lock is busy. */
  queueIfBusy?: boolean;
  /** Optional provider launch extras forwarded to executor.prepare(). */
  extras?: PrepareExtras;
  /** Optional per-agent MCP allowlist forwarded to the board's mcpConfig factory. */
  agentMcp?: readonly McpId[];
  /** Optional map of already-converted attachment contents keyed by resolved path. */
  preconvertedAttachments?: ReadonlyMap<string, string>;
}

interface QueuedTask {
  task: Task;
  prompt: string;
  capture: number;
  extras?: PrepareExtras;
  agentMcp?: readonly McpId[];
}

interface CancelState {
  closed: boolean;
  last?: string;
  kill?: { error?: string };
}

/**
 * The task board: the user writes a task, picks a project folder, an executor and
 * a model, and the daemon starts that agent's own CLI (or HTTP stream) in the folder.
 */
export interface StreamChunk { taskId: string; chunk: string; sequence: number; }

export class TaskBoard extends EventEmitter<{ task: [Task]; stream: [StreamChunk] }> {
  private tasks: Task[] = [];
  private procs = new Map<string, ChildProcess>();
  private executors: Map<ExecutorId, Executor>;
  private file: string | null;
  private cached?: { at: number; config: BoardConfig };
  /**
   * A cancel settles only once both are known: the CLI closed, and how the tree kill
   * went. Either can come first (taskkill /T closes the CLI before it exits itself).
   */
  private cancels = new Map<string, CancelState>();
  /** Untrimmed answers of recent tasks (LRU, up to FULL_CACHE_LIMIT entries). */
  private full = new Map<string, string>();
  /** Tasks that continue an agent session: task id to the CLI's session id. */
  private resumes = new Map<string, string>();
  /** Active HTTP-backed runs keyed by task id. */
  private readonly httpControllers = new Map<string, AbortController>();
  /** Idempotent per-run cleanup hooks returned by executor.prepare(). */
  private readonly cleanups = new Map<string, () => void>();
  /** FIFO queue of tasks waiting for a concurrency slot or overlapping write lock. */
  private readonly queue: QueuedTask[] = [];
  private draining = false;
  private cooldownDrainTimer?: ReturnType<typeof setTimeout>;
  private cooldownDrainAt = 0;
  /** Swappable in tests. */
  private killTree = killTree;
  private store: Store;
  private readonly options: BoardOptions;
  private catalog?: ModelCatalogService;
  private settings?: () => LandSettings;
  private quota?: QuotaService;
  private taskStartMs = new Map<string, number>();
  private supervisor: ProcessSupervisor;
  private convertAttachment?: McpPipelineOptions['convert'];
  private mcpConfig?: BoardOptions['mcpConfig'];
  private readonly hangs = new HangDetector();
  /** Live output for the office, throttled to one message per task every 60 ms. */
  private readonly streamBuffers = new Map<string, string>();
  /** Raw unflushed tail buffer for sliding-window secret redaction across pipe chunks. */
  private readonly deltaBuffers = new Map<string, string>();
  private readonly streamTimers = new Map<string, NodeJS.Timeout>();
  private readonly streamSequences = new Map<string, number>();

  constructor(store: Store, options: BoardOptions = {}) {
    super();
    this.store = store;
    this.options = options;
    this.catalog = options.catalog;
    this.settings = options.settings;
    this.quota = options.quota;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
    this.convertAttachment = options.convertAttachment;
    this.mcpConfig = options.mcpConfig;
    const executors = options.executors ?? [
      new ClaudeExecutor(),
      new CodexExecutor(),
      new AntigravityExecutor(),
      new GeminiExecutor(),
      new OllamaExecutor(),
      new DevinExecutor(),
    ];
    this.executors = new Map(executors.map((e) => [e.id, e]));
    this.file = options.file === undefined ? join(homedir(), '.land', 'tasks.json') : options.file;
    this.load();
    // Tag the worker in the office with its newest task: a reply resumes the same agent,
    // whose tag must move on from the task it answered.
    store.on('message', (m) => {
      if (m.type !== 'upsert') return;
      const task = this.tasks.find((t) => t.agentId === m.agent.id);
      if (task && m.agent.taskId !== task.id) store.update(m.agent.id, { source: m.agent.source, taskId: task.id });
    });
    // Keep the hang detector fresh when transcript activity arrives for a running agent.
    store.on('activity', (agentId) => {
      this.hangs.touchByAgent(agentId);
    });
    // A CLI that prints nothing for long may wait for a permission nobody can give: say so, do not kill it.
    setInterval(() => {
      for (const item of this.hangs.check()) {
        const task = this.tasks.find((t) => t.id === item.taskId);
        if (task && !task.queued && (task.status === 'starting' || task.status === 'running')) {
          this.annotate(task.id, `CLI ничего не выводит уже ${Math.round((Date.now() - item.lastActivity) / 1000)} с: возможно, он ждёт подтверждения или завис. Задачу можно остановить.`);
        }
      }
    }, 5_000).unref();
  }

  list(): Task[] {
    return this.tasks;
  }

  fullResult(id: string): string | undefined {
    const cached = this.full.get(id);
    if (cached !== undefined) {
      this.touchLru(id, cached);
      return cached;
    }
    const fromDisk = this.readResultFile(id);
    if (fromDisk === undefined) return undefined;
    const settings = this.settings?.() ?? DEFAULT_SETTINGS;
    const bound = Math.max(settings.teams.captureLimitChars, MAX_RESULT_DISK_CHARS);
    const safe = this.redact(fromDisk).slice(-bound);
    this.touchLru(id, safe);
    return safe;
  }

  get(id: string): Task | undefined {
    const task = this.tasks.find((item) => item.id === id);
    return task ? structuredClone(task) : undefined;
  }

  activeCount(): number {
    return this.procs.size + this.httpControllers.size;
  }

  /** Add a note to a task's result, e.g. why the team it belonged to stopped. */
  annotate(id: string, note: string): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    const safe = this.redact(note);
    const next = task.result ? `${task.result}\n\n${safe}` : safe;
    if (task.resultTruncated) {
      const existingFull = this.fullResult(id);
      if (existingFull !== undefined) {
        const updatedFull = `${existingFull}\n\n${safe}`;
        this.storeFullResult(id, updatedFull);
        task.resultSize = updatedFull.length;
      }
      const preview = next.slice(0, PREVIEW_LIMIT);
      task.result = preview;
      task.resultPreview = preview;
    } else if (next.length > PREVIEW_LIMIT) {
      this.storeFullResult(id, next);
      const preview = next.slice(0, PREVIEW_LIMIT);
      task.result = preview;
      task.resultPreview = preview;
      task.resultSize = next.length;
      task.resultTruncated = true;
    } else {
      task.result = next;
      task.resultPreview = next;
      task.resultSize = next.length;
    }
    this.changed(task);
  }

  invalidateConfig(): void { this.cached = undefined; }

  config(refresh = false): BoardConfig {
    if (refresh) {
      this.cached = undefined;
      for (const executor of this.executors.values()) executor.refresh?.();
    }
    if (this.cached && Date.now() - this.cached.at < CONFIG_TTL_MS) return this.cached.config;
    const projects = this.projects();
    const catalog = this.catalog?.get();
    const executors = Object.fromEntries(
      EXECUTOR_IDS.map((id) => {
        const models = catalog?.models.filter((model) => model.executor === id);
        const status = this.executors.get(id)?.status(models) ?? { available: false, models: [], note: 'Исполнитель не подключён' };
        return [id, { ...status, models: models ?? status.models }];
      }),
    ) as BoardConfig['executors'];
    const config: BoardConfig = { projects, outsideGit: projects.filter((p) => !inGit(p)), executors };
    this.cached = { at: Date.now(), config };
    return config;
  }

  /**
   * Reply to the agent of a finished task: a new task that continues the same session, so
   * the agent keeps what it learned. The folder and the agent stay; access, model and effort
   * are chosen again and checked like every task. The session id never comes from the client.
   */
  reply(
    taskId: string,
    input: { prompt: string; access: Access; model?: string; effort?: string },
    options?: CreateTaskOptions,
  ): Task {
    const previous = this.tasks.find((t) => t.id === taskId);
    if (!previous) throw new Error('Задача не найдена');
    if (isActiveStatus(previous.status)) {
      throw new Error('Агент ещё работает над этой задачей — дождитесь ответа');
    }
    const session = previous.agentId && this.executors.get(previous.executor)?.sessionOf?.(previous.agentId);
    if (!session) throw new Error('Сессия этого агента неизвестна: продолжить разговор нельзя');
    // After an unconfirmed cancel, what that run started may still be working in this session.
    if (this.tasks.some((t) => t.agentId === previous.agentId && t.orphans)) {
      throw new Error('Прошлый ход этого агента не удалось остановить наверняка: его процессы могли продолжить работу. Продолжать эту сессию небезопасно — начните новую задачу.');
    }
    // One conversation at a time per session: two replies at once would interleave in one transcript.
    if (this.tasks.some((t) => t.agentId === previous.agentId && isActiveStatus(t.status))) {
      throw new Error('Этот агент уже отвечает на другое сообщение');
    }
    return this.create(
      {
        prompt: input.prompt,
        cwd: previous.cwd,
        executor: previous.executor,
        model: input.model || previous.model,
        effort: input.effort || (input.model ? undefined : previous.effort),
        access: input.access,
      },
      { resume: session, continues: previous.id, agentId: previous.agentId },
      options,
    );
  }

  /** Validate and enqueue a task when concurrency or write locks are busy. */
  createQueued(
    input: NewTask & Pick<McpPipelineOptions, 'attachments' | 'history'>,
    from?: ResumeOptions,
    extras?: PrepareExtras,
  ): Task {
    return this.create(input, from, { queueIfBusy: true, extras });
  }

  /** Validate and start (or queue when `options.queueIfBusy` is set) a task. */
  create(
    input: NewTask & Pick<McpPipelineOptions, 'attachments' | 'history'>,
    from?: ResumeOptions,
    options?: CreateTaskOptions,
  ): Task {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) throw new Error('Опишите задачу');
    if (prompt.length > MAX_PROMPT) throw new Error(`Задача длиннее ${MAX_PROMPT} символов`);
    // Check before resolve(): an empty or relative path would quietly become the daemon's own folder.
    const raw = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (!raw || !isAbsolute(raw)) throw new Error('Укажите полный путь к папке проекта');
    const cwd = sanitizeWorkspacePath(resolve(raw), resolve(raw));
    if (!isDir(cwd)) throw new Error('Папка проекта не найдена');
    if (!EXECUTOR_IDS.includes(input.executor)) throw new Error('Неизвестный исполнитель');
    if (input.access !== 'read' && input.access !== 'write') throw new Error('Неизвестный режим доступа');
    const executor = this.config().executors[input.executor];
    if (!executor.available) throw new Error(executor.note ?? 'Исполнитель недоступен');
    // Listed models with their own efforts; a custom id (local proxy) only as a plain identifier with a standard effort.
    const listed = executor.models.find((m) => m.id === input.model);
    if (!listed && !isCustomModelId(input.model)) throw new Error('Модель недоступна');
    const efforts = listed ? listed.efforts ?? [] : ['low', 'medium', 'high', 'xhigh'];
    if (input.effort && !efforts.includes(input.effort)) throw new Error('Такой уровень рассуждений модель не поддерживает');
    const model = { id: listed?.id ?? input.model };

    // A task being cancelled still holds its slot until its processes are gone.
    const active = this.tasks.filter((t) => !t.queued && isActiveStatus(t.status));
    const settings = this.settings?.() ?? DEFAULT_SETTINGS;
    const limit = this.settings ? settings.teams.maxConcurrentTasks : MAX_RUNNING;
    const policy = resolveEffectiveOrchestration(settings);
    const cooldownMs = this.quota?.cooldownRemainingMs(input.executor) ?? 0;
    if (cooldownMs > 0 && !options?.queueIfBusy) {
      const waitSec = Math.max(1, Math.ceil(cooldownMs / 1000));
      throw new Error(`Провайдер ${input.executor} временно на паузе из-за лимита запросов (осталось ~${waitSec} с). Подождите или выберите другого провайдера.`);
    }
    const perProviderCap = this.settings ? policy.maxConcurrentPerProvider : limit;
    const providerActive = active.filter((t) => t.executor === input.executor).length;
    const busyProvider = providerActive >= perProviderCap;
    const busyLimit = active.length >= limit;
    // One writer per folder: two agents editing the same files would trample each other's work.
    const busyWrite = input.access === 'write' && active.some((t) => t.access === 'write' && overlaps(t.cwd, cwd));
    if ((busyLimit || busyWrite || busyProvider) && !options?.queueIfBusy) {
      if (busyLimit) throw new Error(`Одновременно выполняется не больше ${limit} задач`);
      if (busyProvider) throw new Error(`Для ${input.executor} уже выполняется максимум параллельных задач (${perProviderCap}) по правилам защиты аккаунта.`);
      throw new Error('В этой папке уже работает задача с правом записи. Дождитесь её завершения или выберите «Только чтение».');
    }

    const preconverted = options?.preconvertedAttachments;
    const convert: McpPipelineOptions['convert'] = preconverted?.size
      ? (attachmentPath: string) => {
          if (preconverted.has(attachmentPath)) return preconverted.get(attachmentPath)!;
          if (this.convertAttachment) return this.convertAttachment(attachmentPath);
          return undefined as unknown as string;
        }
      : this.convertAttachment;
    const pipeline = applyMcpPipeline(prompt, {
      cwd,
      settings,
      history: input.history,
      attachments: input.attachments,
      convert,
    });
    // A reply stays in its conversation; a new task always starts a new one.
    const conversationId = from ? this.tasks.find((t) => t.id === from.continues)?.conversationId ?? from.continues : randomUUID();
    const shouldQueue = busyLimit || busyWrite || busyProvider || cooldownMs > 0;
    const task: Task = {
      id: randomUUID(),
      prompt: settings.security.shieldEnabled && settings.mcp.enabled['agentic-shield'] ? maskSecrets(prompt) : prompt,
      cwd,
      executor: input.executor,
      model: model.id,
      effort: input.effort || undefined,
      access: input.access,
      outsideGit: !inGit(cwd) || undefined,
      status: 'starting',
      ...(shouldQueue ? { queued: true } : {}),
      ...(pipeline.warnings.length > 0 ? { mcpWarnings: [...pipeline.warnings] } : {}),
      createdAt: Date.now(),
      conversationId,
      ...(from ? { continues: from.continues, agentId: from.agentId } : {}),
    };
    if (from) this.resumes.set(task.id, from.resume);
    this.tasks.unshift(task);
    this.trimTasks();
    // The resumed agent may already be in the office: move its tag to this task now
    // (after the task is listed, so the tag listener agrees it is the newest one).
    const office = from?.agentId ? this.store.snapshot() : undefined;
    if (office?.type === 'snapshot') {
      const present = office.agents.find((a) => a.id === from!.agentId);
      if (present) this.store.update(present.id, { source: present.source, taskId: task.id });
    }
    if (!this.config().projects.includes(cwd)) this.cached = undefined;
    if (shouldQueue) {
      this.queue.push({
        task,
        prompt: pipeline.prompt,
        capture: settings.teams.captureLimitChars,
        extras: options?.extras,
        agentMcp: options?.agentMcp,
      });
      if (cooldownMs > 0 && !busyLimit && !busyWrite && !busyProvider) this.scheduleCooldownDrain(cooldownMs);
      this.changed(task);
      return task;
    }
    this.run(task, pipeline.prompt, settings.teams.captureLimitChars, options?.extras, options?.agentMcp);
    return task;
  }

  cancel(id: string): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    // Queued tasks have no spawned process or HTTP request yet: remove and settle immediately.
    const queueIndex = this.queue.findIndex((entry) => entry.task.id === id);
    if (queueIndex !== -1) {
      this.queue.splice(queueIndex, 1);
      task.queued = undefined;
      this.finish(task, 'cancelled', 'Отменено в очереди');
      return;
    }
    const controller = this.httpControllers.get(id);
    if (controller) {
      if (task.status === 'cancelling') return;
      task.status = 'cancelling';
      this.changed(task);
      controller.abort();
      return;
    }
    const p = this.procs.get(id);
    if (!p) return;
    // Cancelling again retries a kill that failed; while an attempt is still running, more clicks do nothing.
    const previous = this.cancels.get(id);
    if (previous && !previous.kill) return;
    task.status = 'cancelling';
    // The old failure is not true of the new attempt; keeping it would show the retry as failed already.
    if (previous?.kill?.error) task.result = undefined;
    const attempt: CancelState = { closed: false };
    this.cancels.set(id, attempt);
    // The CLI starts its own children (shells, tools); stop the whole tree or report that we could not.
    this.killTree(p, false, (error) => {
      if (this.cancels.get(id) !== attempt) return; // a newer attempt took over
      attempt.kill = { error };
      if (error && !attempt.closed) {
        task.result = `Не удалось остановить процессы задачи: ${error}. Попробуйте отменить ещё раз.`;
        this.changed(task);
      }
      this.settleCancel(task);
    });
    this.changed(task);
  }

  private settleCancel(task: Task): void {
    const c = this.cancels.get(task.id);
    if (!c || !c.closed || !c.kill) return;
    this.cancels.delete(task.id);
    // The CLI is gone, but if the tree kill failed its children may still be running: do not call that cancelled.
    if (c.kill.error) {
      task.orphans = true;
      const warning = 'Отмена не подтверждена: CLI завершился, но запущенные им процессы могли продолжить работу. Проверьте их в диспетчере задач.';
      this.finish(task, 'failed', c.last ? `${c.last}\n\n${warning}` : warning);
    } else {
      this.finish(task, 'cancelled', c.last);
    }
  }

  private cleanup(taskId: string): void {
    this.procs.delete(taskId);
    this.httpControllers.delete(taskId);
    this.hangs.stop(taskId);
    const timer = this.streamTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.streamTimers.delete(taskId);
    this.streamBuffers.delete(taskId);
    this.deltaBuffers.delete(taskId);
    this.streamSequences.delete(taskId);
    this.cancels.delete(taskId);
    this.resumes.delete(taskId);
    this.taskStartMs.delete(taskId);
    const runCleanup = this.cleanups.get(taskId);
    if (runCleanup) {
      this.cleanups.delete(taskId);
      try {
        runCleanup();
      } catch (e) {
        console.log(`[board] ошибка очистки ресурсов задачи ${taskId}: ${(e as Error).message}`);
      }
    }
    this.drainQueue();
  }

  private clearCooldownDrain(): void {
    if (this.cooldownDrainTimer) {
      clearTimeout(this.cooldownDrainTimer);
      this.cooldownDrainTimer = undefined;
    }
    this.cooldownDrainAt = 0;
  }

  private scheduleCooldownDrain(waitMs: number): void {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return;
    const delayMs = Math.min(2_147_483_647, Math.max(50, Math.round(waitMs) + 50));
    const targetAt = Date.now() + delayMs;
    if (this.cooldownDrainTimer && this.cooldownDrainAt > 0 && this.cooldownDrainAt <= targetAt) {
      return;
    }
    this.clearCooldownDrain();
    this.cooldownDrainAt = targetAt;
    this.cooldownDrainTimer = setTimeout(() => {
      this.cooldownDrainTimer = undefined;
      this.cooldownDrainAt = 0;
      this.drainQueue();
    }, delayMs);
    this.cooldownDrainTimer.unref?.();
  }

  private drainQueue(): void {
    if (this.draining) return;
    if (this.queue.length === 0) {
      this.clearCooldownDrain();
      return;
    }
    this.draining = true;
    let minCooldownMs = 0;
    try {
      const settings = this.settings?.() ?? DEFAULT_SETTINGS;
      const limit = this.settings ? settings.teams.maxConcurrentTasks : MAX_RUNNING;
      const policy = resolveEffectiveOrchestration(settings);
      const perProviderCap = this.settings ? policy.maxConcurrentPerProvider : limit;
      let madeProgress = true;
      while (madeProgress && this.queue.length > 0) {
        madeProgress = false;
        minCooldownMs = 0;
        const active = this.tasks.filter((t) => !t.queued && isActiveStatus(t.status));
        let activeCount = active.length;
        const activeByProvider = new Map<ExecutorId, number>();
        for (const item of active) {
          activeByProvider.set(item.executor, (activeByProvider.get(item.executor) ?? 0) + 1);
        }
        const activeWriters = active.filter((t) => t.access === 'write').map((t) => t.cwd);
        const blockedWriters: string[] = [];
        let index = 0;
        while (index < this.queue.length) {
          const entry = this.queue[index];
          const isWrite = entry.task.access === 'write';
          const slotFull = activeCount >= limit;
          const coolingMs = this.quota?.cooldownRemainingMs(entry.task.executor) ?? 0;
          const cooling = coolingMs > 0;
          const providerFull = (activeByProvider.get(entry.task.executor) ?? 0) >= perProviderCap;
          const writeBlocked = isWrite && (
            activeWriters.some((cwd) => overlaps(cwd, entry.task.cwd)) ||
            blockedWriters.some((cwd) => overlaps(cwd, entry.task.cwd))
          );
          if (slotFull || writeBlocked || providerFull || cooling) {
            if (cooling && !slotFull && !writeBlocked && !providerFull) {
              minCooldownMs = minCooldownMs === 0 ? coolingMs : Math.min(minCooldownMs, coolingMs);
            }
            if (isWrite) blockedWriters.push(entry.task.cwd);
            index++;
            continue;
          }
          this.queue.splice(index, 1);
          entry.task.queued = undefined;
          activeCount++;
          activeByProvider.set(entry.task.executor, (activeByProvider.get(entry.task.executor) ?? 0) + 1);
          if (isWrite) activeWriters.push(entry.task.cwd);
          this.changed(entry.task);
          this.run(entry.task, entry.prompt, entry.capture, entry.extras, entry.agentMcp);
          madeProgress = true;
        }
      }
      if (this.queue.length === 0) this.clearCooldownDrain();
      else if (minCooldownMs > 0) this.scheduleCooldownDrain(minCooldownMs);
    } finally {
      this.draining = false;
    }
  }

  private resolveMcpConfig(executor: ExecutorId, cwd: string, agentMcp?: readonly McpId[]): McpLaunchConfig | undefined {
    if (!this.mcpConfig) return undefined;
    try {
      return this.mcpConfig(executor, cwd, agentMcp);
    } catch (e) {
      console.log(`[board] не удалось подготовить MCP для ${executor}: ${(e as Error).message}`);
      return undefined;
    }
  }

  private run(
    task: Task,
    prompt = task.prompt,
    capture = (this.settings?.() ?? DEFAULT_SETTINGS).teams.captureLimitChars,
    extras?: PrepareExtras,
    agentMcp?: readonly McpId[],
  ): void {
    const executor = this.executors.get(task.executor);
    if (!executor) {
      const callerCleanup = mergeCleanups(task.id, extras?.mcpConfig?.cleanup);
      if (callerCleanup) this.cleanups.set(task.id, callerCleanup);
      this.finish(task, 'failed', 'Исполнитель не подключён');
      this.cleanup(task.id);
      return;
    }
    const resolvedMcpConfig = extras?.mcpConfig ? undefined : this.resolveMcpConfig(task.executor, task.cwd, agentMcp);
    const mcpCleanup = extras?.mcpConfig?.cleanup ?? resolvedMcpConfig?.cleanup;
    const preCleanup = mergeCleanups(task.id, mcpCleanup);
    if (preCleanup) this.cleanups.set(task.id, preCleanup);
    const effectiveExtras: PrepareExtras | undefined = resolvedMcpConfig
      ? { ...extras, mcpConfig: resolvedMcpConfig }
      : extras;
    let prepared: PreparedRun;
    let output: OutputParser;
    let command: string | undefined;
    try {
      prepared = executor.prepare(
        task.prompt === prompt ? task : { ...task, prompt },
        (agentId) => {
          this.hangs.setAgent(task.id, agentId);
          if (task.agentId === agentId) return;
          task.agentId = agentId;
          this.changed(task);
        },
        this.resumes.get(task.id),
        capture + 512,
        effectiveExtras,
      );
      const combinedCleanup = mergeCleanups(task.id, prepared.cleanup, mcpCleanup);
      if (combinedCleanup) this.cleanups.set(task.id, combinedCleanup);
      if (prepared.agentId) task.agentId = prepared.agentId;
      output = prepared.output;
    } catch (e) {
      this.finish(task, 'failed', launchError(e as NodeJS.ErrnoException, command));
      this.cleanup(task.id);
      return;
    }

    const useParsedStream = executor.streamMode === 'parsed' && typeof output.bindStreamDelta === 'function';
    if (useParsedStream) {
      output.bindStreamDelta!((delta) => {
        this.hangs.touch(task.id);
        this.queueStream(task.id, delta);
      });
    }

    if (prepared.httpRun) {
      this.runHttp(task, prepared, output);
      return;
    }

    let child: ChildProcess;
    try {
      const cmd = executor.command();
      if (!cmd) throw new Error('CLI не найден');
      command = [cmd.command, ...cmd.args].join(' ');
      child = spawn(cmd.command, [...cmd.args, ...prepared.args], {
        cwd: task.cwd,
        env: prepared.env ?? sanitizedChildEnv(),
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32', // its own process group, so a cancel can stop the whole tree
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      this.finish(task, 'failed', launchError(e as NodeJS.ErrnoException, command));
      this.cleanup(task.id);
      return;
    }

    this.procs.set(task.id, child);
    this.taskStartMs.set(task.id, Date.now());
    this.supervisor.register(child);
    this.hangs.start(task.id, child);
    if (task.agentId) this.hangs.setAgent(task.id, task.agentId);

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      this.hangs.touch(task.id);
      stdout = (stdout + d).slice(-(capture + 512));
      if (!useParsedStream) this.queueStream(task.id, d);
      output.onStdout(d);
    });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      this.hangs.touch(task.id);
      stderr = (stderr + d).slice(-STDERR_CAPTURE_LIMIT);
      this.queueStream(task.id, d);
    });
    child.on('spawn', () => {
      if (task.status === 'starting') {
        task.status = 'running';
        this.changed(task);
      }
    });
    child.on('error', (e) => {
      this.finish(task, 'failed', launchError(e, command));
      this.cleanup(task.id);
    });
    child.on('close', (code) => {
      this.procs.delete(task.id);
      this.hangs.stop(task.id);
      this.flushStream(task.id, true);
      if (task.finishedAt) return;
      const result = output.finish(code, stdout, stderr);
      const cancel = this.cancels.get(task.id);
      if (task.status === 'cancelling' && cancel) {
        cancel.closed = true;
        cancel.last = output.last() ?? (result.ok ? result.text : undefined);
        this.settleCancel(task);
        if (task.finishedAt) this.cleanup(task.id);
        return;
      }
      if (result.signedOut) this.cached = undefined;
      this.recordTelemetry(task, result);
      if (result.ok) this.finish(task, 'done', result.text || 'Готово');
      else this.finish(task, 'failed', result.text);
      this.cleanup(task.id);
    });
    // A CLI that dies before reading its prompt closes stdin; that surfaces through 'close', not as a crash here.
    child.stdin?.on('error', () => {});
    child.stdin?.end(prepared.stdin ?? prompt);
  }

  private runHttp(task: Task, prepared: PreparedRun, output: OutputParser): void {
    const controller = new AbortController();
    this.httpControllers.set(task.id, controller);
    this.taskStartMs.set(task.id, Date.now());
    this.hangs.start(task.id);
    if (task.agentId) this.hangs.setAgent(task.id, task.agentId);
    if (task.status === 'starting') {
      task.status = 'running';
      this.changed(task);
    }
    let settled = false;
    const onDelta = (delta: string) => {
      this.hangs.touch(task.id);
      this.queueStream(task.id, delta);
    };
    const onDone = (result: import('./executors/types.ts').RunResult) => {
      if (settled) return;
      settled = true;
      this.flushStream(task.id, true);
      if (task.status === 'cancelling') {
        const last = output.last() ?? (result.ok ? result.text : undefined);
        this.finish(task, 'cancelled', last);
      } else {
        if (result.signedOut) this.cached = undefined;
        this.recordTelemetry(task, result);
        if (result.ok) this.finish(task, 'done', result.text || 'Готово');
        else this.finish(task, 'failed', result.text);
      }
      this.cleanup(task.id);
    };
    try {
      prepared.httpRun!.start(onDelta, onDone, controller.signal);
    } catch (e) {
      if (!settled) {
        settled = true;
        this.flushStream(task.id, true);
        this.finish(task, 'failed', launchError(e as NodeJS.ErrnoException));
      }
      this.cleanup(task.id);
    }
  }

  private recordTelemetry(task: Task, result: import('./executors/types.ts').RunResult): void {
    const started = this.taskStartMs.get(task.id);
    const durationMs = started !== undefined ? Math.max(0, Date.now() - started) : undefined;
    if (result.usage || durationMs !== undefined) {
      task.usage = {
        ...(result.usage ?? {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
    if (result.rateLimited) task.rateLimited = true;
    try {
      this.quota?.recordRun({
        executor: task.executor,
        model: task.model,
        ok: result.ok,
        usage: task.usage,
        error: result.ok || !result.text ? undefined : this.redact(result.text),
        rateLimited: result.rateLimited,
        retryAfterMs: result.retryAfterMs,
        windows: result.rateLimitWindows,
      });
    } catch {
      /* Telemetry failures must never break task settlement. */
    }
  }

  private finish(task: Task, status: Task['status'], result?: string): void {
    if (task.finishedAt) return;
    task.status = status;
    task.queued = undefined;
    task.finishedAt = Date.now();
    // Keep a bounded preview inline in tasks.json while storing the full answer in memory and on disk.
    const settings = this.settings?.() ?? DEFAULT_SETTINGS;
    if (result) {
      const full = this.redact(result).slice(-settings.teams.captureLimitChars);
      this.storeFullResult(task.id, full);
      const truncated = full.length > PREVIEW_LIMIT;
      const preview = truncated ? full.slice(0, PREVIEW_LIMIT) : full;
      task.result = preview;
      task.resultPreview = preview;
      task.resultSize = full.length;
      task.resultTruncated = truncated;
    } else if (result === '') {
      task.result = '';
      task.resultPreview = '';
      task.resultSize = 0;
      task.resultTruncated = false;
    }
    if (status === 'done') this.emitStreamStatus(task, 'done');
    else if (status === 'failed' || status === 'cancelled') this.emitStreamStatus(task, 'error');
    this.changed(task);
    this.cleanup(task.id);
    if (status === 'done') {
      try {
        this.options.onTaskDone?.({ ...task });
      } catch (e) {
        console.log(`[board] ошибка обработчика завершения задачи ${task.id}: ${(e as Error).message}`);
      }
    }
  }

  private storeFullResult(taskId: string, full: string): void {
    this.touchLru(taskId, full);
    this.writeResultFile(taskId, full);
  }

  private touchLru(taskId: string, value: string): void {
    if (this.full.has(taskId)) this.full.delete(taskId);
    this.full.set(taskId, value);
    if (this.full.size > FULL_CACHE_LIMIT) {
      const oldest = this.full.keys().next().value;
      if (oldest !== undefined) this.full.delete(oldest);
    }
  }

  private resultFilePath(taskId: string): string | undefined {
    if (!this.file || !SAFE_TASK_ID.test(taskId)) return undefined;
    return join(dirname(this.file), 'results', `${taskId}.txt`);
  }

  private writeResultFile(taskId: string, text: string): void {
    const filePath = this.resultFilePath(taskId);
    if (!filePath) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      writeAtomic(filePath, text, undefined, 0o600);
    } catch (e) {
      console.log(`[board] не удалось сохранить результат задачи ${taskId}: ${(e as Error).message}`);
    }
  }

  private readResultFile(taskId: string): string | undefined {
    const filePath = this.resultFilePath(taskId);
    if (!filePath) return undefined;
    try {
      const stats = statSync(filePath);
      if (!stats.isFile() || stats.size > MAX_RESULT_DISK_BYTES) return undefined;
      return readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  private deleteResultFile(taskId: string): void {
    const filePath = this.resultFilePath(taskId);
    if (!filePath) return;
    try {
      rmSync(filePath, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.log(`[board] не удалось удалить результат задачи ${taskId}: ${(e as Error).message}`);
      }
    }
  }

  private queueStream(taskId: string, chunk: string): void {
    if (!chunk) return;
    if (!this.shieldEnabled()) {
      const current = `${this.streamBuffers.get(taskId) ?? ''}${chunk}`.slice(-STREAM_BUFFER_LIMIT);
      this.streamBuffers.set(taskId, current);
    } else {
      const combined = `${this.deltaBuffers.get(taskId) ?? ''}${chunk}`.slice(-STREAM_BUFFER_LIMIT);
      this.deltaBuffers.set(taskId, combined);
    }
    if (this.streamTimers.has(taskId)) return;
    const timer = setTimeout(() => this.flushStream(taskId, false), STREAM_FLUSH_MS);
    timer.unref?.();
    this.streamTimers.set(taskId, timer);
  }

  private flushStream(taskId: string, final = false): void {
    const timer = this.streamTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.streamTimers.delete(taskId);

    let chunk: string | undefined;
    if (this.shieldEnabled()) {
      const raw = this.deltaBuffers.get(taskId);
      if (raw) {
        if (final) {
          this.deltaBuffers.delete(taskId);
          chunk = this.redact(raw).slice(-STREAM_BUFFER_LIMIT);
        } else {
          const holdAt = secretHoldbackIndex(raw);
          if (holdAt <= 0) return;
          const emitPart = raw.slice(0, holdAt);
          const tail = raw.slice(holdAt);
          if (tail) this.deltaBuffers.set(taskId, tail);
          else this.deltaBuffers.delete(taskId);
          chunk = this.redact(emitPart).slice(-STREAM_BUFFER_LIMIT);
        }
      }
      this.streamBuffers.delete(taskId);
    } else {
      chunk = this.streamBuffers.get(taskId);
      this.streamBuffers.delete(taskId);
      this.deltaBuffers.delete(taskId);
    }

    if (!chunk) return;
    const sequence = (this.streamSequences.get(taskId) ?? 0) + 1;
    this.streamSequences.set(taskId, sequence);
    if (sequence === 1) {
      const task = this.tasks.find((t) => t.id === taskId);
      if (task && !task.finishedAt) this.emitStreamStatus(task, 'streaming');
    }
    this.emit('stream', { taskId, chunk, sequence });
  }

  private emitStreamStatus(task: Task, status: string): void {
    if (task.streamStatus === status) return;
    task.streamStatus = status;
    try {
      this.options.onStreamStatus?.(task.id, status);
    } catch (e) {
      console.log(`[board] ошибка обработчика статуса потока задачи ${task.id}: ${(e as Error).message}`);
    }
  }

  private shieldEnabled(): boolean {
    const settings = this.settings?.() ?? DEFAULT_SETTINGS;
    return settings.security.shieldEnabled && settings.mcp.enabled['agentic-shield'];
  }

  private redact(value: string): string {
    return this.shieldEnabled() ? maskSecrets(value) : value;
  }

  private trimTasks(): void {
    if (this.tasks.length <= KEEP_TASKS) return;
    const liveCount = this.tasks.reduce((count, task) => count + (isLiveTask(task) ? 1 : 0), 0);
    const doneBudget = Math.max(0, KEEP_TASKS - liveCount);
    let doneKept = 0;
    this.tasks = this.tasks.filter((task) => {
      if (isLiveTask(task)) return true;
      if (doneKept < doneBudget) {
        doneKept++;
        return true;
      }
      this.full.delete(task.id);
      this.deleteResultFile(task.id);
      return false;
    });
  }

  private changed(task: Task): void {
    this.save();
    this.emit('task', { ...task });
  }

  private load(): void {
    if (!this.file) return;
    try {
      const saved = readJson(this.file, validTasks);
      if (!saved) return;
      this.tasks = saved.slice(0, KEEP_TASKS);
      let dirty = false;
      for (const t of this.tasks) {
        const nextPrompt = this.redact(t.prompt);
        if (nextPrompt !== t.prompt) {
          t.prompt = nextPrompt;
          dirty = true;
        }
        if (t.result) {
          const nextResult = this.redact(t.result);
          if (nextResult !== t.result) {
            t.result = nextResult;
            dirty = true;
          }
        }
        if (t.resultPreview) {
          const nextPreview = this.redact(t.resultPreview);
          if (nextPreview !== t.resultPreview) {
            t.resultPreview = nextPreview;
            dirty = true;
          }
        }
        if (t.queued || isActiveStatus(t.status)) {
          t.queued = undefined;
          t.status = 'failed';
          t.finishedAt = Date.now();
          t.result = 'Демон был перезапущен во время работы';
          t.resultPreview = t.result;
          t.resultSize = t.result.length;
          t.resultTruncated = false;
          dirty = true;
        }
      }
      if (dirty) this.save();
    } catch {
      // no board yet
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      writeJson(this.file, this.tasks, validTasks);
    } catch (e) {
      console.log(`[board] не удалось сохранить задачи: ${(e as Error).message}`);
    }
  }

  /** Project folders the user worked in recently, from live agents, past tasks and each agent's history. */
  private projects(): string[] {
    const seen = new Map<string, number>();
    const add = (cwd: unknown, at: number) => {
      if (typeof cwd !== 'string' || !cwd || !isAbsolute(cwd)) return;
      const key = resolve(cwd);
      if ((seen.get(key) ?? 0) < at) seen.set(key, at);
    };
    const snap = this.store.snapshot();
    if (snap.type === 'snapshot') for (const a of snap.agents) add(a.cwd, a.updatedAt);
    for (const t of this.tasks) add(t.cwd, t.createdAt);
    for (const executor of this.executors.values()) for (const [cwd, at] of executor.projects?.() ?? []) add(cwd, at);
    return [...seen]
      .filter(([cwd]) => isDir(cwd) && !/[\\/](scratch|Temp|tmp)[\\/]/i.test(cwd))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([cwd]) => cwd);
  }
}

function mergeCleanups(
  taskId: string,
  ...fns: Array<(() => void) | undefined>
): (() => void) | undefined {
  const unique = [...new Set(fns.filter((fn): fn is () => void => typeof fn === 'function'))];
  if (unique.length === 0) return undefined;
  let ran = false;
  return () => {
    if (ran) return;
    ran = true;
    for (const fn of unique) {
      try {
        fn();
      } catch (e) {
        console.log(`[board] ошибка очистки ресурсов задачи ${taskId}: ${(e as Error).message}`);
      }
    }
  };
}

function isActiveStatus(status: Task['status']): boolean {
  return status === 'starting' || status === 'running' || status === 'cancelling';
}

function isLiveTask(task: Task): boolean {
  return task.queued === true || isActiveStatus(task.status);
}

function couldStartSecret(fragmentLower: string): boolean {
  if (!fragmentLower) return false;
  return SECRET_PREFIXES.some((prefix) => prefix.startsWith(fragmentLower) || fragmentLower.startsWith(prefix));
}

/**
 * Returns the split index before any trailing fragment that could be the start of a
 * split secret, holding back up to REDACT_OVERLAP chars (or MAX_PEM_HOLD for an open PEM block).
 */
function secretHoldbackIndex(raw: string): number {
  const pemWindowStart = Math.max(0, raw.length - MAX_PEM_HOLD);
  const pemWindow = raw.slice(pemWindowStart);
  let lastBeginOffset = -1;
  PEM_BEGIN_GLOBAL_RE.lastIndex = 0;
  for (let match = PEM_BEGIN_GLOBAL_RE.exec(pemWindow); match !== null; match = PEM_BEGIN_GLOBAL_RE.exec(pemWindow)) {
    lastBeginOffset = match.index;
  }
  if (lastBeginOffset !== -1 && !PEM_END_RE.test(pemWindow.slice(lastBeginOffset))) {
    return pemWindowStart + lastBeginOffset;
  }

  const tailStart = Math.max(0, raw.length - REDACT_OVERLAP);
  const tail = raw.slice(tailStart);

  const partialBegin = tail.match(PEM_BEGIN_RE);
  if (partialBegin && partialBegin.index !== undefined) {
    return tailStart + partialBegin.index;
  }

  const envTail = tail.match(ENV_SECRET_TAIL_RE);
  if (envTail && envTail[1]) {
    const candidate = envTail[1];
    const keyOnly = candidate.split(/[\s:=]/, 1)[0].toLowerCase();
    if (couldStartSecret(keyOnly)) {
      const candidateOffset = tail.length - candidate.length;
      return tailStart + candidateOffset;
    }
  }

  const tokenMatch = tail.match(/[A-Za-z0-9_-]+$/);
  if (tokenMatch && tokenMatch[0]) {
    const lower = tokenMatch[0].toLowerCase();
    if (couldStartSecret(lower)) {
      return raw.length - tokenMatch[0].length;
    }
  }

  return raw.length;
}

function launchError(error: NodeJS.ErrnoException, command?: string): string {
  let message = `Не удалось запустить${command ? ` CLI «${command}»` : ''}: ${error.message}`;
  if (error.code === 'EPERM' || error.code === 'EACCES') {
    message += '. ОС запретила запуск. Проверьте, что CLI запускается из обычного терминала; если да — проверьте журнал блокировок Windows или антивируса.';
  }
  return message;
}

function validTasks(value: unknown): value is Task[] {
  return Array.isArray(value) && value.every((item) => {
    const task = record(item);
    return !!task && typeof task.id === 'string' && typeof task.cwd === 'string' && typeof task.prompt === 'string' &&
      typeof task.model === 'string' && typeof task.executor === 'string' && EXECUTOR_IDS.some((id) => id === task.executor) &&
      (task.access === 'read' || task.access === 'write') && Number.isFinite(task.createdAt) &&
      typeof task.status === 'string' && ['starting', 'running', 'cancelling', 'done', 'failed', 'cancelled'].includes(task.status) &&
      ['result', 'resultPreview', 'streamStatus', 'agentId', 'effort', 'continues', 'conversationId'].every((key) => task[key] === undefined || typeof task[key] === 'string') &&
      (task.resultSize === undefined || Number.isFinite(task.resultSize)) &&
      ['resultTruncated', 'queued', 'orphans', 'outsideGit'].every((key) => task[key] === undefined || typeof task[key] === 'boolean') &&
      (task.mcpWarnings === undefined || (Array.isArray(task.mcpWarnings) && task.mcpWarnings.every((w) => typeof w === 'string')));
  });
}

/**
 * Save a file so that at every moment a complete copy exists on disk: first the whole
 * text goes to `<file>.tmp`, then it is renamed over the file. Windows may refuse to
 * replace a file (EPERM/EBUSY while an indexer or antivirus holds it, or in some
 * sandboxes): after a few retries the file is written directly, and `.tmp` stays as
 * the intact copy until that write has finished. readRecoverable() falls back to it.
 */
export function writeAtomic(
  path: string,
  data: string,
  ops: { rename: (from: string, to: string) => void } = { rename: renameSync },
  mode?: number,
): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      ops.rename(tmp, path);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (!(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) throw e;
      if (attempt < 3) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        continue;
      }
      writeFileSync(path, data, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
      rmSync(tmp, { force: true });
      return;
    }
  }
}

/**
 * The latest saved text of a file written by writeAtomic. A whole `.tmp` exists only when
 * a save did not finish, and it is then newer than the file, so it wins; a broken `.tmp`
 * (cut off while being written) gives way to the previous, intact file.
 */
export function readRecoverable(path: string, valid: (text: string) => boolean = isJson): string | undefined {
  for (const candidate of [`${path}.tmp`, path]) {
    try {
      const text = readFileSync(candidate, 'utf8');
      if (valid(text)) return text;
    } catch {
      // try the next copy
    }
  }
  return undefined;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Two folders overlap when one is the other or lies inside it, after following links
 * (junctions, symlinks) and ignoring case on Windows and macOS APFS.
 */
export function overlaps(a: string, b: string): boolean {
  const canon = (p: string) => {
    let real: string;
    try {
      real = realpathSync.native(p);
    } catch {
      real = resolve(p);
    }
    return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  };
  const inside = (outer: string, inner: string) => {
    const rel = relative(outer, inner);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  const x = canon(a);
  const y = canon(b);
  return inside(x, y) || inside(y, x);
}

function inGit(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return true;
    if (dirname(d) === d) return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
