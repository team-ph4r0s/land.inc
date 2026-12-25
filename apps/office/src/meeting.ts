import {
  EXECUTOR_IDS,
  ROLE_LABEL,
  type ArtifactKind,
  type ClientMessage,
  type CollabTurn,
  type Collaboration,
  type Executor,
  type ModelOption,
  type NewTeamRun,
  type StepKind,
  type TeamRun,
  type TeamStep,
  type TeamStepSpec,
  type Topology,
  type Verdict,
  type WorkflowPreset,
} from '@land/protocol';
import { icon, type IconName } from './icons';
import { store } from './store';
import { modelSelect, showModal, showToast, type ModelSelectController } from './ui-kit';
import {
  base,
  downloadBlob,
  esc,
  formatDateTime,
  providerLabel,
  providerShort,
  randomId,
} from './utils';

type Subview = 'runs' | 'builder';
type FolderResultPayload = { requestId: string; path?: string; parent?: string; folders?: string[]; error?: string };
type FolderModalState = { requestId?: string; path?: string; parent?: string; root: HTMLElement };

const MAX_STREAM_PREVIEW_CHARS = 1200;
const MAX_STREAM_ENTRIES = 24;
const MIN_ITERATIONS = 1;
const MAX_ITERATIONS = 5;
const DEFAULT_ITERATIONS = 3;

const RUN_STATUS_LABEL: Record<TeamRun['status'], string> = {
  running: 'В работе', stopping: 'Остановка', awaiting_approval: 'Ждёт одобрения', done: 'Готово', failed: 'Ошибка', stopped: 'Остановлен',
};
const RUN_STATUS_CHIP: Record<TeamRun['status'], string> = {
  running: 'running', stopping: 'cancelling', awaiting_approval: 'cancelling', done: 'done', failed: 'failed', stopped: 'cancelled',
};
const STEP_STATUS_LABEL: Record<CollabTurn['status'], string> = {
  waiting: 'Ожидает', running: 'Выполняется', done: 'Завершён', failed: 'Ошибка', cancelled: 'Отменён', skipped: 'Пропущен',
};
const STEP_STATUS_ICON: Record<CollabTurn['status'], IconName> = {
  waiting: 'file', running: 'sliders', done: 'check', failed: 'error', cancelled: 'stop', skipped: 'chevronRight',
};
const COLLAB_ROLE_LABEL: Record<CollabTurn['role'], string> = {
  planner: 'Планирование', author: 'Основной исполнитель', reviewer: 'Проверка', finisher: 'Итог',
};
const VERDICT_LABEL: Record<Verdict, string> = { APPROVED: 'Одобрено', NEEDS_REVISION: 'Нужны правки' };

const TOPOLOGY_META: Record<Topology, { name: string; desc: string; icon: IconName }> = {
  orchestrator: { name: 'Кросс-ИИ оркестратор', desc: 'Разные модели для плана, кода и проверки с паузой подтверждения.', icon: 'sliders' },
  sequential: { name: 'Последовательный', desc: 'Этапы идут по очереди и передают результат дальше.', icon: 'chevronRight' },
  'critic-loop': { name: 'Цикл с проверкой', desc: 'Исполнитель и критик работают до одобрения или лимита.', icon: 'retry' },
  council: { name: 'Консилиум', desc: 'Несколько мнений независимо, затем общий итог.', icon: 'team' },
  manager: { name: 'Руководитель', desc: 'Ведущий этап делит задачу и принимает результат.', icon: 'shield' },
};
const TOPOLOGY_ORDER: readonly Topology[] = ['sequential', 'critic-loop', 'council', 'manager'];

const ARTIFACT_LABELS: Record<ArtifactKind, string> = {
  ArchitectureSpec: 'Архитектура',
  ImplementationDiff: 'Код',
  VerificationReport: 'Отчёт',
  SecurityAudit: 'Аудит безопасности',
  ChapterOutline: 'План главы',
  ChapterDraft: 'Черновик главы',
  ContinuityAndLogicCritique: 'Ревью',
  StylisticPolishedManuscript: 'Редактура',
  Synthesis: 'Синтез',
  Plan: 'План',
  Generic: 'Текст',
};
const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'ArchitectureSpec', 'Plan', 'ImplementationDiff', 'ContinuityAndLogicCritique', 'VerificationReport',
  'SecurityAudit', 'Synthesis', 'ChapterOutline', 'ChapterDraft', 'StylisticPolishedManuscript', 'Generic',
];

const STEP_KINDS: ReadonlyArray<{ id: StepKind; label: string }> = [
  { id: 'worker', label: 'Исполнитель' },
  { id: 'critic', label: 'Критик' },
  { id: 'fixer', label: 'Редактор правок' },
  { id: 'synthesizer', label: 'Синтезатор' },
  { id: 'manager', label: 'Руководитель' },
];
const STEP_KIND_LABEL: Record<StepKind, string> = {
  worker: 'Исполнитель', critic: 'Критик', fixer: 'Редактор правок', synthesizer: 'Синтезатор', manager: 'Руководитель',
};

const artifactLabel = (kind: ArtifactKind): string => ARTIFACT_LABELS[kind] ?? 'Текст';
const clampIterations = (v: number): number =>
  Number.isFinite(v) ? Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, Math.round(v))) : DEFAULT_ITERATIONS;
const safeReportSlug = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'run';

function createInitialSteps(): TeamStepSpec[] {
  return [
    { title: 'Проектирование архитектуры', executor: 'claude', model: '', access: 'read', kind: 'worker', produces: 'ArchitectureSpec' },
    { title: 'Реализация', executor: 'codex', model: '', access: 'write', kind: 'worker', produces: 'ImplementationDiff' },
  ];
}

function employeeDefaults(role: string): { kind: StepKind; produces: ArtifactKind } {
  if (role === 'writer') return { kind: 'worker', produces: 'ChapterDraft' };
  if (role === 'critic') return { kind: 'critic', produces: 'ContinuityAndLogicCritique' };
  if (role === 'editor') return { kind: 'fixer', produces: 'StylisticPolishedManuscript' };
  if (role === 'architect') return { kind: 'worker', produces: 'ArchitectureSpec' };
  if (role === 'coder') return { kind: 'worker', produces: 'ImplementationDiff' };
  if (role === 'security') return { kind: 'critic', produces: 'SecurityAudit' };
  return { kind: 'worker', produces: 'Generic' };
}

function buildStepBadge(status: TeamStep['status']): string {
  const kind = status === 'done' ? 'done' : status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'default';
  return `<span class="badge ${kind}">${icon(STEP_STATUS_ICON[status], 12)}<span>${esc(STEP_STATUS_LABEL[status])}</span></span>`;
}

function buildRunMarkdown(run: TeamRun, resolveModelLabel: (executor: Executor, model: string) => string): string {
  const lines: string[] = [
    '# Отчёт командного конвейера', '',
    `- Статус: ${RUN_STATUS_LABEL[run.status]}`,
    `- Режим работы: ${TOPOLOGY_META[run.topology]?.name ?? run.topology}`,
    `- Проект: ${base(run.cwd) || run.cwd}`,
    `- Папка: ${run.cwd}`,
    `- Создан: ${formatDateTime(run.createdAt)}`,
  ];
  if (run.finishedAt) lines.push(`- Завершён: ${formatDateTime(run.finishedAt)}`);
  if (run.topology === 'critic-loop') lines.push(`- Итерации: ${run.iteration} из ${run.maxIterations}`);
  lines.push('', '## Задача', '', run.prompt, '');
  if (run.anchor.trim()) lines.push('## Общие правила и контекст', '', run.anchor.trim(), '');

  lines.push('## Этапы', '');
  run.steps.forEach((step, idx) => {
    const meta = [
      providerLabel(step.executor), resolveModelLabel(step.executor, step.model),
      step.effort ? `уровень ${step.effort}` : '', STEP_KIND_LABEL[step.kind],
      `результат: ${artifactLabel(step.produces)}`,
      step.access === 'write' ? 'может править' : 'только чтение',
    ].filter(Boolean);
    lines.push(`### Шаг ${idx + 1}: ${step.title}`, '', `- Статус: ${STEP_STATUS_LABEL[step.status]}`, `- Параметры: ${meta.join(', ')}`);
    if (step.attempts > 1) lines.push(`- Попыток: ${step.attempts}`);
    if (step.error) lines.push('', `Ошибка: ${step.error}`);
    for (const art of run.artifacts.filter((a) => a.stepIndex === idx)) {
      const verdict = art.verdict ? `, вердикт: ${VERDICT_LABEL[art.verdict]}` : '';
      lines.push('', `#### ${artifactLabel(art.kind)} (итерация ${art.iteration}${verdict})`, '', art.content);
    }
    lines.push('');
  });

  const orphanArtifacts = run.artifacts.filter((a) => a.stepIndex < 0 || a.stepIndex >= run.steps.length);
  if (orphanArtifacts.length) {
    lines.push('## Дополнительные результаты', '');
    for (const art of orphanArtifacts) {
      const verdict = art.verdict ? `, вердикт: ${VERDICT_LABEL[art.verdict]}` : '';
      lines.push(`### ${artifactLabel(art.kind)} (шаг ${art.stepIndex + 1}, итерация ${art.iteration}${verdict})`, '', art.content, '');
    }
  }
  if (run.result) lines.push('## Итог', '', run.result, '');
  if (run.reason && run.status !== 'done') lines.push('## Причина остановки', '', run.reason, '');
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * Team pipelines panel («Команда»): active runs with live step status and Markdown
 * export, plus pipeline builder with semantic topology selection and presets.
 */
export class MeetingPanel {
  private el: HTMLElement;
  private send: (m: ClientMessage) => boolean;
  private onShowAgent: (id: string) => void;

  private subview: Subview = 'runs';
  private teamRuns: TeamRun[] = [];
  private collabs: Collaboration[] = [];
  private agents = new Set<string>();
  private models = new Map<string, string>();
  private open = new Set<string>();

  private selectedTopology: Topology = 'sequential';
  private maxIterations = DEFAULT_ITERATIONS;
  private anchorText = '';
  private promptText = '';
  private currentPresetId?: string;
  private steps: TeamStepSpec[] = createInitialSteps();
  private projects: string[] = [];
  private cwd = '';

  private streamPreviews = new Map<string, string>();
  private streamStatuses = new Map<string, string>();
  private runsStreamRafId: number | null = null;
  private unsubscribers: Array<() => void> = [];
  private destroyed = false;
  private folderModal: FolderModalState | null = null;
  private stepPickers = new Map<number, ModelSelectController>();
  private painted = new WeakMap<HTMLElement, string>();

  constructor(el: HTMLElement, send: (m: ClientMessage) => boolean, onShowAgent: (id: string) => void) {
    this.el = el;
    this.send = send;
    this.onShowAgent = onShowAgent;
    this.bindEvents();
    this.render();
    this.unsubscribers.push(
      store.on('teams', () => { this.teamRuns = store.teamRuns; this.render(); }),
      store.on('agents', () => this.render()),
    );
  }

  /** Release store subscriptions, pending animation frames, and active model pickers. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
    this.cancelRunsStreamFlush();
    this.destroyStepPickers();
  }

  get running(): number {
    const liveRuns = this.teamRuns.filter((r) => r.status === 'running' || r.status === 'stopping').length;
    const liveCollabs = this.collabs.filter((c) => c.status === 'running' || c.status === 'stopping').length;
    return liveRuns + liveCollabs;
  }

  setAgents(ids: Set<string>): void { this.agents = ids; this.render(); }
  setModels(models: ModelOption[]): void { this.models = new Map(models.map((m) => [m.id, m.label])); this.render(); }
  setAll(collabs: Collaboration[]): void { this.collabs = collabs; this.render(); }

  upsert(collab: Collaboration): void {
    const i = this.collabs.findIndex((c) => c.id === collab.id);
    this.collabs = i >= 0 ? this.collabs.map((c, idx) => (idx === i ? collab : c)) : [collab, ...this.collabs];
    this.render();
  }

  setProjects(projects: string[]): void {
    this.projects = [...projects];
    if (!this.cwd && projects.length > 0) this.cwd = projects[0];
    this.render();
  }

  setTeams(runs: TeamRun[], presets: WorkflowPreset[]): void {
    this.teamRuns = [...runs];
    store.setTeams(runs, presets);
  }

  updateTeamRun(run: TeamRun): void {
    const i = this.teamRuns.findIndex((r) => r.id === run.id);
    this.teamRuns = i >= 0 ? this.teamRuns.map((r, idx) => (idx === i ? run : r)) : [run, ...this.teamRuns];
    if (run.status !== 'running' && run.status !== 'stopping') {
      for (const st of run.steps) {
        if (st.taskId) { this.streamPreviews.delete(st.taskId); this.streamStatuses.delete(st.taskId); }
      }
    }
    this.render();
  }

  /** Forward daemon `folders` responses here when the team folder picker modal is open. */
  foldersResult(result: FolderResultPayload): void {
    const modal = this.folderModal;
    if (!modal || result.requestId !== modal.requestId) return;
    modal.requestId = undefined;
    const listEl = modal.root.querySelector<HTMLElement>('[data-folder-list]');
    const pathEl = modal.root.querySelector<HTMLElement>('[data-folder-path]');
    const upBtn = modal.root.querySelector<HTMLButtonElement>('[data-folder-up]');
    const selectBtn = modal.root.querySelector<HTMLButtonElement>('[data-folder-select]');
    if (!listEl || !pathEl || !upBtn || !selectBtn) return;

    if (result.error || !result.path) {
      listEl.innerHTML = `<p class="note">${esc(result.error ?? 'Не удалось открыть папку')}</p>`;
      return;
    }
    modal.path = result.path;
    modal.parent = result.parent;
    pathEl.textContent = result.path;
    upBtn.disabled = !result.parent;
    selectBtn.disabled = false;
    const folderIcon = icon('folder', 14);
    listEl.innerHTML = result.folders?.length
      ? result.folders.map((p) => `<button type="button" data-folder-enter="${esc(p)}">${folderIcon}<span>${esc(base(p))}</span></button>`).join('')
      : '<p class="note">Нет вложенных папок</p>';
  }

  /** Forward live streaming output chunks for running step tasks. */
  streamChunk(taskId: string, chunk: string): void {
    if (this.destroyed || !taskId || !chunk || !this.isTaskInRunningStep(taskId)) return;
    const next = ((this.streamPreviews.get(taskId) ?? '') + chunk).slice(-MAX_STREAM_PREVIEW_CHARS);
    this.setBoundedMapEntry(this.streamPreviews, taskId, next);
    this.scheduleRunsStreamFlush();
  }

  /** Forward live streaming status hints for running step tasks. */
  streamStatus(taskId: string, status: string): void {
    if (this.destroyed || !taskId || !status || !this.isTaskInRunningStep(taskId)) return;
    this.setBoundedMapEntry(this.streamStatuses, taskId, status.slice(0, 160));
    this.scheduleRunsStreamFlush();
  }

  addStepFromEmployee(agentId: string): void {
    const emp = store.agents.find((a) => a.id === agentId);
    if (!emp) return;
    const defaults = employeeDefaults(emp.role);
    this.steps = [
      ...this.steps,
      { agentId: emp.id, title: emp.name, executor: emp.executor, model: emp.model, effort: emp.effort, access: emp.access, ...defaults },
    ];
    this.subview = 'builder';
    this.render();
  }

  private isTaskInRunningStep(taskId: string): boolean {
    return this.teamRuns.some(
      (run) => (run.status === 'running' || run.status === 'stopping') && run.steps.some((st) => st.status === 'running' && st.taskId === taskId),
    );
  }

  private setBoundedMapEntry(map: Map<string, string>, key: string, value: string): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= MAX_STREAM_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  private scheduleRunsStreamFlush(): void {
    if (this.destroyed || this.runsStreamRafId !== null) return;
    this.runsStreamRafId = window.requestAnimationFrame(() => {
      this.runsStreamRafId = null;
      if (this.destroyed) return;
      this.patch('runs', `${this.renderTeamRuns()}${this.renderCollabsHistory()}`);
    });
  }

  private cancelRunsStreamFlush(): void {
    if (this.runsStreamRafId !== null) {
      window.cancelAnimationFrame(this.runsStreamRafId);
      this.runsStreamRafId = null;
    }
  }

  private modelLabel = (executor: Executor, id: string): string =>
    id ? (store.findModel(id, executor)?.label ?? this.models.get(id) ?? id) : 'модель по умолчанию';

  private destroyStepPickers(): void {
    for (const picker of this.stepPickers.values()) picker.destroy();
    this.stepPickers.clear();
  }

  private mountStepPickers(): void {
    this.destroyStepPickers();
    this.steps.forEach((step, idx) => {
      const mount = this.el.querySelector<HTMLElement>(`[data-step-model-mount="${idx}"]`);
      if (!mount) return;
      const picker = modelSelect({
        container: mount, send: this.send, filterExecutor: step.executor, initialExecutor: step.executor,
        initialModel: step.model, initialEffort: step.effort, showUnified: false, showEffort: true,
        onChange: (val) => {
          if (!this.steps[idx]) return;
          this.steps = this.steps.map((s, i) =>
            i === idx ? { ...s, executor: val.executor, model: val.model, effort: val.effort, agentId: undefined } : s,
          );
        },
      });
      this.stepPickers.set(idx, picker);
    });
  }

  private render(): void {
    if (this.destroyed) return;
    this.cancelRunsStreamFlush();
    if (!this.el.querySelector(':scope > .meeting-container')) {
      this.el.innerHTML = `<div class="meeting-container">
        <div data-region="header"></div>
        <div id="meeting-pane-runs" role="tabpanel" aria-labelledby="meeting-tab-runs" data-region="runs"></div>
        <div id="meeting-pane-builder" role="tabpanel" aria-labelledby="meeting-tab-builder" data-region="builder"></div>
      </div>`;
    }
    this.patch('header', this.renderHeader());
    this.el.querySelector<HTMLElement>('[data-region="runs"]')!.hidden = this.subview !== 'runs';
    this.el.querySelector<HTMLElement>('[data-region="builder"]')!.hidden = this.subview !== 'builder';
    this.patch('runs', `${this.renderTeamRuns()}${this.renderCollabsHistory()}`);
    if (this.patch('builder', this.renderPipelineBuilder())) this.mountStepPickers();
  }

  private renderHeader(): string {
    const count = this.teamRuns.length + this.collabs.length;
    const runsOn = this.subview === 'runs';
    return `<div><h2 class="employees-title">Команда</h2>
        <p class="note">Запускайте цепочки этапов и следите за результатами каждого шага.</p></div>
      <div role="tablist" aria-label="Разделы команды">
        <button type="button" role="tab" id="meeting-tab-runs" aria-selected="${runsOn}" aria-controls="meeting-pane-runs" tabindex="${runsOn ? 0 : -1}" data-subview="runs">Запуски${count > 0 ? ` <b>${count}</b>` : ''}</button>
        <button type="button" role="tab" id="meeting-tab-builder" aria-selected="${!runsOn}" aria-controls="meeting-pane-builder" tabindex="${!runsOn ? 0 : -1}" data-subview="builder">${icon('plus', 14)} Новый конвейер</button>
      </div>`;
  }

  private patch(name: 'header' | 'runs' | 'builder', html: string): boolean {
    const el = this.el.querySelector<HTMLElement>(`[data-region="${name}"]`)!;
    if (this.painted.get(el) === html) return false;
    const active = document.activeElement;
    let restore: (() => void) | undefined;
    if (active instanceof HTMLElement && el.contains(active)) {
      const attr = [...active.attributes].find((a) => a.name.startsWith('data-'));
      if (attr) {
        const selector = `[${attr.name}="${CSS.escape(attr.value)}"]`;
        const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : undefined;
        const range = field ? ([field.selectionStart, field.selectionEnd] as const) : undefined;
        restore = () => {
          const next = el.querySelector<HTMLElement>(selector);
          next?.focus({ preventScroll: true });
          if (range && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement) && next.type !== 'number') {
            next.setSelectionRange(range[0], range[1]);
          }
        };
      }
    }
    if (name === 'builder') this.destroyStepPickers();
    this.painted.set(el, html);
    el.innerHTML = html;
    restore?.();
    return true;
  }

  private renderTeamRuns(): string {
    if (!this.teamRuns.length && !this.collabs.length) {
      return `<div class="task">
        <p class="note">Запусков пока нет. Создайте новый конвейер, чтобы объединить несколько этапов в одну задачу.</p>
        <div class="task-actions"><button type="button" class="btn primary small" data-subview="builder">${icon('plus', 14)} Новый конвейер</button></div>
      </div>`;
    }
    return this.teamRuns.length ? `<div class="tasks">${this.teamRuns.map((r) => this.renderRunCard(r)).join('')}</div>` : '';
  }

  private renderRunCard(run: TeamRun): string {
    const isLive = run.status === 'running' || run.status === 'stopping';
    const firstIncomplete = run.steps.findIndex((x) => x.status !== 'done');
    const stepsHtml = run.steps.map((st, i) => {
      const running = st.status === 'running';
      const preview = st.taskId ? this.streamPreviews.get(st.taskId) : undefined;
      const streamStatus = st.taskId ? this.streamStatuses.get(st.taskId) : undefined;
      const canResume = (run.status === 'failed' || run.status === 'stopped') && st.status !== 'done' && (run.topology !== 'sequential' || i === firstIncomplete);
      const meta = [
        `<span class="provider-tag" data-provider="${esc(st.executor)}">${esc(providerShort(st.executor))}</span>`,
        esc(this.modelLabel(st.executor, st.model)),
        st.effort ? `уровень ${esc(st.effort)}` : '',
        `результат: ${esc(artifactLabel(st.produces))}`,
        st.attempts > 1 ? `попытка ${st.attempts}` : '',
      ].filter(Boolean).join(' ');
      return `<li class="run-step-item ${running ? 'running' : ''}">
        <div class="info">
          <strong>Шаг ${i + 1}: ${esc(st.title)}</strong>
          <div class="note">${meta}</div>
          ${running && streamStatus ? `<div class="note">${esc(streamStatus)}</div>` : ''}
          ${running && preview ? `<pre class="task-result">${esc(preview)}</pre>` : ''}
          ${st.error ? `<div class="error">${esc(st.error)}</div>` : ''}
        </div>
        <div class="step-status-row">${buildStepBadge(st.status)}${canResume ? `<button type="button" class="btn small" data-act="resume-step" data-run-id="${esc(run.id)}" data-step="${i}">${icon('retry', 13)} Продолжить</button>` : ''}</div>
      </li>`;
    }).join('');

    const artifactsHtml = run.artifacts.length ? `<div class="artifacts-list">
      <span class="note">Результаты этапов (${run.artifacts.length})</span>
      ${run.artifacts.map((art, aIdx) => {
        const key = `art:${run.id}:${aIdx}`;
        const verdict = art.verdict ? `<span class="badge ${art.verdict === 'APPROVED' ? 'done' : 'warn'}">${esc(VERDICT_LABEL[art.verdict])}</span>` : '';
        return `<div class="artifact-card">
          <div class="artifact-header"><div><span class="badge role">${esc(artifactLabel(art.kind))}</span> <small class="note">Шаг ${art.stepIndex + 1}, итерация ${art.iteration}, ${art.size} симв.</small></div>${verdict}</div>
          <details data-key="${esc(key)}" ${this.open.has(key) ? 'open' : ''} class="artifact-details">
            <summary class="artifact-summary">Показать содержимое</summary>
            <pre class="task-result">${esc(art.content)}</pre>
          </details>
        </div>`;
      }).join('')}</div>` : '';

    const actionsHtml = isLive
      ? `<button type="button" class="btn small danger" data-act="stop-team" data-id="${esc(run.id)}">${icon('stop', 13)} Остановить</button>`
      : `<button type="button" class="btn small export-md-btn" data-act="export-run" data-id="${esc(run.id)}">${icon('download', 13)} Скачать отчёт (.md)</button>`;

    return `<div class="team-run-card ${esc(run.status)}" data-run-id="${esc(run.id)}">
      <div class="task-head">
        <span class="chip ${RUN_STATUS_CHIP[run.status]}">${esc(RUN_STATUS_LABEL[run.status])}</span>
        <span class="badge role">${esc(TOPOLOGY_META[run.topology]?.name ?? run.topology)}</span>
        ${run.topology === 'critic-loop' ? `<span class="badge">Итерация ${run.iteration} из ${run.maxIterations}</span>` : ''}
      </div>
      <div class="task-prompt">${esc(run.prompt)}</div>
      ${run.reason ? `<div class="note">${esc(run.reason)}</div>` : ''}
      <div class="meta">${icon('folder', 13)} ${esc(base(run.cwd))} (${esc(formatDateTime(run.createdAt))})</div>
      <ul class="run-stepper">${stepsHtml}</ul>
      ${artifactsHtml}
      ${run.result ? `<div class="task-result"><strong>Итог:</strong><br>${esc(run.result)}</div>` : ''}
      <div class="task-actions">${actionsHtml}</div>
    </div>`;
  }

  private renderPipelineBuilder(): string {
    const presets = store.teamPresets;
    const selectedPreset = this.currentPresetId ? presets.find((p) => p.id === this.currentPresetId) : undefined;
    const projectOptions = this.cwd && !this.projects.includes(this.cwd) ? [this.cwd, ...this.projects] : this.projects;

    return `<section class="task">
      <div class="constructor-field">
        <span>Шаблоны конвейера</span>
        <div class="preset-row">
          <select data-preset-select aria-label="Шаблон конвейера">
            <option value="">Выберите шаблон</option>
            ${presets.map((p) => `<option value="${esc(p.id)}" ${p.id === this.currentPresetId ? 'selected' : ''}>${esc(p.name)} (${esc(TOPOLOGY_META[p.topology]?.name ?? p.topology)})</option>`).join('')}
          </select>
          <button type="button" class="btn small" data-act="save-preset">${icon('file', 13)} Сохранить шаблон</button>
          ${selectedPreset && !selectedPreset.builtin ? `<button type="button" class="btn small danger" data-act="delete-preset" aria-label="Удалить шаблон">${icon('trash', 13)}</button>` : ''}
        </div>
      </div>

      <div class="constructor-field">
        <span id="meeting-topology-label">Режим взаимодействия</span>
        <div class="topology-selector" role="group" aria-labelledby="meeting-topology-label">
          ${TOPOLOGY_ORDER.map((id) => {
            const info = TOPOLOGY_META[id];
            return `<button type="button" class="topology-btn" data-topology="${esc(id)}" aria-pressed="${this.selectedTopology === id}">
              <strong>${icon(info.icon, 15)} ${esc(info.name)}</strong><small>${esc(info.desc)}</small>
            </button>`;
          }).join('')}
        </div>
      </div>

      ${this.selectedTopology === 'critic-loop' ? `<label class="constructor-field">
        <span>Максимум итераций проверки (от 1 до 5)</span>
        <input type="number" min="${MIN_ITERATIONS}" max="${MAX_ITERATIONS}" value="${this.maxIterations}" data-max-iter />
      </label>` : ''}

      <label class="constructor-field">
        <span>Общие правила и контекст</span>
        <textarea rows="2" data-anchor placeholder="Требования, ограничения или словарь терминов для всех этапов">${esc(this.anchorText)}</textarea>
      </label>

      <div class="constructor-field">
        <span>Папка проекта</span>
        <div class="preset-row">
          ${projectOptions.length
            ? `<select data-team-cwd aria-label="Папка проекта">${projectOptions.map((p) => `<option value="${esc(p)}" ${p === this.cwd ? 'selected' : ''} title="${esc(p)}">${esc(base(p))} (${esc(p)})</option>`).join('')}</select>`
            : '<p class="note">Папка не выбрана. Выберите каталог проекта.</p>'}
          <button type="button" class="btn small" data-act="pick-folder">${icon('folder', 14)} Выбрать папку</button>
        </div>
      </div>

      <label class="constructor-field">
        <span>Задача для команды</span>
        <textarea rows="3" data-team-prompt placeholder="Опишите общую цель команды">${esc(this.promptText)}</textarea>
      </label>

      <div class="steps-builder">
        <div class="step-actions-row">
          <strong>Этапы (${this.steps.length})</strong>
          <button type="button" class="btn small primary" data-act="add-step">${icon('plus', 14)} Добавить этап</button>
        </div>
        ${this.steps.map((step, idx) => this.renderStepCard(step, idx)).join('')}
      </div>

      <button type="button" class="btn primary" data-act="start-team">${icon('chevronRight', 15)} Запустить конвейер</button>
    </section>`;
  }

  private renderStepCard(step: TeamStepSpec, idx: number): string {
    return `<div class="step-card" data-step-idx="${idx}">
      <div class="step-card-head">
        <span class="step-card-num">${idx + 1}</span>
        <input type="text" class="step-card-title" data-step-title="${idx}" value="${esc(step.title)}" placeholder="Название этапа" aria-label="Название этапа ${idx + 1}" />
        <button type="button" class="btn small danger" data-act="remove-step" data-step-idx="${idx}" title="Удалить этап" aria-label="Удалить этап ${idx + 1}">${icon('trash', 13)}</button>
      </div>
      <div class="meeting-step-grid">
        <label class="constructor-field"><span>Сотрудник</span>
          <select data-step-employee="${idx}">
            <option value="">Настроить вручную</option>
            ${store.agents.map((emp) => `<option value="${esc(emp.id)}" ${emp.id === step.agentId ? 'selected' : ''}>${esc(emp.name)} (${esc(emp.roleTitle || ROLE_LABEL[emp.role])})</option>`).join('')}
          </select>
        </label>
        <label class="constructor-field"><span>Роль на этапе</span>
          <select data-step-kind="${idx}">
            ${STEP_KINDS.map((sk) => `<option value="${esc(sk.id)}" ${sk.id === step.kind ? 'selected' : ''}>${esc(sk.label)}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="meeting-step-grid">
        <label class="constructor-field"><span>Провайдер</span>
          <select data-step-executor="${idx}">
            ${EXECUTOR_IDS.map((ex) => `<option value="${esc(ex)}" ${step.executor === ex ? 'selected' : ''}>${esc(providerLabel(ex))}</option>`).join('')}
          </select>
        </label>
        <div class="constructor-field"><span>Модель</span><div data-step-model-mount="${idx}"></div></div>
      </div>
      <div class="meeting-step-grid">
        <label class="constructor-field"><span>Результат этапа</span>
          <select data-step-produces="${idx}">
            ${ARTIFACT_KINDS.map((ak) => `<option value="${esc(ak)}" ${ak === step.produces ? 'selected' : ''}>${esc(artifactLabel(ak))}</option>`).join('')}
          </select>
        </label>
        <label class="constructor-field"><span>Доступ</span>
          <select data-step-access="${idx}">
            <option value="read" ${step.access === 'read' ? 'selected' : ''}>Только чтение</option>
            <option value="write" ${step.access === 'write' ? 'selected' : ''}>Может править</option>
          </select>
        </label>
      </div>
    </div>`;
  }

  private renderCollabsHistory(): string {
    if (!this.collabs.length) return '';
    return `<details class="collabs-history">
      <summary class="collabs-summary">Предыдущие совместные задачи (${this.collabs.length})</summary>
      <div class="tasks">${this.collabs.map((c) => this.collabCard(c)).join('')}</div>
    </details>`;
  }

  private collabCard(c: Collaboration): string {
    const live = c.status === 'running' || c.status === 'stopping';
    const waitingNext = live && c.turns.findIndex((t) => t.status === 'running') < 0;
    const stopFailed = c.status === 'stopping' && !!c.reason;
    const stopLabel = c.status === 'running' ? 'Остановить' : stopFailed ? 'Остановить ещё раз' : 'Останавливается';
    return `<div class="task collab ${esc(c.status)}">
      <div class="task-head">
        <span class="chip ${RUN_STATUS_CHIP[c.status]}">${esc(RUN_STATUS_LABEL[c.status])}</span>
        <span class="who">Ходов: ${c.turns.length}, ${c.access === 'write' ? 'автор может править' : 'только чтение'}</span>
      </div>
      <div class="task-prompt">${esc(c.prompt)}</div>
      <div class="meta">${icon('folder', 13)} ${esc(base(c.cwd))} (${esc(formatDateTime(c.createdAt))})</div>
      <ol class="turns">${c.turns.map((t, i) => this.collabTurn(c, t, i)).join('')}</ol>
      ${waitingNext ? '<p class="note">Передача хода следующему участнику</p>' : ''}
      ${c.result ? `<details data-key="${esc(c.id)}:result" ${this.open.has(`${c.id}:result`) ? 'open' : ''}><summary>Итог</summary><div class="task-result">${esc(c.result)}</div></details>` : ''}
      ${c.reason && c.status !== 'done' ? `<p class="note warn">${esc(c.reason)}</p>` : ''}
      ${live ? `<div class="task-actions"><button type="button" class="btn small danger" data-act="stop" data-id="${esc(c.id)}" ${c.status === 'stopping' && !stopFailed ? 'disabled' : ''}>${icon('stop', 13)} ${stopLabel}</button></div>` : ''}
    </div>`;
  }

  private collabTurn(c: Collaboration, t: CollabTurn, i: number): string {
    const show = t.agentId && this.agents.has(t.agentId);
    const key = `${c.id}:${i}`;
    return `<li class="turn ${esc(t.status)}">
      <div class="turn-head">
        <span class="turn-dot"></span><b>${esc(COLLAB_ROLE_LABEL[t.role])}</b>
        <span class="provider-tag" data-provider="${esc(t.executor)}">${esc(providerShort(t.executor))}</span>
        <span>${esc(this.modelLabel(t.executor, t.model))}${t.effort ? ` (уровень ${esc(t.effort)})` : ''}</span>
        <span class="turn-state">${esc(STEP_STATUS_LABEL[t.status])}${t.access === 'read' ? ', только чтение' : ''}</span>
      </div>
      ${t.handoff ? `<details data-key="${esc(key)}" ${this.open.has(key) ? 'open' : ''}><summary>Передал дальше</summary><div class="task-result">${esc(t.handoff)}</div>${t.artifactPath ? `<div class="meta">Файл: ${esc(t.artifactPath)}</div>` : ''}</details>` : ''}
      ${show ? `<button type="button" class="link" data-act="show" data-id="${esc(t.agentId!)}">Показать в офисе</button>` : ''}
    </li>`;
  }

  private bindEvents(): void {
    this.el.addEventListener('click', (e) => this.handleClick(e));
    this.el.addEventListener('keydown', (e) => this.handleKeydown(e));
    this.el.addEventListener('input', (e) => this.handleInput(e));
    this.el.addEventListener('change', (e) => this.handleChange(e));
    this.el.addEventListener('toggle', (e) => {
      const d = e.target as HTMLDetailsElement;
      if (!d.dataset.key) return;
      if (d.open) this.open.add(d.dataset.key);
      else this.open.delete(d.dataset.key);
    }, true);
  }

  private setSubview(next: Subview, focusTab = false): void {
    if (this.subview === next) return;
    this.subview = next;
    this.render();
    if (focusTab) this.el.querySelector<HTMLButtonElement>(`#meeting-tab-${next}`)?.focus();
  }

  private handleKeydown(e: KeyboardEvent): void {
    if (!(e.target instanceof Element) || !e.target.closest('[role="tab"][data-subview]')) return;
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next: Subview = e.key === 'Home' ? 'runs' : e.key === 'End' ? 'builder' : this.subview === 'runs' ? 'builder' : 'runs';
    this.setSubview(next, true);
  }

  private handleClick(e: MouseEvent): void {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const subviewBtn = target.closest<HTMLButtonElement>('[data-subview]');
    if (subviewBtn?.dataset.subview === 'runs' || subviewBtn?.dataset.subview === 'builder') {
      this.setSubview(subviewBtn.dataset.subview);
      return;
    }
    const topBtn = target.closest<HTMLButtonElement>('button.topology-btn[data-topology]');
    if (topBtn) {
      const nextTop = topBtn.dataset.topology as Topology;
      if (TOPOLOGY_ORDER.includes(nextTop)) { this.selectedTopology = nextTop; this.render(); }
      return;
    }
    const btn = target.closest<HTMLButtonElement>('button[data-act]');
    if (!btn) return;
    this.dispatchAction(btn);
  }

  private dispatchAction(btn: HTMLButtonElement): void {
    const act = btn.dataset.act;
    if (act === 'add-step') {
      this.steps = [...this.steps, { title: `Этап ${this.steps.length + 1}`, executor: 'codex', model: '', access: 'read', kind: 'worker', produces: 'Generic' }];
      this.render();
    } else if (act === 'remove-step') {
      const idx = Number(btn.dataset.stepIdx);
      if (Number.isInteger(idx) && idx >= 0 && idx < this.steps.length) {
        this.steps = this.steps.filter((_, i) => i !== idx);
        this.render();
      }
    } else if (act === 'pick-folder') this.openFolderPicker();
    else if (act === 'save-preset') this.promptSavePreset();
    else if (act === 'delete-preset') this.promptDeletePreset();
    else if (act === 'start-team') this.startTeamRun();
    else if (act === 'stop-team' && btn.dataset.id) {
      const ok = this.send({ type: 'team.stop', id: btn.dataset.id });
      showToast(ok ? 'Остановка команды запрошена' : 'Нет связи с демоном', ok ? 'warn' : 'bad');
    } else if (act === 'resume-step' && btn.dataset.runId) {
      const stepIdx = Number(btn.dataset.step);
      if (Number.isInteger(stepIdx)) this.promptResumeStep(btn.dataset.runId, stepIdx);
    } else if (act === 'export-run' && btn.dataset.id) {
      const run = this.teamRuns.find((r) => r.id === btn.dataset.id);
      if (!run) return;
      downloadBlob(buildRunMarkdown(run, this.modelLabel), `team-report-${safeReportSlug(run.id)}.md`, 'text/markdown;charset=utf-8');
      showToast('Отчёт сохранён', 'ok');
    } else if (act === 'stop' && btn.dataset.id) {
      this.send({ type: 'team.cancel', id: btn.dataset.id });
    } else if (act === 'show' && btn.dataset.id) {
      this.onShowAgent(btn.dataset.id);
    }
  }

  private handleInput(e: Event): void {
    const target = e.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    if (target.matches('[data-team-prompt]')) this.promptText = target.value;
    else if (target.matches('[data-anchor]')) this.anchorText = target.value;
    else if (target.matches('[data-max-iter]')) this.maxIterations = clampIterations(Number(target.value));
    else if (target.matches('[data-step-title]')) {
      const idx = Number(target.dataset.stepTitle);
      if (this.steps[idx]) this.steps = this.steps.map((s, i) => (i === idx ? { ...s, title: target.value } : s));
    }
  }

  private handleChange(e: Event): void {
    const target = e.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.matches('[data-preset-select]')) {
      const preset = store.teamPresets.find((p) => p.id === target.value);
      this.currentPresetId = target.value || undefined;
      if (preset) {
        this.selectedTopology = preset.topology;
        this.steps = structuredClone(preset.steps);
        showToast(`Применён шаблон «${preset.name}»`, 'info');
        this.render();
      }
    } else if (target.matches('[data-team-cwd]')) {
      this.cwd = target.value;
    } else if (target.matches('[data-step-employee]')) {
      const idx = Number(target.dataset.stepEmployee);
      if (!this.steps[idx]) return;
      const emp = store.agents.find((a) => a.id === target.value);
      this.steps = this.steps.map((s, i) => (i !== idx ? s : emp
        ? { ...s, agentId: emp.id, title: emp.name, executor: emp.executor, model: emp.model, effort: emp.effort, access: emp.access }
        : { ...s, agentId: undefined }));
      if (emp) this.render();
    } else if (target.matches('[data-step-executor]')) {
      const idx = Number(target.dataset.stepExecutor);
      const executor = target.value as Executor;
      if (!this.steps[idx] || !EXECUTOR_IDS.includes(executor)) return;
      this.steps = this.steps.map((s, i) => (i === idx ? { ...s, executor, model: '', effort: undefined, agentId: undefined } : s));
      const picker = this.stepPickers.get(idx);
      if (picker) { picker.setFilterExecutor(executor); picker.setValue(executor, '', undefined); }
    } else if (target.matches('[data-step-kind]')) {
      const idx = Number(target.dataset.stepKind);
      if (this.steps[idx]) this.steps = this.steps.map((s, i) => (i === idx ? { ...s, kind: target.value as StepKind } : s));
    } else if (target.matches('[data-step-produces]')) {
      const idx = Number(target.dataset.stepProduces);
      if (this.steps[idx]) this.steps = this.steps.map((s, i) => (i === idx ? { ...s, produces: target.value as ArtifactKind } : s));
    } else if (target.matches('[data-step-access]')) {
      const idx = Number(target.dataset.stepAccess);
      const access = target.value as TeamStepSpec['access'];
      if (this.steps[idx] && (access === 'read' || access === 'write')) {
        this.steps = this.steps.map((s, i) => (i === idx ? { ...s, access } : s));
      }
    }
  }

  private sendWithAck(msg: ClientMessage & { requestId: string }, okText: string, errText: string, onOk?: () => void): void {
    const answer = store.expectAck(msg.requestId);
    if (!this.send(msg)) { showToast('Нет связи с демоном', 'bad'); return; }
    void answer.then((result) => {
      if (!result.ok) { showToast(result.message ?? errText, 'bad', 6000); return; }
      if (okText) showToast(okText, 'ok');
      onOk?.();
    });
  }

  private openFolderPicker(): void {
    const content = document.createElement('div');
    content.className = 'folder-browser';
    content.innerHTML = `<div class="folder-browser-head">
        <button type="button" class="btn small" data-folder-up disabled>Наверх</button>
        <button type="button" class="btn small primary" data-folder-select disabled>Выбрать эту папку</button>
      </div>
      <p class="note" data-folder-path>${esc(this.cwd || 'Открываем каталог…')}</p>
      <div class="folder-list" data-folder-list><p class="note">Загрузка</p></div>
      ${this.projects.length ? `<div class="constructor-field"><span>Недавние проекты</span><div class="folder-list">
        ${this.projects.map((p) => `<button type="button" data-folder-quick="${esc(p)}">${icon('folder', 14)}<span>${esc(base(p))} (${esc(p)})</span></button>`).join('')}
      </div></div>` : ''}`;

    const state: FolderModalState = { root: content };
    this.folderModal = state;
    const browse = (targetPath?: string): void => {
      state.path = undefined;
      state.parent = undefined;
      content.querySelector<HTMLButtonElement>('[data-folder-up]')!.disabled = true;
      content.querySelector<HTMLButtonElement>('[data-folder-select]')!.disabled = true;
      const requestId = randomId('req');
      state.requestId = requestId;
      const listEl = content.querySelector<HTMLElement>('[data-folder-list]')!;
      if (!this.send({ type: 'folders.list', requestId, path: targetPath })) {
        state.requestId = undefined;
        listEl.innerHTML = '<p class="note">Нет связи с демоном</p>';
        return;
      }
      listEl.innerHTML = '<p class="note">Загрузка</p>';
    };

    const modal = showModal({
      title: 'Выбор папки проекта', content,
      onClose: () => { if (this.folderModal === state) this.folderModal = null; },
      actions: [{ label: 'Закрыть', onClick: (m) => m.close() }],
    });
    content.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button') : null;
      if (!btn) return;
      if (btn.matches('[data-folder-up]') && state.parent) browse(state.parent);
      else if (btn.matches('[data-folder-enter]') && btn.dataset.folderEnter) browse(btn.dataset.folderEnter);
      else if (btn.matches('[data-folder-select]') && state.path) { this.cwd = state.path; this.render(); modal.close(); }
      else if (btn.matches('[data-folder-quick]') && btn.dataset.folderQuick) { this.cwd = btn.dataset.folderQuick; this.render(); modal.close(); }
    });
    browse(this.cwd || undefined);
  }

  private startTeamRun(): void {
    const prompt = this.promptText.trim();
    if (!prompt) return showToast('Опишите задачу для команды', 'warn');
    if (!this.steps.length) return showToast('Добавьте хотя бы один этап', 'warn');
    if (!this.cwd) return showToast('Выберите папку проекта', 'warn');
    if (this.el.querySelector('[data-step-model-mount] .model-custom-input[aria-invalid="true"]')) {
      return showToast('Проверьте название своей модели в одном из этапов', 'warn');
    }
    const steps: TeamStepSpec[] = this.steps.map((step, idx) => {
      const picked = this.stepPickers.get(idx)?.getValue();
      const copy = structuredClone(step);
      return picked ? { ...copy, executor: picked.executor, model: picked.model, effort: picked.effort } : copy;
    });
    const run: NewTeamRun = {
      prompt, cwd: this.cwd, topology: this.selectedTopology, anchor: this.anchorText.trim() || undefined,
      maxIterations: this.selectedTopology === 'critic-loop' ? clampIterations(this.maxIterations) : undefined,
      steps, presetId: this.currentPresetId,
    };
    this.sendWithAck({ type: 'team.start', run, requestId: randomId('req') }, 'Конвейер запущен', 'Конвейер не запущен', () => this.setSubview('runs'));
  }

  private promptSavePreset(): void {
    const content = document.createElement('div');
    content.innerHTML = `<label class="constructor-field"><span>Название шаблона</span><input type="text" data-preset-name maxlength="80" value="Мой конвейер" /></label>`;
    showModal({
      title: 'Сохранить шаблон', content,
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        { label: 'Сохранить', kind: 'primary', onClick: (m) => {
          const name = content.querySelector<HTMLInputElement>('[data-preset-name]')!.value.trim();
          if (!name) return showToast('Введите название шаблона', 'warn');
          const preset: WorkflowPreset = { id: randomId('preset'), name, description: TOPOLOGY_META[this.selectedTopology].name, topology: this.selectedTopology, steps: structuredClone(this.steps) };
          this.sendWithAck({ type: 'preset.save', preset, requestId: randomId('req') }, `Шаблон «${name}» сохранён`, 'Шаблон не сохранён', () => { this.currentPresetId = preset.id; m.close(); });
        } },
      ],
    });
  }

  private promptDeletePreset(): void {
    const id = this.currentPresetId;
    if (!id) return;
    const presetName = store.teamPresets.find((p) => p.id === id)?.name ?? '';
    showModal({
      title: 'Удалить шаблон?',
      content: `<p class="note">Шаблон «${esc(presetName)}» будет удалён. История запусков останется без изменений.</p>`,
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        { label: 'Удалить', kind: 'danger', onClick: (m) => {
          this.sendWithAck({ type: 'preset.delete', id, requestId: randomId('req') }, 'Шаблон удалён', 'Шаблон не удалён', () => { this.currentPresetId = undefined; this.render(); m.close(); });
        } },
      ],
    });
  }

  private promptResumeStep(runId: string, fromStep: number): void {
    const step = this.teamRuns.find((r) => r.id === runId)?.steps[fromStep];
    if (!step) return;
    const content = document.createElement('div');
    content.innerHTML = `<p class="note">Запуск продолжится с <strong>шага ${fromStep + 1} («${esc(step.title)}»)</strong>. Готовые шаги не перезапускаются.</p>
      <div class="constructor-field"><span>Модель шага (при необходимости замените)</span><div data-resume-model></div></div>`;
    const picker = modelSelect({
      container: content.querySelector<HTMLElement>('[data-resume-model]')!, send: this.send,
      initialExecutor: step.executor, initialModel: step.model, initialEffort: step.effort, showUnified: true,
    });
    showModal({
      title: `Продолжить с шага ${fromStep + 1}`, content, onClose: () => picker.destroy(),
      actions: [
        { label: 'Отмена', onClick: (m) => m.close() },
        { label: 'Продолжить', kind: 'primary', onClick: (m) => {
          const value = picker.getValue();
          const changed = value.executor !== step.executor || value.model !== step.model || (value.effort ?? '') !== (step.effort ?? '');
          this.sendWithAck(
            { type: 'team.resume', id: runId, fromStep, requestId: randomId('req'), override: changed ? value : undefined },
            `Запуск продолжается с шага ${fromStep + 1}`, 'Не удалось продолжить', () => m.close(),
          );
        } },
      ],
    });
  }
}
