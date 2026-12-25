import {
  DEFAULT_ADVANCED,
  describeModel,
  EXECUTOR_IDS,
  MCP_IDS,
  ROLE_LABEL,
  type Activity,
  type AgentProfile,
  type AgentProfileDraft,
  type AgentRoleId,
  type AgentState,
  type Appearance,
  type ClientMessage,
  type Executor,
  type LogEntry,
  type McpId,
  type Source,
} from '@land/protocol';
import { openAgentConstructor } from './agent-constructor';
import { icon, type IconName } from './icons';
import { store } from './store';
import { esc, showModal, showToast } from './ui-kit';
import { downloadBlob, formatCountdown, providerLabel, providerShort, randomId } from './utils';

export type Tab = 'office' | 'tasks' | 'team' | 'dns' | 'settings' | 'updates';

type WorkspaceTab = 'tasks' | 'team' | 'office';
type DrawerTab = 'settings' | 'dns' | 'updates';

const WORKSPACE_TABS: readonly WorkspaceTab[] = ['tasks', 'team', 'office'];
const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_AGENT_NAME_LEN = 120;
const MAX_MODEL_ID_LEN = 200;
const BACKSTORY_PREVIEW_THRESHOLD = 80;
const TICK_INTERVAL_MS = 5000;
const MIN_PANEL_WIDTH = 380;
const MAX_PANEL_WIDTH = 1100;
const PANEL_VIEWPORT_MARGIN = 180;
const PANEL_RESIZE_STEP = 40;
const PANEL_WIDTH_KEY = 'land-panel-width';
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

const EXECUTOR_SET: ReadonlySet<string> = new Set(EXECUTOR_IDS);
const VALID_ROLES: ReadonlySet<string> = new Set(Object.keys(ROLE_LABEL));
const VALID_ACCESSORIES: ReadonlySet<string> = new Set([
  'none',
  'glasses',
  'headphones',
  'scarf',
  'cap',
  'badge',
]);
const MCP_SET: ReadonlySet<string> = new Set(MCP_IDS);

const ACTIVITY_LABEL: Record<Activity, string> = {
  think: 'думает',
  write: 'пишет код',
  read: 'читает файлы',
  bash: 'выполняет команду',
  web: 'ищет в сети',
  plan: 'планирует',
  talk: 'на встрече',
  wait: 'ждёт ответа',
  idle: 'свободен',
};

const TAB_META: Record<WorkspaceTab, { label: string; iconName: IconName }> = {
  tasks: { label: 'Разговоры', iconName: 'chat' },
  team: { label: 'Команда', iconName: 'team' },
  office: { label: 'Сотрудники', iconName: 'users' },
};

const DRAWER_META: Record<DrawerTab, { title: string; wide: boolean }> = {
  settings: { title: 'Настройки', wide: true },
  dns: { title: 'DNS', wide: true },
  updates: { title: 'Обновления', wide: false },
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const isWorkspaceTab = (tab: Tab): tab is WorkspaceTab =>
  tab === 'tasks' || tab === 'team' || tab === 'office';

const isDrawerTab = (tab: Tab): tab is DrawerTab =>
  tab === 'settings' || tab === 'dns' || tab === 'updates';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sourceLabel = (source: Source): string => {
  if (source === 'demo') return 'Демо';
  return EXECUTOR_SET.has(source) ? providerShort(source as Executor) : String(source);
};

const sourceClass = (source: Source): string => {
  if (source === 'demo' || EXECUTOR_SET.has(source)) return source;
  return 'ollama';
};

const formatAgo = (ts: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} с`;
  if (s < 3600) return `${Math.round(s / 60)} мин`;
  return `${Math.round(s / 3600)} ч`;
};

const providersHint = (): string => EXECUTOR_IDS.map((id) => providerLabel(id)).join(', ');

const sanitizeFileName = (name: string): string => {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9а-яё_-]/gi, '_');
  return `agent-${cleaned || 'profile'}.json`;
};

function parseImportedAppearance(raw: unknown): Appearance {
  if (!isPlainObject(raw)) {
    return { outfit: '#1d6346', accessory: 'none' };
  }
  const outfit =
    typeof raw.outfit === 'string' && HEX_COLOR_RE.test(raw.outfit) ? raw.outfit : '#1d6346';
  const accessory =
    typeof raw.accessory === 'string' && VALID_ACCESSORIES.has(raw.accessory)
      ? (raw.accessory as Appearance['accessory'])
      : 'none';
  return { outfit, accessory };
}

function parseAgentImport(raw: unknown): { draft?: AgentProfileDraft; error?: string } {
  if (!isPlainObject(raw)) {
    return { error: 'Файл должен содержать JSON-объект профиля сотрудника' };
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > MAX_AGENT_NAME_LEN) {
    return { error: 'Укажите корректное имя сотрудника' };
  }

  if (typeof raw.executor !== 'string' || !EXECUTOR_SET.has(raw.executor)) {
    return { error: `Укажите поддерживаемого провайдера: ${providersHint()}` };
  }

  if (typeof raw.role !== 'string' || !VALID_ROLES.has(raw.role)) {
    return { error: 'Указана недопустимая роль сотрудника' };
  }

  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model || model.length > MAX_MODEL_ID_LEN) {
    return { error: 'Укажите корректное название модели' };
  }

  const mcp: McpId[] = Array.isArray(raw.mcp)
    ? raw.mcp.filter((item): item is McpId => typeof item === 'string' && MCP_SET.has(item))
    : [];

  const advanced = isPlainObject(raw.advanced)
    ? (structuredClone(raw.advanced) as unknown as AgentProfileDraft['advanced'])
    : structuredClone(DEFAULT_ADVANCED);

  const draft: AgentProfileDraft = {
    name,
    role: raw.role as AgentRoleId,
    ...(typeof raw.roleTitle === 'string' && raw.roleTitle.trim()
      ? { roleTitle: raw.roleTitle.trim() }
      : {}),
    goal: typeof raw.goal === 'string' ? raw.goal : '',
    backstory: typeof raw.backstory === 'string' ? raw.backstory : '',
    expectedOutputFormat:
      typeof raw.expectedOutputFormat === 'string' ? raw.expectedOutputFormat : '',
    executor: raw.executor as Executor,
    model,
    ...(typeof raw.effort === 'string' && raw.effort.trim() ? { effort: raw.effort.trim() } : {}),
    access: raw.access === 'write' ? 'write' : 'read',
    appearance: parseImportedAppearance(raw.appearance),
    mcp,
    advanced,
  };

  return { draft };
}

function renderAgentStatusBadge(agentId: string, states: Map<string, AgentState>): string {
  const active = states.get(agentId);
  if (!active) {
    return '<span class="badge badge-muted">Свободен</span>';
  }
  if (active.activity === 'idle') {
    return '<span class="badge badge-muted">Ожидает</span>';
  }
  return `<span class="badge badge-info">${esc(ACTIVITY_LABEL[active.activity])}</span>`;
}

function renderCooldownBadge(executor: Executor): string {
  const snap = store.getProviderQuota(executor);
  if (!snap || typeof snap.cooldownUntil !== 'number') return '';
  const now = Date.now();
  if (snap.cooldownUntil <= now) return '';
  return `<span class="badge failed">${icon('pause', 11)}<span>Пауза ${esc(formatCountdown(snap.cooldownUntil, now))}</span></span>`;
}

function renderProfileCard(
  agent: AgentProfile,
  states: Map<string, AgentState>,
  expanded: boolean,
): string {
  const ex = EXECUTOR_SET.has(agent.executor) ? agent.executor : 'ollama';
  const modelInfo = describeModel(ex, agent.model);
  const effortSuffix = agent.effort ? ` (${agent.effort})` : '';
  const modelBadgeText = `${modelInfo.label}${effortSuffix}`;
  const avatarLetter = (agent.name.trim()[0] || 'A').toUpperCase();
  const roleText = agent.roleTitle || ROLE_LABEL[agent.role] || agent.role;
  const backstoryText = agent.backstory || agent.goal;
  const hasLongBackstory = agent.backstory.length > BACKSTORY_PREVIEW_THRESHOLD;

  return `
    <div class="agent-card" data-agent-id="${esc(agent.id)}">
      <div class="agent-card-head">
        <div class="agent-avatar avatar-${esc(ex)}" title="${esc(providerLabel(ex))}" aria-hidden="true">${esc(avatarLetter)}</div>
        <div class="agent-card-title-group">
          <div class="agent-card-name">${esc(agent.name)}</div>
          <div class="agent-card-pills">
            <span class="role-pill">${esc(roleText)}</span>
            <span class="provider-tag ${esc(ex)}" data-provider="${esc(ex)}">${esc(providerShort(ex))}</span>
            <span class="badge model">${esc(modelBadgeText)}</span>
            <span class="badge mcp">${agent.mcp.length}/${MCP_IDS.length} MCP</span>
            ${renderCooldownBadge(ex)}
            ${renderAgentStatusBadge(agent.id, states)}
          </div>
        </div>
      </div>

      ${
        backstoryText
          ? `
        <div class="agent-card-backstory">
          <div class="backstory-preview ${expanded ? 'expanded' : ''}" id="backstory-${esc(agent.id)}" data-backstory="${esc(agent.id)}">
            ${esc(backstoryText)}
          </div>
          ${
            hasLongBackstory
              ? `<button type="button" class="backstory-toggle" data-toggle-backstory="${esc(agent.id)}" aria-expanded="${expanded}" aria-controls="backstory-${esc(agent.id)}">${expanded ? 'Свернуть' : 'Подробнее'}</button>`
              : ''
          }
        </div>
      `
          : ''
      }

      <div class="agent-card-actions">
        <button type="button" class="card-btn primary" data-act="assign" data-agent-id="${esc(agent.id)}">${icon('chat', 13)}<span>Поручить</span></button>
        <button type="button" class="card-btn" data-act="join-team" data-agent-id="${esc(agent.id)}">${icon('team', 13)}<span>В команду</span></button>
        <button type="button" class="card-btn" data-act="focus" data-agent-id="${esc(agent.id)}" aria-label="Показать в офисе: ${esc(agent.name)}">${icon('eye', 13)}<span>В офисе</span></button>
        <button type="button" class="card-btn" data-act="edit" data-agent-id="${esc(agent.id)}">${icon('edit', 13)}<span>Изменить</span></button>
        <button type="button" class="card-btn" data-act="duplicate" data-agent-id="${esc(agent.id)}">${icon('copy', 13)}<span>Дублировать</span></button>
        <button type="button" class="card-btn" data-act="export" data-agent-id="${esc(agent.id)}">${icon('download', 13)}<span>Экспорт</span></button>
        <button type="button" class="card-btn btn danger small" data-act="delete" data-agent-id="${esc(agent.id)}">${icon('trash', 13)}<span>Удалить</span></button>
      </div>
    </div>
  `;
}

function renderSessionRow(agent: AgentState, selected?: string): string {
  const isSelected = agent.id === selected;
  const exClass = sourceClass(agent.source);
  const modelLabel = describeModel(agent.source, agent.model).label;
  const effortText = agent.effort ? ` ${agent.effort}` : '';
  const metaParts = [
    sourceLabel(agent.source),
    `${modelLabel}${effortText}`,
    `${formatAgo(agent.updatedAt)} назад`,
  ];

  return `
    <div class="agent ${isSelected ? 'sel' : ''} ${agent.parentId ? 'sub' : ''} ${esc(agent.activity)}" data-id="${esc(agent.id)}" role="button" tabindex="0" aria-pressed="${isSelected}">
      <span class="dot ${esc(exClass)}" aria-hidden="true"></span>
      <div class="info">
        <div class="title">${esc(agent.title)}</div>
        <div class="meta">${esc(ACTIVITY_LABEL[agent.activity])}${agent.detail ? `, ${esc(agent.detail)}` : ''}</div>
        <div class="meta dim">${agent.taskId ? `${icon('pin', 12)} ` : ''}${esc(metaParts.join(', '))}</div>
      </div>
    </div>
  `;
}

function renderJournal(
  selected: string | undefined,
  states: Map<string, AgentState>,
  logs: Map<string, LogEntry[]>,
): string {
  if (!selected || !states.has(selected)) return '';
  const agent = states.get(selected)!;
  const entries = logs.get(selected) ?? [];
  const modelLabel = describeModel(agent.source, agent.model).label;
  const items = entries
    .map((entry) => {
      const author =
        entry.kind === 'user' ? 'Вы' : entry.kind === 'assistant' ? 'Агент' : 'Событие';
      return `
        <div class="entry ${esc(entry.kind)}">
          <span>${esc(new Date(entry.at).toLocaleTimeString('ru-RU'))}, ${author}</span>
          ${esc(entry.text)}
        </div>
      `;
    })
    .join('');

  return `
    <div class="agent-journal">
      <div class="journal-head">
        <h3 class="journal-title">Журнал: ${esc(agent.title)}</h3>
        <span class="badge model">${esc(modelLabel)}</span>
      </div>
      ${
        agent.taskId
          ? '<button type="button" data-conversation>Открыть разговор и ответить</button>'
          : '<p class="note journal-note">Наблюдаемая сессия: ответы доступны в приложении агента</p>'
      }
      <div class="log">${items || '<p class="empty">Пока записей нет</p>'}</div>
    </div>
  `;
}

function renderTabButton(tab: WorkspaceTab): string {
  const meta = TAB_META[tab];
  const isDefault = tab === 'tasks';
  const badgeHtml = tab === 'office' ? '' : '<b data-badge hidden></b>';
  return `<button type="button" role="tab" id="sidebar-tab-${tab}" data-tab="${tab}" aria-controls="sidebar-panel-${tab}" aria-selected="${isDefault}" tabindex="${isDefault ? '0' : '-1'}" class="${isDefault ? 'on' : ''}">${icon(meta.iconName, 15)}<span>${meta.label}</span>${badgeHtml}</button>`;
}

/**
 * Workspace sidebar with 3-tab ARIA tablist («Разговоры», «Команда», «Сотрудники»)
 * and accessible slide-over drawers for Settings, DNS, and Updates.
 */
export class Sidebar {
  private renderRafId: number | null = null;
  private destroyed = false;
  private online = false;
  private count = 0;
  private running = 0;
  private meeting = 0;
  private tab: WorkspaceTab = 'tasks';
  private activeDrawer: DrawerTab | null = null;
  private drawerOpener: HTMLElement | null = null;
  private pointerDownOnBackdrop = false;

  private readonly root: HTMLElement;
  private readonly head: HTMLElement;
  private readonly el: HTMLElement;
  private readonly importInput: HTMLInputElement;
  private readonly drawerBackdrop: HTMLElement;
  private readonly drawerPanel: HTMLElement;
  private readonly drawerTitle: HTMLElement;
  private readonly drawerCloseBtn: HTMLButtonElement;
  private readonly statusEl: HTMLElement;
  private readonly tabButtons: Map<WorkspaceTab, HTMLButtonElement>;

  readonly tasksPane: HTMLElement;
  readonly teamPane: HTMLElement;
  readonly dnsPane: HTMLElement;
  readonly settingsPane: HTMLElement;
  readonly updatesPane: HTMLElement;

  onConversation?: (id: string) => void;
  onFocusAgent?: (agentId: string) => void;
  onAssignTask?: (agent: AgentProfile) => void;
  onJoinTeam?: (agent: AgentProfile) => void;
  onTabChange?: (tab: WorkspaceTab) => void;
  onOpenSettingsSection?: (section: string) => boolean | void;
  onDrawerChange?: (drawer: DrawerTab | null) => void;

  private onPick: (id: string) => void;
  private send?: (m: ClientMessage) => boolean;
  private last?: [Map<string, AgentState>, Map<string, LogEntry[]>, string | undefined];
  private expandedBackstories = new Set<string>();
  private employeeFilter: Executor | 'all' = 'all';
  private painted = new WeakMap<HTMLElement, string>();
  private unsubAgents: () => void;
  private unsubQuotas: () => void;
  private tickTimer: number;

  constructor(
    root: HTMLElement,
    onPick: (id: string) => void,
    send?: (m: ClientMessage) => boolean,
  ) {
    this.root = root;
    this.onPick = onPick;
    this.send = send;

    root.innerHTML = `
      <div class="panel-resizer" role="separator" tabindex="0" aria-label="Ширина рабочей панели" aria-orientation="vertical" aria-valuemin="${MIN_PANEL_WIDTH}" aria-valuemax="${MAX_PANEL_WIDTH}" aria-valuenow="560"></div>
      <div class="head">
        <header>
          <h1>Рабочая панель</h1>
          <div class="status off" role="status" aria-live="polite">Нет связи</div>
        </header>
        <div class="tabs" role="tablist" aria-label="Разделы рабочей панели">
          ${WORKSPACE_TABS.map(renderTabButton).join('')}
        </div>
      </div>
      <div class="pane tasks" id="sidebar-panel-tasks" role="tabpanel" aria-labelledby="sidebar-tab-tasks"></div>
      <div class="pane team" id="sidebar-panel-team" role="tabpanel" aria-labelledby="sidebar-tab-team" hidden></div>
      <div class="pane office" id="sidebar-panel-office" role="tabpanel" aria-labelledby="sidebar-tab-office" hidden></div>
      <input type="file" accept=".json,application/json" data-agent-import-input hidden />
    `;

    this.head = root.querySelector<HTMLElement>('.head')!;
    this.statusEl = this.head.querySelector<HTMLElement>('.status')!;
    this.tasksPane = root.querySelector<HTMLElement>('.pane.tasks')!;
    this.teamPane = root.querySelector<HTMLElement>('.pane.team')!;
    this.el = root.querySelector<HTMLElement>('.pane.office')!;
    this.importInput = root.querySelector<HTMLInputElement>('[data-agent-import-input]')!;

    this.tabButtons = new Map<WorkspaceTab, HTMLButtonElement>();
    for (const key of WORKSPACE_TABS) {
      this.tabButtons.set(key, this.head.querySelector<HTMLButtonElement>(`[data-tab="${key}"]`)!);
    }

    const drawer = this.buildDrawer();
    this.drawerBackdrop = drawer.backdrop;
    this.drawerPanel = drawer.panel;
    this.drawerTitle = drawer.title;
    this.drawerCloseBtn = drawer.closeBtn;
    this.settingsPane = drawer.settingsPane;
    this.dnsPane = drawer.dnsPane;
    this.updatesPane = drawer.updatesPane;

    this.initResizer();
    this.bindEvents();
    this.updateHead();

    this.unsubAgents = store.on('agents', () => {
      this.updateAgents();
    });
    this.unsubQuotas = store.on('quotas', () => {
      if (this.tab === 'office' && !this.activeDrawer) this.updateAgents();
    });

    this.tickTimer = window.setInterval(() => {
      if (this.last && this.tab === 'office' && !this.activeDrawer) {
        this.render(...this.last);
      }
    }, TICK_INTERVAL_MS);
  }

  private buildDrawer() {
    const backdrop = document.createElement('div');
    backdrop.className = 'drawer-backdrop';
    backdrop.hidden = true;
    backdrop.innerHTML = `
      <div class="drawer drawer-wide" role="dialog" aria-modal="true" aria-labelledby="sidebar-drawer-title">
        <div class="drawer-head">
          <h2 id="sidebar-drawer-title">Настройки</h2>
          <button type="button" class="modal-close" data-drawer-close aria-label="Закрыть">${icon('close', 16)}</button>
        </div>
        <div class="drawer-body">
          <div class="pane settings" hidden></div>
          <div class="pane dns" hidden></div>
          <div class="pane updates" hidden></div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    return {
      backdrop,
      panel: backdrop.querySelector<HTMLElement>('.drawer')!,
      title: backdrop.querySelector<HTMLElement>('#sidebar-drawer-title')!,
      closeBtn: backdrop.querySelector<HTMLButtonElement>('[data-drawer-close]')!,
      settingsPane: backdrop.querySelector<HTMLElement>('.pane.settings')!,
      dnsPane: backdrop.querySelector<HTMLElement>('.pane.dns')!,
      updatesPane: backdrop.querySelector<HTMLElement>('.pane.updates')!,
    };
  }

  private initResizer(): void {
    const resize = this.root.querySelector<HTMLElement>('.panel-resizer')!;
    const setWidth = (width: number) => {
      const clamped = Math.round(
        Math.max(MIN_PANEL_WIDTH, Math.min(width, window.innerWidth - PANEL_VIEWPORT_MARGIN, MAX_PANEL_WIDTH)),
      );
      this.root.style.setProperty('--panel-width', `${clamped}px`);
      resize.setAttribute('aria-valuenow', String(clamped));
      try {
        localStorage.setItem(PANEL_WIDTH_KEY, String(clamped));
      } catch {
        // Storage can be unavailable in private browsing contexts.
      }
    };

    try {
      const saved = Number(localStorage.getItem(PANEL_WIDTH_KEY));
      if (saved) setWidth(saved);
    } catch {
      // Ignore storage read errors.
    }

    resize.addEventListener('pointerdown', (e) => {
      resize.setPointerCapture(e.pointerId);
    });
    resize.addEventListener('pointermove', (e) => {
      if (resize.hasPointerCapture(e.pointerId)) {
        setWidth(this.root.getBoundingClientRect().right - e.clientX);
      }
    });
    resize.addEventListener('pointerup', (e) => {
      if (resize.hasPointerCapture(e.pointerId)) {
        resize.releasePointerCapture(e.pointerId);
      }
    });
    resize.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setWidth(this.root.clientWidth + (e.key === 'ArrowLeft' ? PANEL_RESIZE_STEP : -PANEL_RESIZE_STEP));
      }
    });
  }

  setSend(send: (m: ClientMessage) => boolean): void {
    this.send = send;
  }

  show(tab: Tab): void {
    if (isDrawerTab(tab)) {
      this.openDrawer(tab);
      return;
    }

    this.closeDrawers();
    this.setWorkspaceTab(tab);
  }

  openTab(tab: Tab): void {
    this.show(tab);
  }

  openSettings(section?: string): void {
    this.openDrawer('settings');
    if (!section) return;
    if (this.onOpenSettingsSection?.(section)) return;
    this.activateSettingsSectionButton(section);
  }

  openDrawer(tab: DrawerTab): void {
    if (!this.activeDrawer) {
      this.drawerOpener =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    if (tab === 'dns') {
      const handledByCallback = this.onOpenSettingsSection?.('dns') === true;
      const handledByButton = !handledByCallback && this.activateSettingsSectionButton('dns');
      if (handledByCallback || handledByButton) {
        this.presentDrawer('settings');
        return;
      }
      this.dnsPane.dispatchEvent(new Event('dns-open'));
    }

    this.presentDrawer(tab);
  }

  private isDrawerOpen(): boolean {
    return this.activeDrawer !== null || !this.drawerBackdrop.hidden;
  }

  closeDrawers(): void {
    if (!this.isDrawerOpen()) return;
    this.activeDrawer = null;
    this.drawerBackdrop.hidden = true;
    this.settingsPane.hidden = true;
    this.dnsPane.hidden = true;
    this.updatesPane.hidden = true;
    this.onDrawerChange?.(null);

    const opener = this.drawerOpener;
    this.drawerOpener = null;
    if (opener && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
  }

  private presentDrawer(tab: DrawerTab): void {
    const meta = DRAWER_META[tab];
    this.activeDrawer = tab;
    this.drawerTitle.textContent = meta.title;
    this.drawerPanel.classList.toggle('drawer-wide', meta.wide);

    this.settingsPane.hidden = tab !== 'settings';
    this.dnsPane.hidden = tab !== 'dns';
    this.updatesPane.hidden = tab !== 'updates';
    this.drawerBackdrop.hidden = false;

    this.onDrawerChange?.(tab);
    this.drawerCloseBtn.focus({ preventScroll: true });
  }

  private activateSettingsSectionButton(section: string): boolean {
    const escaped =
      typeof CSS !== 'undefined' && CSS.escape
        ? CSS.escape(section)
        : section.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!escaped) return false;
    const selector = `[data-sec="${escaped}"], [data-section="${escaped}"], [data-settings-section="${escaped}"]`;
    const btn = this.settingsPane.querySelector<HTMLButtonElement>(selector);
    if (!btn) return false;
    btn.click();
    return true;
  }

  private setWorkspaceTab(tab: WorkspaceTab): void {
    const changed = this.tab !== tab;
    this.tab = tab;
    this.tasksPane.hidden = tab !== 'tasks';
    this.teamPane.hidden = tab !== 'team';
    this.el.hidden = tab !== 'office';
    this.updateHead();
    if (tab === 'office' && this.last) {
      this.render(...this.last);
    }
    if (changed) {
      this.onTabChange?.(tab);
    }
  }

  setMeeting(n: number): void {
    if (n === this.meeting) return;
    this.meeting = n;
    this.updateHead();
  }

  setRunning(n: number): void {
    if (n === this.running) return;
    this.running = n;
    this.updateHead();
  }

  setOnline(online: boolean): void {
    this.online = online;
    this.updateHead();
    if (this.last) this.render(...this.last);
  }

  selectAgent(id: string | undefined): void {
    if (!this.last) return;
    this.render(this.last[0], this.last[1], id);
  }

  updateAgents(): void {
    if (this.last) {
      this.render(...this.last);
    }
  }

  openNewTask(): void {
    this.show('tasks');
    const newBtn = this.tasksPane.querySelector<HTMLButtonElement>(
      '[data-new-task], [data-act="new-task"], .board-toolbar button',
    );
    newBtn?.click();
  }

  scheduleRender(
    states: Map<string, AgentState>,
    logs: Map<string, LogEntry[]>,
    selected?: string,
  ): void {
    if (this.destroyed) return;
    this.last = [states, logs, selected];
    if (this.renderRafId !== null) return;
    this.renderRafId = requestAnimationFrame(() => {
      this.renderRafId = null;
      if (this.destroyed || !this.last) return;
      this.render(...this.last);
    });
  }

  render(
    states: Map<string, AgentState>,
    logs: Map<string, LogEntry[]>,
    selected?: string,
  ): void {
    this.last = [states, logs, selected];
    this.count = states.size;
    this.updateHead();

    const profiles = store.agents;
    const presentExecutors = [...new Set(profiles.map((a) => a.executor))].filter((ex) => EXECUTOR_SET.has(ex));
    if (this.employeeFilter !== 'all' && !presentExecutors.includes(this.employeeFilter)) {
      this.employeeFilter = 'all';
    }
    const filterChipsHtml = profiles.length > 3 && presentExecutors.length > 1
      ? `<div class="chips-row" role="group" aria-label="Фильтр сотрудников по провайдеру">
          <button type="button" class="role-chip" data-emp-filter="all" aria-pressed="${this.employeeFilter === 'all'}">Все (${profiles.length})</button>
          ${presentExecutors.map((ex) => `<button type="button" class="role-chip" data-emp-filter="${esc(ex)}" aria-pressed="${this.employeeFilter === ex}">${esc(providerShort(ex))}</button>`).join('')}
        </div>`
      : '';
    const visibleProfiles = this.employeeFilter === 'all'
      ? profiles
      : profiles.filter((agent) => agent.executor === this.employeeFilter);
    const cardsHtml =
      visibleProfiles.length > 0
        ? `<div class="tasks">${visibleProfiles
            .map((agent) =>
              renderProfileCard(agent, states, this.expandedBackstories.has(agent.id)),
            )
            .join('')}</div>`
        : profiles.length > 0
          ? '<div class="empty note employees-empty">Нет сотрудников для выбранного провайдера.</div>'
          : `
          <div class="empty note employees-empty">
            Сотрудников пока нет. Создайте нового специалиста или импортируйте готовый профиль в формате JSON.
          </div>
        `;

    const rosterHtml = `
      <div class="employees-panel">
        <div class="employees-head">
          <h2 class="employees-title">Сотрудники</h2>
          <div class="agent-card-actions">
            <button type="button" class="btn small" data-act="import-agent">${icon('upload', 14)}<span>Импорт JSON</span></button>
            <button type="button" class="btn primary small" data-act="create-agent">${icon('plus', 14)}<span>Создать сотрудника</span></button>
          </div>
        </div>
        ${filterChipsHtml}
        ${cardsHtml}
      </div>
    `;

    const sessionsHtml = this.buildSessionsHtml(states, selected);
    const journalHtml = renderJournal(selected, states, logs);

    const focusedId = this.el.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id
      : undefined;

    const top = this.el.scrollTop;
    this.region('journal').hidden = !journalHtml;
    this.patch(this.region('journal'), journalHtml);
    this.patch(this.region('roster'), rosterHtml);
    this.patch(this.region('sessions'), sessionsHtml);
    this.el.scrollTop = top;

    if (focusedId) {
      [...this.el.querySelectorAll<HTMLElement>('[data-id]')]
        .find((row) => row.dataset.id === focusedId)
        ?.focus({ preventScroll: true });
    }
  }

  private buildSessionsHtml(states: Map<string, AgentState>, selected?: string): string {
    let html = `<h3>Активные сессии (${states.size})</h3>`;

    if (!states.size) {
      html += `<p class="empty">${
        this.online
          ? `В офисе пока никого нет. Запустите задачу или сессию в ${esc(providersHint())}.`
          : 'Нет связи с демоном. Проверьте, что сервер запущен.'
      }</p>`;
      return html;
    }

    const byProject = new Map<string, AgentState[]>();
    for (const agent of states.values()) {
      const key = agent.project || 'Без проекта';
      byProject.set(key, [...(byProject.get(key) ?? []), agent]);
    }

    for (const [project, list] of [...byProject].sort()) {
      html += `<h3>${esc(project)}</h3>`;
      const sorted = list.sort(
        (a, b) => Number(!!a.parentId) - Number(!!b.parentId) || b.updatedAt - a.updatedAt,
      );
      html += sorted.map((agent) => renderSessionRow(agent, selected)).join('');
    }

    return html;
  }

  private region(name: 'journal' | 'roster' | 'sessions'): HTMLElement {
    let el = this.el.querySelector<HTMLElement>(`:scope > [data-region="${name}"]`);
    if (!el) {
      if (!this.el.querySelector(':scope > [data-region]')) this.el.innerHTML = '';
      el = document.createElement('div');
      el.dataset.region = name;
      const order = ['journal', 'roster', 'sessions'];
      const after = [...this.el.querySelectorAll<HTMLElement>(':scope > [data-region]')].find(
        (node) => order.indexOf(node.dataset.region!) > order.indexOf(name),
      );
      this.el.insertBefore(el, after ?? null);
    }
    return el;
  }

  private patch(el: HTMLElement, html: string): void {
    if (this.painted.get(el) === html) return;
    this.painted.set(el, html);
    el.innerHTML = html;
  }

  private updateHead(): void {
    this.statusEl.className = `status ${this.online ? 'on' : 'off'}`;
    this.statusEl.textContent = this.online ? `${this.count} в офисе` : 'Нет связи';

    for (const key of WORKSPACE_TABS) {
      const btn = this.tabButtons.get(key)!;
      const active = this.tab === key;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;

      const badge = btn.querySelector<HTMLElement>('[data-badge]');
      if (!badge) continue;
      const count = key === 'tasks' ? this.running : key === 'team' ? this.meeting : 0;
      badge.hidden = count <= 0;
      badge.textContent = count > 0 ? String(count) : '';
    }
  }

  private isEscapeKey(e: KeyboardEvent): boolean {
    return e.key === 'Escape' || e.key === 'Esc' || e.code === 'Escape';
  }

  private handleDrawerEscape = (e: KeyboardEvent): void => {
    if (!this.isDrawerOpen()) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.isComposing || e.defaultPrevented) return;
    if (!this.isEscapeKey(e)) return;

    e.preventDefault();
    this.closeDrawers();
  };

  private handleDocumentKeydown = (e: KeyboardEvent): void => {
    if (!this.isDrawerOpen()) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.isComposing) return;

    if (this.isEscapeKey(e)) {
      if (e.defaultPrevented) return;
      e.preventDefault();
      this.closeDrawers();
      return;
    }

    if (e.key === 'Tab') {
      this.trapDrawerFocus(e);
    }
  };

  private trapDrawerFocus(e: KeyboardEvent): void {
    const focusables = [...this.drawerPanel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
      (el) => !el.hidden && el.offsetParent !== null,
    );
    if (!focusables.length) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;

    if (e.shiftKey && (active === first || !this.drawerPanel.contains(active))) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!e.shiftKey && (active === last || !this.drawerPanel.contains(active))) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    }
  }

  private bindEvents(): void {
    const tablist = this.head.querySelector<HTMLElement>('[role="tablist"]')!;

    tablist.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]');
      const key = btn?.dataset.tab as Tab | undefined;
      if (key) this.show(key);
    });

    tablist.addEventListener('keydown', (e) => {
      const idx = WORKSPACE_TABS.indexOf(this.tab);
      let nextIdx = -1;

      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % WORKSPACE_TABS.length;
      else if (e.key === 'ArrowLeft')
        nextIdx = (idx - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = WORKSPACE_TABS.length - 1;
      else return;

      e.preventDefault();
      const nextTab = WORKSPACE_TABS[nextIdx];
      this.setWorkspaceTab(nextTab);
      this.tabButtons.get(nextTab)?.focus();
    });

    this.drawerCloseBtn.addEventListener('click', () => this.closeDrawers());

    this.drawerBackdrop.addEventListener('pointerdown', (e) => {
      this.pointerDownOnBackdrop = e.target === this.drawerBackdrop;
    });

    this.drawerBackdrop.addEventListener('click', (e) => {
      if (this.pointerDownOnBackdrop && e.target === this.drawerBackdrop) {
        this.closeDrawers();
      }
      this.pointerDownOnBackdrop = false;
    });

    this.drawerBackdrop.addEventListener('keydown', this.handleDrawerEscape, true);
    document.addEventListener('keydown', this.handleDocumentKeydown);

    this.importInput.addEventListener('change', () => {
      const file = this.importInput.files?.[0];
      this.importInput.value = '';
      if (file) void this.importAgentFile(file);
    });

    this.el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
      if (!row || e.target !== row) return;
      e.preventDefault();
      this.onPick(row.dataset.id!);
    });

    this.el.addEventListener('click', (e) => this.handleOfficeClick(e));
  }

  private handleOfficeClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;

    const filterBtn = target.closest<HTMLButtonElement>('[data-emp-filter]');
    if (filterBtn) {
      const val = filterBtn.dataset.empFilter;
      if (val === 'all' || (val && EXECUTOR_SET.has(val))) {
        this.employeeFilter = val === 'all' ? 'all' : (val as Executor);
        if (this.last) this.render(...this.last);
      }
      return;
    }

    if (target.closest('[data-act="create-agent"]')) {
      if (this.send) openAgentConstructor({ send: this.send });
      return;
    }

    if (target.closest('[data-act="import-agent"]')) {
      this.importInput.click();
      return;
    }

    const toggleBtn = target.closest<HTMLButtonElement>('[data-toggle-backstory]');
    if (toggleBtn) {
      const id = toggleBtn.dataset.toggleBackstory!;
      if (this.expandedBackstories.has(id)) this.expandedBackstories.delete(id);
      else this.expandedBackstories.add(id);
      if (this.last) {
        this.render(...this.last);
        const nextBtn = [...this.el.querySelectorAll<HTMLButtonElement>('[data-toggle-backstory]')].find(
          (btn) => btn.dataset.toggleBackstory === id,
        );
        nextBtn?.focus({ preventScroll: true });
      }
      return;
    }

    const cardBtn = target.closest<HTMLButtonElement>('[data-act][data-agent-id]');
    if (cardBtn) {
      e.stopPropagation();
      const act = cardBtn.dataset.act!;
      const agent = store.agents.find((a) => a.id === cardBtn.dataset.agentId);
      if (agent) this.handleAgentAction(act, agent);
      return;
    }

    const card = target.closest<HTMLElement>('.agent-card[data-agent-id]');
    if (card) {
      this.onFocusAgent?.(card.dataset.agentId!);
      return;
    }

    if (target.closest('[data-conversation]') && this.last?.[2]) {
      this.onConversation?.(this.last[2]);
      return;
    }

    const row = target.closest<HTMLElement>('[data-id]');
    if (row) this.onPick(row.dataset.id!);
  }

  private handleAgentAction(act: string, agent: AgentProfile): void {
    if (act === 'assign') {
      this.onAssignTask?.(agent);
      return;
    }
    if (act === 'join-team') {
      this.onJoinTeam?.(agent);
      return;
    }
    if (act === 'focus') {
      this.onFocusAgent?.(agent.id);
      return;
    }
    if (act === 'edit') {
      if (this.send) openAgentConstructor({ profile: agent, send: this.send });
      return;
    }
    if (act === 'duplicate') {
      void this.duplicateAgent(agent);
      return;
    }
    if (act === 'export') {
      this.exportAgent(agent);
      return;
    }
    if (act === 'delete') {
      this.confirmDeleteAgent(agent);
    }
  }

  private async duplicateAgent(agent: AgentProfile): Promise<void> {
    const requestId = randomId('req');
    if (!this.send || !this.send({ type: 'agents.duplicate', id: agent.id, requestId })) {
      showToast('Нет связи с демоном', 'bad');
      return;
    }
    const result = await store.expectAck(requestId);
    if (result.ok) {
      showToast(`Создана копия сотрудника «${agent.name}»`, 'ok');
    } else {
      showToast(result.message ?? 'Не удалось дублировать сотрудника', 'bad');
    }
  }

  private exportAgent(agent: AgentProfile): void {
    try {
      downloadBlob(JSON.stringify(agent, null, 2), sanitizeFileName(agent.name), 'application/json');
      showToast(`Профиль «${agent.name}» сохранён в JSON`, 'ok');
    } catch {
      showToast('Не удалось экспортировать профиль', 'bad');
    }
  }

  private confirmDeleteAgent(agent: AgentProfile): void {
    showModal({
      title: 'Удалить сотрудника?',
      content: `<p>Профиль «${esc(agent.name)}» будет удалён из списка сотрудников. Это действие нельзя отменить.</p>`,
      actions: [
        {
          label: 'Отмена',
          onClick: (modal) => modal.close(),
        },
        {
          label: 'Удалить',
          kind: 'danger',
          onClick: (modal) => {
            modal.close();
            void this.deleteAgent(agent);
          },
        },
      ],
    });
  }

  private async deleteAgent(agent: AgentProfile): Promise<void> {
    const requestId = randomId('req');
    if (!this.send || !this.send({ type: 'agents.delete', id: agent.id, requestId })) {
      showToast('Нет связи с демоном', 'bad');
      return;
    }
    const result = await store.expectAck(requestId);
    if (result.ok) {
      showToast(`Сотрудник «${agent.name}» удалён`, 'ok');
    } else {
      showToast(result.message ?? 'Не удалось удалить сотрудника', 'bad');
    }
  }

  private async importAgentFile(file: File): Promise<void> {
    if (file.size > MAX_IMPORT_BYTES) {
      showToast('Файл профиля превышает допустимый размер (256 КБ)', 'bad');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      showToast('Не удалось прочитать JSON-файл профиля', 'bad');
      return;
    }

    const { draft, error } = parseAgentImport(parsed);
    if (!draft) {
      showToast(error ?? 'Некорректный формат профиля сотрудника', 'bad');
      return;
    }

    const requestId = randomId('req');
    if (!this.send || !this.send({ type: 'agents.import', agent: draft, requestId })) {
      showToast('Нет связи с демоном', 'bad');
      return;
    }

    const result = await store.expectAck(requestId);
    if (result.ok) {
      showToast(`Сотрудник «${draft.name}» импортирован`, 'ok');
    } else {
      showToast(result.message ?? 'Не удалось импортировать профиль', 'bad');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.renderRafId !== null) {
      cancelAnimationFrame(this.renderRafId);
      this.renderRafId = null;
    }
    window.clearInterval(this.tickTimer);
    this.drawerBackdrop.removeEventListener('keydown', this.handleDrawerEscape, true);
    document.removeEventListener('keydown', this.handleDocumentKeydown);
    this.unsubAgents();
    this.unsubQuotas();
    this.drawerBackdrop.remove();
  }
}
