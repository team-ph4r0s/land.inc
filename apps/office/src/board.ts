// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import {
  EXECUTOR_IDS,
  type Access,
  type AgentProfile,
  type BoardConfig,
  type ClientMessage,
  type Executor,
  type Task,
} from '@land/protocol';
import { conversations, exportConversationToMarkdown, isLive, messageHtml } from './conversations';
import { icon } from './icons';
import { renderContextBudgetGauge } from './mcp-menu';
import { store } from './store';
import { modelSelect, showModal, showToast, type ModelSelectController } from './ui-kit';
import {
  base,
  copyToClipboard,
  detectOs,
  DONATION_URL,
  downloadBlob,
  esc,
  formatBytes,
  formatDuration,
  formatTokens,
  osShortcutHint,
  PROVIDER_META,
  providerLabel,
  providerShort,
  randomId,
  safeHref,
  type ClientOs,
} from './utils';

const STATUS: Record<Task['status'], string> = {
  starting: 'запускается',
  running: 'в работе',
  cancelling: 'отменяется',
  done: 'готово',
  failed: 'ошибка',
  cancelled: 'отменена',
};

const SETUP_META: Record<Executor, { url: string; versionCmd: string }> = {
  claude: {
    url: 'https://code.claude.com/docs/en/setup',
    versionCmd: 'claude --version',
  },
  codex: {
    url: 'https://developers.openai.com/codex/cli',
    versionCmd: 'codex --version',
  },
  antigravity: {
    url: 'https://antigravity.google/docs/getting-started?tab=cli',
    versionCmd: 'agy --version',
  },
  gemini: {
    url: 'https://github.com/google-gemini/gemini-cli',
    versionCmd: 'gemini --version',
  },
  ollama: {
    url: 'https://ollama.com/download',
    versionCmd: 'ollama --version',
  },
  devin: {
    url: 'https://docs.devin.ai',
    versionCmd: 'devin --version',
  },
};

const ACCESS_HINT: Record<Executor, Record<Access, string>> = {
  claude: {
    read: 'Режим plan: правки и команды этим режимом не разрешаются. Песочницы файловой системы нет.',
    write: 'Режим acceptEdits: правки файлов принимаются без вопроса. Песочницы файловой системы нет.',
  },
  codex: {
    read: 'Песочница read-only: читает и отвечает, ничего не меняет.',
    write: 'Песочница workspace-write: правит файлы только в папке проекта.',
  },
  antigravity: {
    read: 'Режим plan: настройки и разрешения Antigravity продолжают действовать.',
    write: 'Режим accept-edits: правки могут выполняться без подтверждения.',
  },
  gemini: {
    read: 'Только чтение: модель отвечает по проекту без внесения правок.',
    write: 'Может править файлы в папке проекта в рамках разрешений Gemini CLI.',
  },
  ollama: {
    read: 'Локальная модель отвечает текстом без прямого доступа к файлам.',
    write: 'Правки применяются только если выбранная локальная модель поддерживает инструменты.',
  },
  devin: {
    read: 'Режим normal: чтение проекта и анализ без автоматических правок.',
    write: 'Режим accept-edits: правки файлов внутри папки проекта.',
  },
};

const OS_LABEL: Record<ClientOs, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

const OTHER_PROJECT = '__other__';
const SUPPORT_STORAGE_KEY = 'land.supportNoticeDismissed';
const SUPPORT_FIRST_MILESTONE = 10;
const SUPPORT_STEP = 25;
const LIVE_BUFFER_LIMIT = 20_000;
const LIVE_DISPLAY_LIMIT = 4_000;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_LEN = 400;
const COPY_FEEDBACK_MS = 1_800;
const DEFAULT_CONTEXT_MAX_CHARS = 400_000;
const SCROLL_STICK_THRESHOLD_PX = 60;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface ReplyState {
  taskId: string;
  draft: string;
  access: Access;
  error?: string;
  pending?: string;
}

function isExecutorId(value: string): value is Executor {
  return (EXECUTOR_IDS as readonly string[]).includes(value);
}

function supportMilestone(completedCount: number): number | null {
  if (!Number.isFinite(completedCount) || completedCount < SUPPORT_FIRST_MILESTONE) return null;
  return SUPPORT_FIRST_MILESTONE + Math.floor((completedCount - SUPPORT_FIRST_MILESTONE) / SUPPORT_STEP) * SUPPORT_STEP;
}

function readDismissedSupportMilestone(): number | 'forever' | null {
  try {
    const raw = localStorage.getItem(SUPPORT_STORAGE_KEY);
    if (!raw) return null;
    if (raw === 'forever') return 'forever';
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function saveDismissedSupport(value: number | 'forever'): void {
  try {
    localStorage.setItem(SUPPORT_STORAGE_KEY, String(value));
  } catch {
    // Storage may be unavailable in private browsing contexts.
  }
}

function pluralTasks(count: number): string {
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return 'задач';
  if (mod10 === 1) return 'задачу';
  if (mod10 >= 2 && mod10 <= 4) return 'задачи';
  return 'задач';
}

function formatTurnsCount(count: number): string {
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${count} ходов`;
  if (mod10 === 1) return `${count} ход`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} хода`;
  return `${count} ходов`;
}

function renderTurnUsageMeta(t: Task): string {
  const usage = t.usage;
  if (!usage) return '';
  const parts: string[] = [];
  if (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') {
    parts.push(`${formatTokens(usage.inputTokens)} → ${formatTokens(usage.outputTokens)} ток`);
  }
  const dur = formatDuration(usage.durationMs);
  if (dur) parts.push(dur);
  if (parts.length === 0) return '';
  return `<div class="usage-meta">${esc(parts.join(' · '))}</div>`;
}

function normalizeAttachmentInput(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * TaskBoardPanel manages task submission, conversation history, live rAF-batched streaming,
 * full-result loading, attachments, retry flow, OS-aware CLI setup, and rare support notices.
 */
export class TaskBoardPanel {
  private el: HTMLElement;
  private send: (m: ClientMessage) => boolean;
  private onShowAgent: (id: string) => void;
  private config?: BoardConfig;
  private tasks: Task[] = [];
  private form!: HTMLFormElement;
  private list!: HTMLElement;
  private error!: HTMLElement;
  private setupCard!: HTMLElement;
  private supportNotice!: HTMLElement;
  private known = new Set<string>();
  private pending?: { id: string; prompt: string };
  private folderRequest?: string;
  private folderPath?: string;
  private folderParent?: string;
  private initialized = false;
  private selected?: string;
  private composing = false;
  private browsing = true;
  private search = '';
  private convFilter: 'all' | 'active' | 'error' = 'all';
  private drafts = new Map<string, ReplyState>();
  private scrolls = new Map<string, number>();
  private messagesKey = '';
  private composerKey = '';
  private attachments: string[] = [];
  private modelCtrl!: ModelSelectController;
  private openDetails = new Set<string>();
  private reply?: ReplyState;

  private live = new Map<string, string>();
  private liveDirty = new Set<string>();
  private liveRafId: number | null = null;

  private fullLoading = new Set<string>();
  private fullErrors = new Map<string, string>();
  private copyTimers = new Map<HTMLButtonElement, number>();
  private unsubscribers: Array<() => void> = [];
  private destroyed = false;
  private lastScanRequestId?: string;
  private os: ClientOs = detectOs();

  constructor(el: HTMLElement, send: (m: ClientMessage) => boolean, onShowAgent: (id: string) => void) {
    this.el = el;
    this.send = send;
    this.onShowAgent = onShowAgent;
    this.build();

    this.unsubscribers.push(
      store.on('conversations', () => this.renderList()),
      store.on('settings', () => this.renderSupportNotice()),
      store.on('providers.scan', () => {
        this.handleProviderScanUpdate();
      }),
    );
  }

  /** Idempotently release store subscriptions, model selector, pending rAF, and feedback timers. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    this.unsubscribers = [];

    this.cancelLiveFlush();

    for (const timer of this.copyTimers.values()) {
      window.clearTimeout(timer);
    }
    this.copyTimers.clear();

    this.modelCtrl?.destroy();
  }

  openForAgent(id: string): void {
    this.selected = conversations(this.tasks, store.conversationsMeta).find((c) =>
      c.turns.some((t) => t.agentId === id),
    )?.id;
    this.reply = undefined;
    this.composing = false;
    this.browsing = false;
    this.renderList();
  }

  openForAgentProfile(agent: AgentProfile): void {
    this.composing = true;
    this.browsing = false;
    this.setSeg('executor', agent.executor);
    this.setSeg('access', agent.access);
    this.modelCtrl.setValue(agent.executor, agent.model, agent.effort);
    this.updateNotes();
    this.renderList();
    this.field<HTMLTextAreaElement>('prompt').focus();
  }

  setAgents(ids: Set<string>): void {
    this.known = ids;
    this.renderList();
  }

  setBoard(config: BoardConfig, tasks: Task[]): void {
    this.config = config;
    this.tasks = [...tasks];
    this.fillOptions();
    this.setRefreshBusy(false);
    this.renderList();
  }

  upsert(task: Task): void {
    const idx = this.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      this.tasks = this.tasks.map((item, i) => (i === idx ? task : item));
    } else {
      this.tasks = [task, ...this.tasks];
    }

    if (!isLive(task)) {
      this.live.delete(task.id);
      this.liveDirty.delete(task.id);
    }

    if (this.pending && task.prompt === this.pending.prompt) {
      this.selected = conversations(this.tasks, store.conversationsMeta).find((c) =>
        c.turns.some((t) => t.id === task.id),
      )?.id;
      this.composing = false;
      this.browsing = false;
    }
    this.renderList();
  }

  /** Batch live CLI output updates through requestAnimationFrame to avoid DOM thrashing. */
  streamChunk(taskId: string, chunk: string): void {
    if (!chunk) return;
    const task = this.tasks.find((item) => item.id === taskId);
    if (!task || !isLive(task)) return;
    const next = `${this.live.get(taskId) ?? ''}${chunk}`.slice(-LIVE_BUFFER_LIMIT);
    this.live.set(taskId, next);
    this.liveDirty.add(taskId);
    this.scheduleLiveFlush();
  }

  showError(message: string): void {
    this.error.textContent = message;
    this.error.hidden = false;
    this.setRefreshBusy(false);
  }

  submissionResult(id: string, error?: string): void {
    const saved = [...this.drafts].find(([, r]) => r.pending === id);
    if (this.reply?.pending === id || saved) {
      if (saved) {
        if (error) this.drafts.set(saved[0], { ...saved[1], pending: undefined, error });
        else this.drafts.delete(saved[0]);
      }
      if (this.reply?.pending === id) {
        this.reply = error ? { ...this.reply, pending: undefined, error } : undefined;
      }
      this.renderList();
      return;
    }

    if (this.pending?.id !== id) return;
    const prompt = this.field<HTMLTextAreaElement>('prompt');
    if (!error) {
      if (prompt.value.trim() === this.pending.prompt) prompt.value = '';
      this.attachments = [];
      this.renderAttachments();
    }
    this.pending = undefined;
    this.updateSelectionState();
    if (error) {
      this.showError(error);
      return;
    }
    if (this.composing) {
      this.composing = false;
      this.browsing = true;
    }
    this.renderList();
  }

  disconnected(): void {
    this.cancelLiveFlush();
    this.lastScanRequestId = undefined;
    const lost = 'Связь прервалась до подтверждения. Проверьте список задач перед повторной отправкой.';
    if (this.reply?.pending) this.submissionResult(this.reply.pending, lost);
    for (const r of [...this.drafts.values()]) {
      if (r.pending) this.submissionResult(r.pending, lost);
    }
    if (this.pending) this.submissionResult(this.pending.id, lost);
    if (this.folderRequest) {
      this.folderRequest = undefined;
      this.folderMessage('Нет связи с демоном');
    }
    if (this.fullLoading.size > 0) {
      for (const taskId of this.fullLoading) {
        this.fullErrors.set(taskId, 'Связь прервалась во время загрузки ответа');
      }
      this.fullLoading.clear();
      this.renderList();
    }
    this.setRefreshBusy(false);
    this.updateSetupCard();
  }

  foldersResult(result: { requestId: string; path?: string; parent?: string; folders?: string[]; error?: string }): void {
    if (result.requestId !== this.folderRequest) return;
    this.folderRequest = undefined;
    if (result.error || !result.path) {
      this.folderMessage(result.error ?? 'Не удалось открыть папку');
      return;
    }
    this.folderPath = result.path;
    this.folderParent = result.parent;
    this.form.querySelector<HTMLElement>('[data-folder-path]')!.textContent = result.path;
    this.form.querySelector<HTMLButtonElement>('[data-folder-up]')!.disabled = !result.parent;
    this.form.querySelector<HTMLButtonElement>('[data-folder-select]')!.disabled = false;
    const list = this.form.querySelector<HTMLElement>('[data-folder-list]')!;
    list.innerHTML = result.folders?.length
      ? result.folders
          .map((path) => `<button type="button" data-folder="${esc(path)}">${icon('folder', 14)} ${esc(base(path))}</button>`)
          .join('')
      : '<p class="note">Нет вложенных папок</p>';
  }

  get running(): number {
    return this.tasks.filter((t) => isLive(t)).length;
  }

  private scheduleLiveFlush(): void {
    if (this.destroyed || this.liveRafId !== null) return;
    this.liveRafId = window.requestAnimationFrame(() => {
      this.liveRafId = null;
      if (!this.destroyed) this.flushLiveOutput();
    });
  }

  private cancelLiveFlush(): void {
    if (this.liveRafId !== null) {
      window.cancelAnimationFrame(this.liveRafId);
      this.liveRafId = null;
    }
    this.liveDirty.clear();
  }

  private flushLiveOutput(): void {
    const dirtyIds = [...this.liveDirty];
    this.liveDirty.clear();
    if (dirtyIds.length === 0) return;

    const messages = this.list.querySelector<HTMLElement>('.messages');
    if (!messages || this.browsing || this.composing) return;

    const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < SCROLL_STICK_THRESHOLD_PX;
    let needsFullRender = false;
    let updatedDom = false;

    for (const taskId of dirtyIds) {
      const task = this.tasks.find((item) => item.id === taskId);
      if (!task || !isLive(task)) continue;
      const text = this.live.get(taskId);
      if (!text) continue;

      const pre = messages.querySelector<HTMLElement>(`pre[data-live-pre="${CSS.escape(taskId)}"]`);
      if (pre) {
        pre.textContent = text.slice(-LIVE_DISPLAY_LIMIT);
        updatedDom = true;
      } else if (messages.querySelector(`[data-turn="${CSS.escape(taskId)}"]`)) {
        needsFullRender = true;
      }
    }

    if (needsFullRender) {
      this.renderList();
      return;
    }
    if (updatedDom && nearBottom) {
      messages.scrollTop = messages.scrollHeight;
    }
  }

  private setRefreshBusy(busy: boolean): void {
    const refresh = this.form.querySelector<HTMLButtonElement>('[data-refresh]');
    if (!refresh) return;
    refresh.disabled = busy;
    refresh.textContent = busy ? 'Проверяем...' : 'Проверить доступность';
  }

  private build(): void {
    const executorButtons = EXECUTOR_IDS.map(
      (ex) => `<button type="button" data-value="${esc(ex)}">${esc(providerShort(ex))}</button>`,
    ).join('');

    this.el.innerHTML = `
      <div class="board-toolbar">
        <button type="button" data-browse aria-pressed="true">${icon('chat', 14)} Разговоры</button>
        <button type="button" data-new aria-pressed="false">${icon('plus', 14)} Новая задача</button>
      </div>
      <input class="conversation-search" type="search" placeholder="Найти разговор..." aria-label="Поиск разговоров" />
      <div class="conv-filter-bar" role="group" aria-label="Фильтр разговоров">
        <button type="button" data-conv-filter="all" aria-pressed="true">Все</button>
        <button type="button" data-conv-filter="active" aria-pressed="false">Активные</button>
        <button type="button" data-conv-filter="error" aria-pressed="false">С ошибкой</button>
      </div>
      <form class="task-form">
        <label>Проект
          <select name="project"></select>
        </label>
        <input name="customPath" placeholder="Путь к папке проекта" aria-label="Путь к папке проекта" hidden />
        <button type="button" data-folder-open>${icon('folder', 14)} Обзор папок</button>
        <div class="folder-browser" hidden>
          <div class="folder-browser-head">
            <button type="button" data-folder-up>На уровень выше</button>
            <button type="button" data-folder-close>${icon('close', 14)} Закрыть</button>
          </div>
          <p class="note" data-folder-path></p>
          <div class="folder-list" data-folder-list></div>
          <button type="button" data-folder-select disabled>Выбрать эту папку</button>
        </div>
        <div class="field"><span data-executor-label>Кому</span>
          <div class="seg" data-name="executor" role="group" aria-label="Исполнитель">${executorButtons}</div>
        </div>
        <p class="note" data-note="executor" hidden></p>
        <div class="setup-card" data-setup-card hidden></div>
        <details class="cli-setup">
          <summary>Агенты: доступность и установка</summary>
          <div data-cli-status></div>
          <p class="note">После установки или входа нажмите «Проверить доступность». Если менялся PATH, перезапустите офис из нового терминала.</p>
          <button type="button" data-refresh>Проверить доступность</button>
        </details>
        <div class="constructor-field" id="board-model-mount"></div>
        <div class="field">Доступ
          <div class="seg" data-name="access" role="group" aria-label="Режим доступа">
            <button type="button" data-value="read">Только чтение</button>
            <button type="button" data-value="write">Может править</button>
          </div>
        </div>
        <p class="note" data-note="access"></p>
        <p class="note warn" data-note="git" hidden></p>
        <div class="field">
          <label for="board-attachment-input">Вложения проекта (необязательно)</label>
          <div class="row">
            <input id="board-attachment-input" name="attachmentInput" type="text" placeholder="src/index.ts, README.md" maxlength="${MAX_ATTACHMENT_LEN}" />
            <button type="button" class="btn small" data-attach-add>${icon('paperclip', 14)} Добавить</button>
          </div>
          <div class="chips-row" data-attachments-list aria-label="Прикреплённые файлы"></div>
        </div>
        <label>Задача
          <textarea name="prompt" rows="5" placeholder="Опишите задачу. Например: найди причину сбоя сборки и предложи исправление"></textarea>
        </label>
        <p class="note warn" data-selection-issue role="status" hidden></p>
        <p class="error" role="alert" hidden></p>
        <button type="submit" class="primary">${icon('send', 14)} Отправить задачу</button>
      </form>
      <div class="tasks">
        <div class="conversation-list" aria-label="Разговоры"></div>
        <section class="conversation">
          <div class="conversation-head"></div>
          <div class="messages" tabindex="0" aria-label="История разговора"></div>
          <div class="composer"></div>
        </section>
      </div>
      <div class="support-notice" data-support-notice hidden></div>
    `;

    this.form = this.el.querySelector('form')!;
    this.list = this.el.querySelector('.tasks')!;
    this.error = this.el.querySelector('.error')!;
    this.setupCard = this.form.querySelector('[data-setup-card]')!;
    this.supportNotice = this.el.querySelector('[data-support-notice]')!;

    const modelMount = this.form.querySelector<HTMLElement>('#board-model-mount')!;
    this.modelCtrl = modelSelect({
      container: modelMount,
      send: this.send,
      showUnified: true,
      showEffort: true,
      initialExecutor: 'codex',
      initialModel: '',
      initialEffort: '',
      onChange: (val) => {
        this.setSeg('executor', val.executor);
        this.updateNotes();
      },
      onExecutorChange: (ex) => {
        this.setSeg('executor', ex);
        this.updateNotes();
      },
    });

    this.setSeg('executor', 'codex');
    this.setSeg('access', 'read');
    this.bindFormEvents();
    this.bindListEvents();
    this.renderSupportNotice();
  }

  private bindFormEvents(): void {
    this.el.querySelector('[data-new]')!.addEventListener('click', () => {
      this.composing = !this.composing;
      this.renderList();
      if (this.composing) this.field<HTMLTextAreaElement>('prompt').focus();
    });

    this.el.querySelector('[data-browse]')!.addEventListener('click', () => {
      this.browsing = !this.browsing;
      this.composing = false;
      this.renderList();
    });

    this.el.querySelector<HTMLInputElement>('.conversation-search')!.addEventListener('input', (e) => {
      this.search = (e.target as HTMLInputElement).value.toLocaleLowerCase();
      this.renderList();
    });

    this.el.querySelector('.conv-filter-bar')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-conv-filter]');
      if (!btn) return;
      const value = btn.dataset.convFilter;
      if (value !== 'all' && value !== 'active' && value !== 'error') return;
      this.convFilter = value;
      this.renderList();
    });

    this.form.querySelectorAll<HTMLElement>('.seg').forEach((seg) =>
      seg.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-value]');
        if (!btn || btn.disabled) return;
        const name = seg.dataset.name!;
        const value = btn.dataset.value!;
        this.setSeg(name, value);
        if (name === 'executor' && isExecutorId(value)) {
          this.modelCtrl.setFilterExecutor(value);
        }
        this.updateNotes();
      }),
    );

    this.field<HTMLSelectElement>('project').addEventListener('change', () => {
      this.field<HTMLInputElement>('customPath').hidden = this.field<HTMLSelectElement>('project').value !== OTHER_PROJECT;
      this.updateNotes();
    });

    this.form.querySelector('[data-folder-open]')!.addEventListener('click', () => {
      this.form.querySelector<HTMLElement>('.folder-browser')!.hidden = false;
      const selected = this.field<HTMLSelectElement>('project').value;
      const target =
        selected === OTHER_PROJECT ? this.field<HTMLInputElement>('customPath').value.trim() || undefined : selected || undefined;
      this.browse(target);
    });

    this.form.querySelector('[data-folder-close]')!.addEventListener('click', () => {
      this.form.querySelector<HTMLElement>('.folder-browser')!.hidden = true;
      this.folderRequest = undefined;
    });

    this.form.querySelector('[data-folder-up]')!.addEventListener('click', () => {
      if (this.folderParent) this.browse(this.folderParent);
    });

    this.form.querySelector('[data-folder-list]')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-folder]');
      if (btn?.dataset.folder) this.browse(btn.dataset.folder);
    });

    this.form.querySelector('[data-folder-select]')!.addEventListener('click', () => {
      if (!this.folderPath) return;
      this.ensureProjectOption(this.folderPath);
      this.field<HTMLSelectElement>('project').value = this.folderPath;
      this.field<HTMLInputElement>('customPath').hidden = true;
      this.form.querySelector<HTMLElement>('.folder-browser')!.hidden = true;
      this.updateNotes();
    });

    this.form.querySelector('[data-attach-add]')!.addEventListener('click', () => this.addAttachmentsFromInput());

    this.field<HTMLInputElement>('attachmentInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.addAttachmentsFromInput();
      }
    });

    this.form.querySelector('[data-attachments-list]')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-attach-remove]');
      if (!btn) return;
      const index = Number.parseInt(btn.dataset.attachRemove ?? '', 10);
      if (Number.isInteger(index) && index >= 0 && index < this.attachments.length) {
        this.attachments = this.attachments.filter((_, i) => i !== index);
        this.renderAttachments();
      }
    });

    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submit();
    });

    this.form.querySelector('[data-refresh]')!.addEventListener('click', () => {
      this.setRefreshBusy(true);
      this.send({ type: 'board.refresh' });
    });

    this.setupCard.addEventListener('click', (e) => {
      const scanBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-scan-cli]');
      if (scanBtn) this.triggerProviderScan();
    });

    this.supportNotice.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const dismissForeverBtn = target.closest<HTMLButtonElement>('[data-act="dismiss-support-forever"]');
      if (dismissForeverBtn) {
        saveDismissedSupport('forever');
        this.supportNotice.hidden = true;
        return;
      }
      const dismissBtn = target.closest<HTMLButtonElement>('[data-act="dismiss-support"]');
      if (!dismissBtn) return;
      const count = store.settings.general.completedTasksCount ?? 0;
      const milestone = supportMilestone(count);
      if (milestone !== null) {
        saveDismissedSupport(milestone);
      }
      this.supportNotice.hidden = true;
    });

    this.el.addEventListener(
      'toggle',
      (e) => {
        const d = e.target as HTMLDetailsElement;
        const key = d.dataset.setup || d.dataset.key;
        if (!key) return;
        if (d.open) this.openDetails.add(key);
        else this.openDetails.delete(key);
      },
      true,
    );
  }

  private bindListEvents(): void {
    const messages = this.list.querySelector<HTMLElement>('.messages')!;
    messages.addEventListener(
      'scroll',
      () => {
        if (this.selected) this.scrolls.set(this.selected, messages.scrollTop);
      },
      { passive: true },
    );

    this.list.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;

      const copyCodeBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
      if (copyCodeBtn) {
        this.handleCodeCopy(copyCodeBtn);
        return;
      }

      const btn = target.closest<HTMLButtonElement>('button[data-act]');
      if (!btn) return;
      this.handleListAction(btn);
    });

    this.list.addEventListener('input', (e) => {
      const area = e.target as HTMLTextAreaElement;
      if (this.reply && area.matches('.reply textarea')) {
        this.reply = { ...this.reply, draft: area.value };
        if (this.selected) this.drafts.set(this.selected, this.reply);
      }
    });

    this.list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && (e.target as HTMLElement).matches('.reply textarea')) {
        this.sendReply();
      }
    });
  }

  private applyCopyFeedback(btn: HTMLButtonElement): void {
    const existingTimer = this.copyTimers.get(btn);
    if (existingTimer !== undefined) window.clearTimeout(existingTimer);
    btn.innerHTML = `${icon('check', 14)} Скопировано`;
    const timer = window.setTimeout(() => {
      this.copyTimers.delete(btn);
      btn.innerHTML = `${icon('copy', 14)} Копировать`;
    }, COPY_FEEDBACK_MS);
    this.copyTimers.set(btn, timer);
  }

  private handleCodeCopy(btn: HTMLButtonElement): void {
    const block = btn.closest('.code-block');
    const codeEl = block?.querySelector('pre code') ?? btn.parentElement?.nextElementSibling?.querySelector('code');
    const text = codeEl?.textContent ?? '';
    if (!text) return;

    void copyToClipboard(text).then((ok) => {
      if (this.destroyed) return;
      if (!ok) {
        showToast('Не удалось скопировать код', 'warn');
        return;
      }
      this.applyCopyFeedback(btn);
    });
  }

  private handleListAction(btn: HTMLButtonElement): void {
    const act = btn.dataset.act;
    const id = btn.dataset.id ?? '';

    switch (act) {
      case 'thread':
        this.selected = id;
        this.reply = undefined;
        this.browsing = false;
        this.messagesKey = '';
        this.composerKey = '';
        this.renderList();
        return;
      case 'pin-conv': {
        const currentMeta = store.conversationsMeta.find((m) => m.id === id);
        this.send({
          type: 'conversation.meta',
          meta: { id, title: currentMeta?.title, pinned: !(currentMeta?.pinned ?? false) },
        });
        return;
      }
      case 'rename-conv':
        this.promptRenameConversation(id);
        return;
      case 'export-md': {
        const group = conversations(this.tasks, store.conversationsMeta).find((c) => c.id === id);
        if (group) {
          const md = exportConversationToMarkdown(group);
          downloadBlob(md, `conversation-${id.slice(0, 8)}.md`, 'text/markdown;charset=utf-8');
        }
        return;
      }
      case 'copy':
        this.copyTaskResult(btn, id);
        return;
      case 'download': {
        const task = this.tasks.find((t) => t.id === id);
        const text = task ? this.taskResultText(task) : undefined;
        if (task && text) {
          downloadBlob(text, `${base(task.cwd)}-${task.id}.md`, 'text/markdown;charset=utf-8');
        }
        return;
      }
      case 'save':
        this.promptSaveArtifact(id);
        return;
      case 'load-full':
        this.loadFullResult(id);
        return;
      case 'retry':
        this.openRetryForm(id);
        return;
      case 'cancel':
        this.send({ type: 'task.cancel', id });
        return;
      case 'bottom': {
        const messages = this.list.querySelector<HTMLElement>('.messages')!;
        messages.scrollTop = messages.scrollHeight;
        return;
      }
      case 'show':
        this.onShowAgent(id);
        return;
      case 'reply': {
        if (this.reply?.pending) return;
        const task = this.tasks.find((t) => t.id === id);
        this.reply = {
          taskId: id,
          draft: this.reply?.draft ?? '',
          access: this.reply?.access ?? task?.access ?? 'read',
        };
        this.composerKey = '';
        this.renderList();
        this.list.querySelector<HTMLTextAreaElement>('.reply textarea')?.focus();
        return;
      }
      case 'reply-access':
        if (this.reply && (btn.dataset.value === 'read' || btn.dataset.value === 'write')) {
          this.reply = { ...this.reply, access: btn.dataset.value };
          this.renderList();
        }
        return;
      case 'reply-send':
        this.sendReply();
        return;
    }
  }

  private taskResultText(task: Task): string | undefined {
    return store.cachedResult(task.id) ?? task.result ?? task.resultPreview;
  }

  private copyTaskResult(btn: HTMLButtonElement, taskId: string): void {
    const task = this.tasks.find((t) => t.id === taskId);
    const text = task ? this.taskResultText(task) : undefined;
    if (!text) return;

    void copyToClipboard(text).then((ok) => {
      if (this.destroyed) return;
      if (!ok) {
        showToast('Выделите текст для копирования', 'warn');
        return;
      }
      this.applyCopyFeedback(btn);
    });
  }

  private loadFullResult(taskId: string): void {
    if (!taskId || this.fullLoading.has(taskId)) return;
    const requestId = randomId('result');
    this.fullErrors.delete(taskId);
    this.fullLoading.add(taskId);
    this.renderList();

    const ok = this.send({ type: 'task.result.get', requestId, taskId });
    if (!ok) {
      this.fullLoading.delete(taskId);
      this.fullErrors.set(taskId, 'Нет связи с демоном');
      this.renderList();
      return;
    }

    void store.expectTaskResult(requestId).then((res) => {
      this.fullLoading.delete(taskId);
      if (!res.ok) {
        this.fullErrors.set(taskId, res.error ?? 'Не удалось загрузить полный ответ');
      } else {
        this.fullErrors.delete(taskId);
      }
      this.renderList();
    });
  }

  private openRetryForm(taskId: string): void {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return;
    this.error.hidden = true;
    this.composing = true;
    this.browsing = false;
    this.ensureProjectOption(task.cwd);
    this.field<HTMLSelectElement>('project').value = task.cwd;
    this.field<HTMLInputElement>('customPath').hidden = true;
    this.setSeg('executor', task.executor);
    this.setSeg('access', task.access);
    this.modelCtrl.setValue(task.executor, task.model, task.effort);
    this.field<HTMLTextAreaElement>('prompt').value = task.prompt;
    this.updateNotes();
    this.renderList();
    this.field<HTMLTextAreaElement>('prompt').focus();
  }

  private promptRenameConversation(id: string): void {
    const currentMeta = store.conversationsMeta.find((m) => m.id === id);
    const content = document.createElement('div');
    content.innerHTML = `<label class="constructor-field"><span>Новое название разговора</span><input type="text" data-conv-title maxlength="120" value="${esc(currentMeta?.title ?? '')}" /></label>`;
    showModal({
      title: 'Переименовать разговор',
      content,
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        {
          label: 'Сохранить',
          kind: 'primary',
          onClick: (m) => {
            const title = content.querySelector<HTMLInputElement>('[data-conv-title]')!.value.trim();
            this.send({
              type: 'conversation.meta',
              meta: { id, title: title || undefined, pinned: currentMeta?.pinned },
            });
            m.close();
          },
        },
      ],
    });
  }

  private promptSaveArtifact(taskId: string): void {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const content = document.createElement('div');
    content.innerHTML = `<label class="constructor-field"><span>Путь внутри проекта «${esc(base(task.cwd))}»</span><input type="text" data-artifact-path maxlength="400" value="artifacts/result.md" /></label><p class="note">Файл будет перезаписан, если уже существует. Путь за пределы папки проекта не допускается.</p>`;
    showModal({
      title: 'Сохранить ответ в проект',
      content,
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        {
          label: 'Сохранить',
          kind: 'primary',
          onClick: (m) => {
            const path = content.querySelector<HTMLInputElement>('[data-artifact-path]')!.value.trim();
            if (!path) {
              showToast('Укажите путь', 'warn');
              return;
            }
            const requestId = randomId('artifact');
            const answer = store.expectAck(requestId);
            this.send({ type: 'artifact.save', taskId, path, format: path.endsWith('.txt') ? 'txt' : 'md', requestId });
            void answer.then((result) => {
              if (!result.ok) {
                showToast(result.message ?? 'Не удалось сохранить', 'bad', 6000);
                return;
              }
              showToast(result.message ?? 'Сохранено', 'ok');
              m.close();
            });
          },
        },
      ],
    });
  }

  private addAttachmentsFromInput(): void {
    const input = this.field<HTMLInputElement>('attachmentInput');
    const items = normalizeAttachmentInput(input.value);
    if (items.length === 0) return;

    const next = [...this.attachments];
    let skipped = false;
    for (const item of items) {
      if (CONTROL_CHAR_RE.test(item) || item.length > MAX_ATTACHMENT_LEN) {
        skipped = true;
        continue;
      }
      if (next.includes(item)) continue;
      if (next.length >= MAX_ATTACHMENTS) {
        showToast(`Можно прикрепить не более ${MAX_ATTACHMENTS} файлов`, 'warn');
        break;
      }
      next.push(item);
    }

    if (skipped) {
      showToast('Некоторые пути вложений пропущены из-за недопустимого формата', 'warn');
    }
    this.attachments = next;
    input.value = '';
    this.renderAttachments();
  }

  private renderAttachments(): void {
    const container = this.form.querySelector<HTMLElement>('[data-attachments-list]')!;
    if (this.attachments.length === 0) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = this.attachments
      .map(
        (path, idx) =>
          `<span class="badge default" title="${esc(path)}">${icon('paperclip', 12)} ${esc(path)} <button type="button" class="link" data-attach-remove="${idx}" aria-label="Убрать вложение ${esc(path)}">${icon('close', 12)}</button></span>`,
      )
      .join('');
  }

  private ensureProjectOption(path: string): void {
    const project = this.field<HTMLSelectElement>('project');
    const exists = [...project.options].some((o) => o.value === path);
    if (exists) return;
    const opt = new Option(`${base(path)} (${path})`, path);
    const otherOpt = [...project.options].find((o) => o.value === OTHER_PROJECT);
    if (otherOpt) project.insertBefore(opt, otherOpt);
    else project.appendChild(opt);
  }

  private folderMessage(message: string): void {
    this.form.querySelector<HTMLElement>('[data-folder-list]')!.textContent = message;
  }

  private browse(path?: string): void {
    this.folderPath = undefined;
    this.folderParent = undefined;
    this.form.querySelector<HTMLButtonElement>('[data-folder-select]')!.disabled = true;
    this.form.querySelector<HTMLButtonElement>('[data-folder-up]')!.disabled = true;
    const requestId = randomId('folders');
    if (!this.send({ type: 'folders.list', requestId, path })) {
      this.folderMessage('Нет связи с демоном');
      return;
    }
    this.folderRequest = requestId;
    this.folderMessage('Загрузка...');
  }

  private triggerProviderScan(): void {
    if (store.scanning) return;
    const requestId = randomId('scan');
    this.lastScanRequestId = requestId;
    store.scanning = true;
    store.emit('providers.scan');

    const ok = this.send({ type: 'providers.scan', apply: true, requestId });
    if (!ok) {
      store.scanning = false;
      this.lastScanRequestId = undefined;
      store.emit('providers.scan');
      showToast('Нет связи с демоном', 'bad');
    }
  }

  private handleProviderScanUpdate(): void {
    this.updateSetupCard();
    if (!store.scanning && this.lastScanRequestId && store.providerScan) {
      this.lastScanRequestId = undefined;
      const found = store.providerScan.candidates.length;
      const applied = store.providerScan.applied.length;
      if (applied > 0) {
        showToast(`Найдено CLI: ${found}, применено путей: ${applied}`, 'ok');
      } else if (found > 0) {
        showToast(`Найдено CLI: ${found}`, 'info');
      } else {
        showToast('Установленные CLI на диске не найдены', 'warn');
      }
      this.send({ type: 'board.refresh' });
    }
  }

  private sendReply(): void {
    const r = this.reply;
    if (!r || r.pending) return;
    const prompt = r.draft.trim();
    if (!prompt) {
      this.reply = { ...r, error: 'Напишите, что ответить агенту' };
      this.renderList();
      return;
    }
    const requestId = randomId('reply');
    if (!this.send({ type: 'task.reply', taskId: r.taskId, prompt, access: r.access, requestId })) {
      this.reply = { ...r, error: 'Нет связи с демоном' };
      this.renderList();
      return;
    }
    this.reply = { ...r, pending: requestId, error: undefined };
    if (this.selected) this.drafts.set(this.selected, this.reply);
    this.renderList();
  }

  private replyForm(t: Task): string {
    const r = this.reply!;
    const seg = (value: Access, label: string) =>
      `<button type="button" data-act="reply-access" data-value="${value}" aria-pressed="${r.access === value ? 'true' : 'false'}" ${r.pending ? 'disabled' : ''} class="${r.access === value ? 'on' : ''}">${label}</button>`;
    return `<div class="reply">
      <textarea rows="3" aria-label="Ответ или уточнение задачи" placeholder="Ответ агенту (он продолжит разговор и помнит задачу). ${esc(osShortcutHint('Enter'))} для отправки" ${r.pending ? 'disabled' : ''}>${esc(r.draft)}</textarea>
      <div class="seg" role="group" aria-label="Режим доступа для ответа">${seg('read', 'Только чтение')}${seg('write', 'Может править')}</div>
      ${r.error ? `<p class="error" role="alert">${esc(r.error)}</p>` : ''}
      <div class="task-actions"><button type="button" data-act="reply-send" ${r.pending ? 'disabled' : ''}>${
        r.pending ? 'Отправляется...' : `${icon('send', 14)} Отправить (${esc(providerShort(t.executor))})`
      }</button></div>
    </div>`;
  }

  private field<T extends HTMLElement>(name: string): T {
    return this.form.querySelector<T>(`[name="${name}"]`)!;
  }

  private seg(name: string): string {
    return this.form.querySelector<HTMLElement>(`.seg[data-name="${name}"] button.on`)?.dataset.value ?? '';
  }

  private setSeg(name: string, value: string): void {
    this.form
      .querySelectorAll<HTMLButtonElement>(`.seg[data-name="${name}"] button`)
      .forEach((b) => {
        const active = b.dataset.value === value;
        b.classList.toggle('on', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
  }

  private fillOptions(): void {
    const c = this.config;
    if (!c) return;
    const project = this.field<HTMLSelectElement>('project');
    const current = project.value;
    project.innerHTML =
      c.projects.map((p) => `<option value="${esc(p)}" title="${esc(p)}">${esc(base(p))} (${esc(p)})</option>`).join('') +
      `<option value="${OTHER_PROJECT}">Другая папка...</option>`;
    if (current && [...project.options].some((o) => o.value === current)) project.value = current;
    this.field<HTMLInputElement>('customPath').hidden = project.value !== OTHER_PROJECT;

    for (const ex of EXECUTOR_IDS) {
      const btn = this.form.querySelector<HTMLButtonElement>(`.seg[data-name="executor"] button[data-value="${ex}"]`);
      if (btn) {
        btn.disabled = false;
        btn.title = c.executors[ex]?.note ?? providerLabel(ex);
      }
    }

    if (!this.initialized) {
      const available = EXECUTOR_IDS.find((ex) => c.executors[ex]?.available && c.executors[ex].models.length > 0);
      if (available) {
        this.setSeg('executor', available);
        this.modelCtrl.setValue(available, c.executors[available].models[0]?.id ?? '');
      }
      this.initialized = true;
    }

    this.modelCtrl.updateCatalog();
    this.renderSetupDetails();
    this.updateNotes();
  }

  private renderSetupDetails(): void {
    const container = this.form.querySelector<HTMLElement>('[data-cli-status]')!;
    container.innerHTML = EXECUTOR_IDS.map((ex) => {
      const status = this.config?.executors[ex];
      const ready = Boolean(status?.available && status.models.length > 0);
      const meta = SETUP_META[ex];
      const installHint = PROVIDER_META[ex].installHint[this.os];
      const safeUrl = safeHref(meta.url);
      const isOpen = this.openDetails.has(ex);
      return `<details data-setup="${esc(ex)}" ${isOpen ? 'open' : ''}>
        <summary>${esc(providerLabel(ex))} (${ready ? 'доступен' : 'недоступен'})</summary>
        ${status?.note ? `<p class="note">${esc(status.note)}</p>` : ''}
        <p class="note">Установка для ${esc(OS_LABEL[this.os])}:</p>
        <pre>${esc(installHint)}</pre>
        <p class="note">Проверка версии: <code>${esc(meta.versionCmd)}</code></p>
        ${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Официальная инструкция (${esc(providerLabel(ex))})</a>` : ''}
      </details>`;
    }).join('');
  }

  private updateSetupCard(): void {
    if (!this.config) {
      this.setupCard.hidden = true;
      return;
    }
    const anyAvailable = EXECUTOR_IDS.some((ex) => this.config?.executors[ex]?.available);
    const curExecutor = this.modelCtrl.getValue().executor;
    const selectedAvailable = Boolean(this.config.executors[curExecutor]?.available);

    if (anyAvailable && selectedAvailable) {
      this.setupCard.hidden = true;
      this.setupCard.innerHTML = '';
      return;
    }

    const hint = PROVIDER_META[curExecutor].installHint[this.os];
    const safeUrl = safeHref(SETUP_META[curExecutor].url);
    const heading = anyAvailable
      ? `${providerLabel(curExecutor)} не найден на компьютере`
      : 'Ни один CLI провайдера не найден';
    const scanLabel = store.scanning ? 'Ищем CLI...' : 'Найти CLI на диске';

    this.setupCard.hidden = false;
    this.setupCard.innerHTML = `
      <div class="onboarding-card">
        <div class="note"><strong>${icon('warn', 14)} ${esc(heading)}</strong></div>
        <p class="note">Инструкция для ${esc(OS_LABEL[this.os])}: ${esc(hint)}</p>
        <div class="row">
          <button type="button" class="btn small" data-scan-cli ${store.scanning ? 'disabled' : ''}>${icon('search', 14)} ${esc(scanLabel)}</button>
          ${safeUrl ? `<a class="btn small" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Документация</a>` : ''}
        </div>
      </div>
    `;
  }

  private selectionIssue(): string | undefined {
    if (!this.config) return 'Проверяем доступность агентов...';
    const ex = this.modelCtrl.getValue().executor;
    if (!this.config.executors[ex]?.available) {
      return `${providerLabel(ex)} недоступен. Выберите другого провайдера или выполните поиск CLI.`;
    }
    return undefined;
  }

  private updateSelectionState(): void {
    const issue = this.selectionIssue();
    const note = this.form.querySelector<HTMLElement>('[data-selection-issue]')!;
    note.textContent = issue ?? '';
    note.hidden = !issue;
    const submit = this.form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = Boolean(this.pending) || Boolean(issue);
    submit.innerHTML = this.pending ? 'Отправляется...' : `${icon('send', 14)} Отправить задачу`;
    this.updateSetupCard();
  }

  private updateNotes(): void {
    const rawEx = this.seg('executor');
    const ex: Executor = isExecutorId(rawEx) ? rawEx : 'codex';
    const note = this.form.querySelector<HTMLElement>('[data-note="executor"]')!;
    const text = this.config?.executors[ex]?.note;
    note.textContent = text ?? '';
    note.hidden = !text;

    const access = this.seg('access') === 'write' ? 'write' : 'read';
    this.form.querySelector<HTMLElement>('[data-note="access"]')!.textContent = ACCESS_HINT[ex][access];

    const project = this.field<HTMLSelectElement>('project').value;
    const git = this.form.querySelector<HTMLElement>('[data-note="git"]')!;
    if (access === 'write' && project === OTHER_PROJECT) {
      git.textContent =
        'Для этой папки наличие Git не проверено. Без Git изменения сложнее просмотреть и откатить; в карточке задачи появится отметка «вне Git».';
      git.hidden = false;
    } else if (access === 'write' && this.config?.outsideGit.includes(project)) {
      git.textContent = 'Папка не в Git-репозитории: изменения будет сложнее просмотреть и откатить.';
      git.hidden = false;
    } else {
      git.hidden = true;
    }

    this.updateSelectionState();
  }

  private submit(): void {
    this.error.hidden = true;
    const project = this.field<HTMLSelectElement>('project').value;
    const cwd = project === OTHER_PROJECT ? this.field<HTMLInputElement>('customPath').value.trim() : project;
    const prompt = this.field<HTMLTextAreaElement>('prompt').value.trim();
    if (!cwd) {
      this.showError('Выберите папку проекта');
      return;
    }
    if (!prompt) {
      this.showError('Опишите задачу');
      return;
    }
    const issue = this.selectionIssue();
    if (issue) {
      this.showError(issue);
      return;
    }
    if (this.pending) return;

    const curModel = this.modelCtrl.getValue();
    const requestId = randomId('task');
    const access: Access = this.seg('access') === 'write' ? 'write' : 'read';
    const attachments = this.attachments.length > 0 ? [...this.attachments] : undefined;

    const ok = this.send({
      type: 'task.create',
      requestId,
      task: {
        prompt,
        cwd,
        executor: curModel.executor,
        model: curModel.model,
        effort: curModel.effort,
        access,
        ...(attachments ? { attachments } : {}),
      },
    });

    if (!ok) {
      this.showError('Нет связи с демоном');
      return;
    }
    this.pending = { id: requestId, prompt };
    this.updateSelectionState();
  }

  private liveOutputHtml(t: Task): string {
    if (!isLive(t)) {
      this.live.delete(t.id);
      return '';
    }
    const text = this.live.get(t.id);
    if (!text) return '';
    const key = `live:${t.id}`;
    return `<details class="live-output" data-key="${esc(key)}" ${this.openDetails.has(key) ? 'open' : ''}><summary>Вывод CLI</summary><pre class="task-result" data-live-pre="${esc(t.id)}">${esc(text.slice(-LIVE_DISPLAY_LIMIT))}</pre></details>`;
  }

  private renderTurnResult(t: Task): string {
    const cachedFull = store.cachedResult(t.id);
    const displayText = cachedFull ?? t.result ?? t.resultPreview;
    const statusLine =
      isLive(t) && t.streamStatus
        ? `<div class="note stream-status" data-stream-status="${esc(t.id)}">${esc(t.streamStatus)}</div>`
        : '';

    const body = displayText
      ? messageHtml(displayText)
      : isLive(t)
        ? 'Агент работает...'
        : 'Ответ отсутствует';

    let truncateBlock = '';
    if (!isLive(t) && t.resultTruncated && cachedFull === undefined) {
      const loading = this.fullLoading.has(t.id);
      const err = this.fullErrors.get(t.id);
      const sizeHint =
        typeof t.resultSize === 'number' && Number.isFinite(t.resultSize) && t.resultSize > 0
          ? ` (полный размер: ${formatBytes(t.resultSize)})`
          : '';
      truncateBlock = `
        <div class="truncated-notice">
          <p class="note">Ответ показан не полностью${esc(sizeHint)}.</p>
          <button type="button" class="btn small" data-act="load-full" data-id="${esc(t.id)}" ${loading ? 'disabled' : ''}>${
            loading ? 'Загрузка...' : 'Показать полный ответ'
          }</button>
          ${err ? `<p class="error">${esc(err)}</p>` : ''}
        </div>
      `;
    }

    return `${statusLine}${body}${truncateBlock}${this.liveOutputHtml(t)}`;
  }

  private renderTurnActions(t: Task, hasActive: boolean): string {
    const hasResult = Boolean(this.taskResultText(t));
    const parts: string[] = [];

    if (hasResult && !isLive(t)) {
      parts.push(`<button type="button" data-act="copy" data-id="${esc(t.id)}">${icon('copy', 14)} Копировать</button>`);
      parts.push(`<button type="button" data-act="download" data-id="${esc(t.id)}">${icon('download', 14)} Скачать .md</button>`);
      parts.push(`<button type="button" data-act="save" data-id="${esc(t.id)}">Сохранить в проект</button>`);
    }
    if (t.agentId && this.known.has(t.agentId)) {
      parts.push(`<button type="button" data-act="show" data-id="${esc(t.agentId)}">В офисе</button>`);
    }
    if (t.status === 'failed' || t.status === 'cancelled') {
      parts.push(`<button type="button" data-act="retry" data-id="${esc(t.id)}">${icon('retry', 14)} Повторить</button>`);
    }
    if (isLive(t)) {
      parts.push(`<button type="button" data-act="cancel" data-id="${esc(t.id)}">${icon('stop', 14)} Отменить</button>`);
    } else if (t.agentId && !hasActive && !t.orphans) {
      parts.push(`<button type="button" data-act="reply" data-id="${esc(t.id)}">Ответить на этот ход</button>`);
    }

    return parts.join('');
  }

  private renderSupportNotice(): void {
    const count = store.settings.general.completedTasksCount ?? 0;
    const milestone = supportMilestone(count);
    const dismissed = readDismissedSupportMilestone();

    if (milestone === null || dismissed === 'forever' || (typeof dismissed === 'number' && dismissed >= milestone)) {
      this.supportNotice.hidden = true;
      return;
    }

    const donationHref = safeHref(DONATION_URL);
    const supportBody = donationHref
      ? `Вы выполнили ${esc(String(count))} ${pluralTasks(count)}. Если приложение помогает в работе, проект можно поддержать: <a href="${esc(donationHref)}" target="_blank" rel="noopener noreferrer">Поддержать на Lava.top</a>`
      : `Вы выполнили ${esc(String(count))} ${pluralTasks(count)}.`;

    this.supportNotice.hidden = false;
    this.supportNotice.innerHTML = `
      <div class="support-notice-body">
        <span>${icon('heart', 14)} ${supportBody}</span>
        <div>
          <button type="button" class="link support-dismiss-forever" data-act="dismiss-support-forever">Не показывать снова</button>
        </div>
      </div>
      <button type="button" class="support-dismiss" data-act="dismiss-support" aria-label="Скрыть уведомление">${icon('close', 14)}</button>
    `;
  }

  private renderList(): void {
    const groups = conversations(this.tasks, store.conversationsMeta);
    if (!this.selected || !groups.some((c) => c.id === this.selected)) {
      this.selected = groups[0]?.id;
    }

    this.form.hidden = !this.composing && groups.length > 0;
    this.list.hidden = this.composing;

    const browseBtn = this.el.querySelector<HTMLButtonElement>('[data-browse]');
    const newBtn = this.el.querySelector<HTMLButtonElement>('[data-new]');
    if (browseBtn) browseBtn.setAttribute('aria-pressed', String(this.browsing && !this.composing));
    if (newBtn) newBtn.setAttribute('aria-pressed', String(this.composing));

    const nav = this.list.querySelector<HTMLElement>('.conversation-list')!;
    nav.hidden = !this.browsing;
    this.el.querySelector<HTMLInputElement>('.conversation-search')!.hidden = !this.browsing || this.composing;
    const filterBar = this.el.querySelector<HTMLElement>('.conv-filter-bar');
    if (filterBar) {
      filterBar.hidden = !this.browsing || this.composing;
      filterBar.querySelectorAll<HTMLButtonElement>('[data-conv-filter]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.convFilter === this.convFilter));
      });
    }

    const navHtml =
      groups
        .filter((c) => {
          if (this.convFilter === 'active' && !c.turns.some(isLive)) return false;
          if (this.convFilter === 'error' && !c.turns.some((t) => t.status === 'failed' || t.rateLimited)) return false;
          if (this.search && !c.turns.some((t) => `${t.prompt} ${t.cwd} ${t.executor}`.toLocaleLowerCase().includes(this.search))) return false;
          return true;
        })
        .map((c) => {
          const first = c.turns[0];
          const last = c.turns.at(-1)!;
          const status = c.turns.find(isLive) ?? last;
          const title = c.title || first.prompt;
          const pinBadge = c.pinned ? `<span class="thread-pin-icon">${icon('pin', 12)}</span>` : '';

          return `<button type="button" data-act="thread" data-id="${esc(c.id)}" class="thread-row ${
            this.selected === c.id ? 'selected' : ''
          } ${c.pinned ? 'pinned' : ''}" aria-pressed="${this.selected === c.id}">
            <span class="thread-title">${pinBadge}${esc(title)}</span>
            <span class="thread-meta">${esc(providerShort(last.executor))}, ${esc(base(first.cwd))}, ${esc(formatTurnsCount(c.turns.length))}</span>
            <span class="chip ${esc(status.status)}">${esc(STATUS[status.status])}</span>
          </button>`;
        })
        .join('') || '<p class="empty">Разговоры не найдены</p>';

    if (nav.innerHTML !== navHtml) nav.innerHTML = navHtml;

    const conversation = this.list.querySelector<HTMLElement>('.conversation')!;
    const group = groups.find((c) => c.id === this.selected);
    conversation.hidden = !group || this.browsing;
    if (!group || this.browsing) return;

    this.renderConversationHead(group);
    this.renderConversationMessages(group);
    this.renderComposer(group);
  }

  private renderConversationHead(group: ReturnType<typeof conversations>[number]): void {
    const last = group.turns.at(-1)!;
    const active = group.turns.find(isLive);
    const head = this.list.querySelector<HTMLElement>('.conversation-head')!;
    const totalChars = group.turns.reduce((acc, t) => acc + t.prompt.length + (this.taskResultText(t)?.length ?? 0), 0);
    const contextGauge = renderContextBudgetGauge(totalChars, DEFAULT_CONTEXT_MAX_CHARS);
    const rawPrompt = group.turns[0].prompt.trim();
    const titleText = group.title || (rawPrompt.length > 36 ? `${rawPrompt.slice(0, 35)}…` : rawPrompt);

    const headHtml = `
      <div>
        <div class="conv-head-actions">
          ${group.pinned ? `<span class="thread-pin-icon" title="Закреплён">${icon('pin', 13)}</span>` : ''}
          <strong>${esc(titleText)}</strong>
          <button type="button" class="btn small" data-act="rename-conv" data-id="${esc(group.id)}" title="Переименовать" aria-label="Переименовать разговор">${icon('edit', 14)}</button>
          <button type="button" class="btn small" data-act="pin-conv" data-id="${esc(group.id)}" title="${group.pinned ? 'Открепить' : 'Закрепить'}">${icon('pin', 13)} ${group.pinned ? 'Открепить' : 'Закрепить'}</button>
          <button type="button" class="export-md-btn" data-act="export-md" data-id="${esc(group.id)}" title="Скачать Markdown">${icon('download', 14)} Экспорт MD</button>
        </div>
        <div class="note">${esc(providerShort(last.executor))}, ${esc(base(last.cwd))}, ${esc(STATUS[(active ?? last).status])}</div>
        ${contextGauge}
      </div>
      <button type="button" data-act="bottom">${icon('chevronDown', 14)} К последним</button>
    `;

    if (head.innerHTML !== headHtml) head.innerHTML = headHtml;
  }

  private renderConversationMessages(group: ReturnType<typeof conversations>[number]): void {
    const active = group.turns.find(isLive);
    const messages = this.list.querySelector<HTMLElement>('.messages')!;
    const html = group.turns
      .map(
        (t) => `<article class="conversation-turn" data-turn="${esc(t.id)}">
          <div class="message user">
            <div class="message-label">Вы, ${esc(new Date(t.createdAt).toLocaleString('ru-RU'))}${t.continues ? ' (продолжение)' : ''}</div>
            <div class="message-body">${messageHtml(t.prompt)}</div>
          </div>
          <div class="message assistant">
            <div class="message-label">${esc(providerShort(t.executor))}, ${esc(t.model)}, ${esc(STATUS[t.status])}</div>
            ${renderTurnUsageMeta(t)}
            ${t.rateLimited ? '<div class="note limit-error">Достигнут лимит запросов (429). Автоповтор остановлен, чтобы защитить аккаунт.</div>' : ''}
            <div class="message-body">${this.renderTurnResult(t)}</div>
            <div class="task-actions">${this.renderTurnActions(t, Boolean(active))}</div>
          </div>
        </article>`,
      )
      .join('');

    const key = `${group.id}:${html}`;
    if (key === this.messagesKey) return;

    const same = this.messagesKey.startsWith(`${group.id}:`);
    const bottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < SCROLL_STICK_THRESHOLD_PX;
    const top = messages.scrollTop;
    const missing = group.turns.some((t) => t.continues && !this.tasks.some((p) => p.id === t.continues));
    messages.innerHTML =
      (missing ? '<p class="note">Ранние сообщения этого разговора больше не хранятся в истории.</p>' : '') + html;
    messages.scrollTop = same
      ? bottom
        ? messages.scrollHeight
        : top
      : (this.scrolls.get(group.id) ?? messages.scrollHeight);
    this.messagesKey = key;
  }

  private renderComposer(group: ReturnType<typeof conversations>[number]): void {
    const last = group.turns.at(-1)!;
    const active = group.turns.find(isLive);
    const composer = this.list.querySelector<HTMLElement>('.composer')!;

    if (!this.reply || !group.turns.some((t) => t.id === this.reply!.taskId)) {
      this.reply = this.drafts.get(group.id) ?? { taskId: last.id, draft: '', access: last.access };
    }

    const target = group.turns.find((t) => t.id === this.reply?.taskId) ?? last;
    const canReply = !active && Boolean(target.agentId) && !target.orphans;
    const composerKey = JSON.stringify([group.id, target.id, canReply, this.reply.access, this.reply.pending, this.reply.error]);

    if (composerKey === this.composerKey) return;

    const area = composer.querySelector<HTMLTextAreaElement>('textarea');
    const focus = area && document.activeElement === area ? [area.selectionStart, area.selectionEnd] : undefined;
    composer.innerHTML = canReply
      ? `<div class="reply-context">Ответ ${esc(providerShort(target.executor))}${
          target.id !== last.id ? ' на выбранный ход' : ''
        } (${esc(osShortcutHint('Enter'))})</div>${this.replyForm(target)}`
      : `<p class="note">${
          active
            ? 'Ответить можно после завершения текущего хода.'
            : target.orphans
              ? 'Отмена не подтверждена: продолжение пока недоступно.'
              : 'У этой задачи нет сессии для продолжения.'
        }</p>`;

    const next = composer.querySelector<HTMLTextAreaElement>('textarea');
    if (focus && next) {
      next.focus({ preventScroll: true });
      next.setSelectionRange(focus[0], focus[1]);
    }
    this.composerKey = composerKey;
  }
}
