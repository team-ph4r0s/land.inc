import type { Application, Container } from 'pixi.js';
import type {
  AgentProfile,
  AgentState,
  ClientMessage,
  Collaboration,
  LandSettings,
  LogEntry,
  ServerMessage,
  Task,
  TeamRun,
  UpdateState,
} from '@land/protocol';
import type { Office } from './office';
import { iso } from './iso';
import { H, W } from './layout';
import { createConnection, type ConnectionHandle } from './net';
import { Sidebar } from './ui';
import { TaskBoardPanel } from './board';
import { MeetingPanel } from './meeting';
import { DnsPanel } from './dns';
import { UpdatePanel } from './updates';
import { SettingsPanel } from './settings';
import { McpMenuComponent } from './mcp-menu';
import { LimitsMenuComponent } from './limits-menu';
import { mountConnectionBanner } from './connection-banner';
import { createOnboarding } from './onboarding';
import { mountShortcuts } from './shortcuts';
import { store } from './store';
import { notifyDesktop, playCompletionChime, showToast } from './ui-kit';
import { icon } from './icons';
import { esc, randomId } from './utils';
import './style.css';

type Theme = 'light' | 'dark';
type ThemeMode = LandSettings['general']['theme'];
type View = 'office' | 'campus' | 'garden';
type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

interface CameraTarget {
  x: number;
  y: number;
  zoom: number;
}

interface CameraAnimation {
  fromX: number;
  fromY: number;
  fromZoom: number;
  toX: number;
  toY: number;
  toZoom: number;
  elapsed: number;
  duration: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  wx: number;
  wy: number;
  moved: boolean;
}

interface PinchState {
  startDist: number;
  startMidX: number;
  startMidY: number;
  startZoom: number;
  startWx: number;
  startWy: number;
}

type SafariGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };
type ThemeableOffice = Office & {
  setTheme?: (dark: boolean) => void;
  setAgents?: (agents: AgentProfile[]) => void;
  forceRedraw?: () => void;
  destroy?: () => void;
};

const THEME_KEY = 'land-theme';
const THEME_COLOR_DARK = '#111513';
const THEME_COLOR_LIGHT = '#f3f5f3';
const MIN_ZOOM = 0.08;
const MAX_ZOOM = 3;
const WHEEL_LINE_PX = 16;
const WHEEL_ZOOM_SENSITIVITY = 0.0015;
const PINCH_WHEEL_SENSITIVITY = 0.008;
const DRAG_THRESHOLD_PX = 4;
const CAMERA_EASE_SEC = 0.28;
const MAX_LOG_ENTRIES = 40;
const FALLBACK_BG = '#e6ebe7';

const stage = document.getElementById('stage')!;
const sceneFrame = document.querySelector<HTMLElement>('.scene-frame') ?? stage;
const webglFallback = document.getElementById('webgl-fallback');
const sceneViewsEl = document.querySelector<HTMLElement>('.scene-views');
const sceneControlsEl = document.querySelector<HTMLElement>('.scene-controls');
const versionBtn = document.getElementById('office-version');
const settingsBtn = document.getElementById('settings-toggle');
const themeBtn = document.getElementById('theme-toggle');

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const cleanups: Array<() => void> = [];
let disposed = false;

function onCleanup(fn: () => void): void {
  cleanups.push(fn);
}

function listen<K extends keyof WindowEventMap>(
  target: Window,
  type: K,
  handler: (event: WindowEventMap[K]) => void,
  options?: AddEventListenerOptions,
): void;
function listen<K extends keyof DocumentEventMap>(
  target: Document,
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
  options?: AddEventListenerOptions,
): void;
function listen<K extends keyof HTMLElementEventMap>(
  target: HTMLElement,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
  options?: AddEventListenerOptions,
): void;
function listen(
  target: EventTarget,
  type: string,
  handler: EventListenerOrEventListenerObject,
  options?: AddEventListenerOptions,
): void;
function listen(
  target: EventTarget,
  type: string,
  handler: EventListenerOrEventListenerObject,
  options?: AddEventListenerOptions,
): void {
  target.addEventListener(type, handler, options);
  onCleanup(() => target.removeEventListener(type, handler, options));
}

function savedTheme(): Theme | undefined {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : undefined;
  } catch {
    return undefined;
  }
}

function persistTheme(mode: ThemeMode): void {
  try {
    if (mode === 'system') {
      localStorage.removeItem(THEME_KEY);
    } else {
      localStorage.setItem(THEME_KEY, mode);
    }
  } catch {
    // Storage may be unavailable in restricted browsing contexts.
  }
}

function currentTheme(): Theme {
  const pinned = document.documentElement.dataset.theme;
  if (pinned === 'light' || pinned === 'dark') return pinned;
  return systemDark.matches ? 'dark' : 'light';
}

function sceneColor(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--scene').trim() || FALLBACK_BG;
}

function updateThemeColorMeta(dark: boolean): void {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = dark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT;
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * WHEEL_LINE_PX;
  if (deltaMode === 2) return delta * Math.max(pageSize, 1);
  return delta;
}

function isLiveTaskStatus(status: Task['status']): boolean {
  return status === 'starting' || status === 'running' || status === 'cancelling';
}

function showWebglFallback(reason: 'unavailable' | 'lost'): void {
  if (!webglFallback) return;
  const title = reason === 'lost'
    ? 'Контекст WebGL временно потерян'
    : '2.5D-студия недоступна в этом браузере';
  const description = reason === 'lost'
    ? 'Браузер освободил графический контекст сцены. Все разделы боковой панели продолжают работать без ограничений.'
    : 'Не удалось инициализировать WebGL для отображения офиса. Все разделы боковой панели, разговоры, команды и настройки полностью доступны.';
  webglFallback.innerHTML = [
    `<span aria-hidden="true">${icon('monitor', 24)}</span>`,
    `<h2>${esc(title)}</h2>`,
    `<p>${esc(description)}</p>`,
  ].join('');
  webglFallback.setAttribute('role', 'status');
  webglFallback.hidden = false;
  stage.setAttribute('aria-hidden', 'true');
  if (sceneViewsEl) sceneViewsEl.hidden = true;
  if (sceneControlsEl) sceneControlsEl.hidden = true;
}

function hideWebglFallback(): void {
  if (webglFallback) webglFallback.hidden = true;
  stage.removeAttribute('aria-hidden');
  if (sceneViewsEl) sceneViewsEl.hidden = false;
  if (sceneControlsEl) sceneControlsEl.hidden = false;
}

// Late-bound PixiJS scene references.
let app: Application | null = null;
let world: Container | null = null;
let office: ThemeableOffice | null = null;
let campusBounds: Bounds | null = null;

// App state mirrored for immediate UI responsiveness and scene hydration.
const states = new Map<string, AgentState>();
const logs = new Map<string, LogEntry[]>();
const tasksById = new Map<string, Task>();
let latestCollabs: Collaboration[] = [];
let latestTeamRuns: TeamRun[] = [];
let latestUpdateState: UpdateState | undefined;
let selected: string | undefined;
let installedVersion: string | undefined;
let typing = false;

// Camera state.
let zoom = 1;
let currentView: View = 'office';
let hasFitted = false;
let lastViewport = { w: 0, h: 0 };
let cameraAnim: CameraAnimation | null = null;

function syncOfficeTheme(dark: boolean): void {
  office?.setTheme?.(dark);
}

function repaintScene(): void {
  if (!app) return;
  try {
    app.renderer.background.color = sceneColor();
  } catch {
    // Ignore renderer updates while context is lost.
  }
}

function applyTheme(mode?: ThemeMode): void {
  const effective: ThemeMode = mode ?? savedTheme() ?? 'system';
  if (effective === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = effective;
  }
  const dark = currentTheme() === 'dark';
  updateThemeColorMeta(dark);
  if (themeBtn) {
    themeBtn.innerHTML = icon(dark ? 'sun' : 'moon', 16);
    const label = dark ? 'Светлая тема' : 'Тёмная тема';
    themeBtn.setAttribute('aria-label', label);
    themeBtn.setAttribute('title', label);
  }
  repaintScene();
  syncOfficeTheme(dark);
}

function applyFps(): void {
  if (!app) return;
  const fps = store.settings.general.fps;
  app.ticker.maxFPS = document.hidden && store.settings.general.backgroundPowerSave
    ? 10
    : typing
      ? Math.min(15, fps)
      : fps;
}

function setCameraImmediate(x: number, y: number, nextZoom: number): void {
  if (!world) return;
  zoom = clampZoom(nextZoom);
  world.scale.set(zoom);
  world.position.set(x, y);
  office?.setZoom(zoom);
}

function cancelCameraAnimation(): void {
  cameraAnim = null;
}

function animateCameraTo(target: CameraTarget, instant = false): void {
  if (!world) return;
  if (instant || reducedMotion.matches) {
    cancelCameraAnimation();
    setCameraImmediate(target.x, target.y, target.zoom);
    return;
  }
  cameraAnim = {
    fromX: world.x,
    fromY: world.y,
    fromZoom: zoom,
    toX: target.x,
    toY: target.y,
    toZoom: clampZoom(target.zoom),
    elapsed: 0,
    duration: CAMERA_EASE_SEC,
  };
}

function zoomAt(nextZoom: number, mx: number, my: number): void {
  if (!world) return;
  cancelCameraAnimation();
  const clamped = clampZoom(nextZoom);
  const nextX = mx - ((mx - world.x) * clamped) / zoom;
  const nextY = my - ((my - world.y) * clamped) / zoom;
  setCameraImmediate(nextX, nextY, clamped);
}

function computeFitTarget(view: View): CameraTarget | null {
  if (!campusBounds) return null;
  const w = sceneFrame.clientWidth || stage.clientWidth;
  const h = sceneFrame.clientHeight || stage.clientHeight;
  if (w <= 0 || h <= 0) return null;
  const views: Record<View, Bounds> = {
    office: { minX: 0, minY: 0, maxX: W, maxY: H + 2 },
    campus: campusBounds,
    garden: { minX: 23, minY: 0, maxX: 32, maxY: 24 },
  };
  const b = views[view];
  const left = iso(b.minX, b.maxY).x;
  const right = iso(b.maxX, b.minY).x;
  const top = iso(b.minX, b.minY).y - 110;
  const bottom = iso(b.maxX, b.maxY).y + 20;
  const targetZoom = clampZoom(Math.min((w - 32) / (right - left + 40), (h - 100) / (bottom - top + 20), 1.6));
  return {
    zoom: targetZoom,
    x: w / 2 - ((left + right) / 2) * targetZoom,
    y: h / 2 - ((top + bottom) / 2) * targetZoom,
  };
}

function fit(instant = false): void {
  const target = computeFitTarget(currentView);
  if (!target) return;
  hasFitted = true;
  lastViewport = {
    w: sceneFrame.clientWidth || stage.clientWidth,
    h: sceneFrame.clientHeight || stage.clientHeight,
  };
  animateCameraTo(target, instant);
}

function focus(x: number, y: number): void {
  if (!world) return;
  const p = iso(x, y);
  const w = sceneFrame.clientWidth || stage.clientWidth;
  const h = sceneFrame.clientHeight || stage.clientHeight;
  animateCameraTo({
    x: w / 2 - p.x * zoom,
    y: h / 2 - (p.y - 30) * zoom,
    zoom,
  });
}

function preserveCameraOnResize(): void {
  if (!app || !world) return;
  const w = sceneFrame.clientWidth || stage.clientWidth;
  const h = sceneFrame.clientHeight || stage.clientHeight;
  if (w <= 0 || h <= 0) return;

  try {
    app.resize();
  } catch {
    // Renderer may be unavailable during context loss or teardown.
  }

  if (!hasFitted || lastViewport.w <= 0 || lastViewport.h <= 0) {
    fit(true);
    return;
  }

  if (cameraAnim) {
    const targetWorldX = (lastViewport.w / 2 - cameraAnim.toX) / cameraAnim.toZoom;
    const targetWorldY = (lastViewport.h / 2 - cameraAnim.toY) / cameraAnim.toZoom;
    cameraAnim = {
      ...cameraAnim,
      toX: w / 2 - targetWorldX * cameraAnim.toZoom,
      toY: h / 2 - targetWorldY * cameraAnim.toZoom,
    };
  }

  const centerWorldX = (lastViewport.w / 2 - world.x) / zoom;
  const centerWorldY = (lastViewport.h / 2 - world.y) / zoom;
  setCameraImmediate(w / 2 - centerWorldX * zoom, h / 2 - centerWorldY * zoom, zoom);
  lastViewport = { w, h };
}

// 1. Apply initial theme before mounting UI shell.
applyTheme();

// 2. Mount UI shell immediately so controls and sidebar work before PixiJS loads.
let sendMsg: (m: ClientMessage) => boolean = () => false;
let conn: ConnectionHandle | null = null;

function select(id: string | undefined): void {
  selected = selected === id ? undefined : id;
  office?.select(selected);
  sidebar.render(states, logs, selected);
  const sprite = selected ? office?.agents.get(selected) : undefined;
  if (sprite) focus(sprite.pos.x, sprite.pos.y);
}

const sidebar = new Sidebar(document.getElementById('sidebar')!, (id) => select(id), (m) => sendMsg(m));
onCleanup(() => sidebar.destroy());

const board = new TaskBoardPanel(sidebar.tasksPane, (m) => sendMsg(m), (id) => {
  sidebar.show('office');
  if (selected !== id) select(id);
});
sidebar.onConversation = (id) => {
  board.openForAgent(id);
  sidebar.show('tasks');
};

const meeting = new MeetingPanel(sidebar.teamPane, (m) => sendMsg(m), (id) => {
  sidebar.show('office');
  if (selected !== id) select(id);
});
meeting.onOpenOrchestrationSettings = () => {
  sidebar.openSettings('teams');
  settingsPanel.showSection('teams');
};

const dns = new DnsPanel(sidebar.dnsPane, (m) => sendMsg(m));
const updatePanel = new UpdatePanel(sidebar.updatesPane, (m) => sendMsg(m));
onCleanup(() => updatePanel.destroy());
const settingsPanel = new SettingsPanel(sidebar.settingsPane, (m) => sendMsg(m));

const appBar = document.querySelector<HTMLElement>('.app-bar')!;
const mcpMenu = new McpMenuComponent(appBar, (m) => sendMsg(m));
onCleanup(() => mcpMenu.destroy());
const limitsMenu = new LimitsMenuComponent(appBar, (m) => sendMsg(m), {
  onOpenSettings: () => {
    sidebar.openSettings('teams');
    settingsPanel.showSection('teams');
  },
});
onCleanup(() => limitsMenu.destroy());

// Keep header popovers mutually exclusive regardless of trigger (click, shortcut, programmatic).
const originalMcpOpen = mcpMenu.open.bind(mcpMenu);
const originalLimitsOpen = limitsMenu.open.bind(limitsMenu);
mcpMenu.open = () => {
  limitsMenu.close(false);
  originalMcpOpen();
};
limitsMenu.open = () => {
  mcpMenu.close(false);
  originalLimitsOpen();
};

function isMenuExpanded(selector: string): boolean {
  return appBar.querySelector(selector)?.getAttribute('aria-expanded') === 'true';
}

const bannerEl = document.getElementById('connection-banner');
if (bannerEl) {
  const banner = mountConnectionBanner(bannerEl, store, () => conn?.reconnect());
  onCleanup(() => banner.destroy());
}

const onboarding = createOnboarding({
  store,
  send: (m) => sendMsg(m),
  onOpenTab: (tab) => sidebar.show(tab),
  onOpenProviders: () => {
    sidebar.openSettings('providers');
    settingsPanel.showSection('providers');
  },
  onNewTask: () => sidebar.openNewTask(),
});
onCleanup(() => onboarding.destroy());
settingsPanel.setOnReplayOnboarding(() => onboarding.open());

const shortcuts = mountShortcuts({
  onTab: (tab) => sidebar.show(tab),
  onNewTask: () => sidebar.openNewTask(),
  onOpenSettings: () => sidebar.show('settings'),
  onToggleLimits: () => limitsMenu.toggle(),
  onEscape: () => {
    if (isMenuExpanded('.limits-menu-btn')) {
      limitsMenu.close(true);
      return;
    }
    if (isMenuExpanded('.mcp-menu-btn:not(.limits-menu-btn)')) {
      mcpMenu.close(true);
      return;
    }
    sidebar.closeDrawers();
  },
  triggerEl: document.getElementById('shortcuts-toggle'),
});

let lastStoreTheme: ThemeMode = store.settings.general.theme;
const unsubStoreTheme = store.on('settings', () => {
  const nextTheme = store.settings.general.theme;
  if (nextTheme === lastStoreTheme) return;
  lastStoreTheme = nextTheme;
  applyTheme(nextTheme);
});
onCleanup(unsubStoreTheme);

if (versionBtn) {
  listen(versionBtn, 'click', () => sidebar.show('updates'));
}
if (settingsBtn) {
  listen(settingsBtn, 'click', () => sidebar.show('settings'));
}
if (themeBtn) {
  listen(themeBtn, 'click', () => {
    const next: Theme = currentTheme() === 'dark' ? 'light' : 'dark';
    persistTheme(next);
    lastStoreTheme = next;
    applyTheme(next);
    const nextSettings: LandSettings = {
      ...store.settings,
      general: { ...store.settings.general, theme: next },
    };
    store.setSettings(nextSettings);
    sendMsg({
      type: 'settings.update',
      patch: { general: { theme: next } },
      requestId: randomId('req'),
    });
  });
}

listen(systemDark, 'change', () => {
  if (document.documentElement.dataset.theme) return;
  applyTheme('system');
});

settingsPanel.onThemeChange = (theme) => {
  persistTheme(theme);
  lastStoreTheme = theme;
  applyTheme(theme);
};
settingsPanel.onScaleChange = (scale) => {
  document.documentElement.style.setProperty('--ui-scale', String(scale));
};
settingsPanel.onFpsChange = () => applyFps();
settingsPanel.onResidentsChange = (mode) => {
  office?.residents.setMode(mode);
};

sidebar.onFocusAgent = (agentId) => {
  if (!office) return;
  const sprite = office.agents.get(agentId) ?? [...office.agents.values()][0];
  if (sprite) {
    focus(sprite.pos.x, sprite.pos.y);
  } else {
    focus(10, 8);
  }
};
sidebar.onAssignTask = (agent) => {
  board.openForAgentProfile(agent);
  sidebar.show('tasks');
};
sidebar.onJoinTeam = (agent) => {
  meeting.addStepFromEmployee(agent.id);
  sidebar.show('team');
};

function syncOfficeAppearances(agents: readonly AgentProfile[]): void {
  if (!office) return;
  office.setAgents?.([...agents]);
  for (const profile of agents) {
    if (!profile.appearance) continue;
    office.agents.get(profile.id)?.setAppearance(profile.appearance);
  }
}

function applyAgentAppearance(agentId: string): void {
  if (!office) return;
  const profile = store.agents.find((a) => a.id === agentId);
  if (!profile?.appearance) return;
  office.agents.get(agentId)?.setAppearance(profile.appearance);
}

function syncBoard(): void {
  board.setAgents(new Set(states.keys()));
  meeting.setAgents(new Set(states.keys()));
  sidebar.setMeeting(meeting.running);
  sidebar.setRunning(board.running);
  office?.setTasks(board.running);
}

function handleServerMessage(m: ServerMessage): void {
  switch (m.type) {
    case 'models:updated':
      store.setCatalog(m.catalog);
      return;
    case 'agents':
      store.setAgents(m.agents);
      syncOfficeAppearances(m.agents);
      return;
    case 'settings':
      lastStoreTheme = m.settings.general.theme;
      store.setSettings(m.settings, m.providers, m.mcp);
      if (m.settings.general.theme) {
        applyTheme(m.settings.general.theme);
      }
      document.documentElement.style.setProperty('--ui-scale', String(m.settings.general.uiScale));
      applyFps();
      office?.residents.setMode(m.settings.general.residents);
      onboarding.maybeStart();
      return;
    case 'mcp':
      store.setMcp(m.mcp);
      return;
    case 'quotas':
      store.setQuotas(m.quotas);
      return;
    case 'teams':
      latestTeamRuns = [...m.runs];
      meeting.setTeams(m.runs, m.presets);
      office?.setTeamRuns(m.runs);
      syncBoard();
      return;
    case 'team:updated': {
      const exists = latestTeamRuns.some((r) => r.id === m.run.id);
      latestTeamRuns = exists
        ? latestTeamRuns.map((r) => (r.id === m.run.id ? m.run : r))
        : [m.run, ...latestTeamRuns];
      store.updateTeamRun(m.run);
      meeting.updateTeamRun(m.run);
      office?.teamRun(m.run);
      syncBoard();
      if (m.run.status === 'done') {
        if (store.settings.general.soundOnFinish) playCompletionChime();
        if (store.settings.general.browserNotifications) {
          notifyDesktop('Команда завершила работу', m.run.prompt);
        }
      }
      return;
    }
    case 'conversations.meta':
      store.setConversationsMeta(m.meta);
      return;
    case 'doctor':
      store.setDoctorChecks(m.checks);
      return;
    case 'providers.scan':
      store.setProviderScan(m);
      return;
    case 'backup':
      settingsPanel.handleBackupResult(m.requestId, m.backup, m.error);
      return;
    case 'ack':
      if (store.resolveAck(m.requestId, m.ok, m.message)) return;
      if (!m.ok && m.message) {
        showToast(m.message, 'bad');
      }
      return;
    case 'updates': {
      latestUpdateState = m.state;
      const versionChanged = Boolean(installedVersion && installedVersion !== m.state.current);
      if (!installedVersion) installedVersion = m.state.current;
      updatePanel.set(m.state);
      office?.setUpdate(m.state);
      if (versionBtn) {
        const busy = m.state.phase === 'switching' || m.state.phase === 'preparing';
        if (versionChanged && !busy) {
          const label = 'Обновление готово';
          versionBtn.textContent = label;
          versionBtn.setAttribute('aria-label', label);
          versionBtn.classList.add('available');
        } else if (m.state.available) {
          const label = `Доступна ${m.state.available.version}`;
          versionBtn.textContent = label;
          versionBtn.setAttribute('aria-label', label);
          versionBtn.classList.add('available');
        } else {
          const label = `Версия ${m.state.current}`;
          versionBtn.textContent = label;
          versionBtn.setAttribute('aria-label', label);
          versionBtn.classList.remove('available');
        }
      }
      return;
    }
    case 'dns.result':
      dns.result(m);
      return;
    case 'board':
      tasksById.clear();
      for (const task of m.tasks) tasksById.set(task.id, task);
      board.setBoard(m.config, m.tasks);
      meeting.setModels(Object.values(m.config.executors).flatMap((e) => e.models));
      meeting.setProjects(m.config.projects);
      syncBoard();
      return;
    case 'collabs':
      latestCollabs = [...m.collabs];
      meeting.setAll(m.collabs);
      office?.setCollabs(m.collabs);
      syncBoard();
      return;
    case 'collab': {
      const exists = latestCollabs.some((c) => c.id === m.collab.id);
      latestCollabs = exists
        ? latestCollabs.map((c) => (c.id === m.collab.id ? m.collab : c))
        : [m.collab, ...latestCollabs];
      meeting.upsert(m.collab);
      office?.collab(m.collab);
      syncBoard();
      return;
    }
    case 'task':
      tasksById.set(m.task.id, m.task);
      board.upsert(m.task);
      syncBoard();
      if (m.task.status === 'done') {
        if (store.settings.general.soundOnFinish) playCompletionChime();
        if (store.settings.general.browserNotifications) {
          notifyDesktop('Задача завершена', m.task.prompt);
        }
      }
      return;
    case 'task:result':
      store.resolveTaskResult(m.requestId, m.taskId, m.text, m.error);
      return;
    case 'task:stream:status': {
      const existing = tasksById.get(m.taskId);
      if (existing && isLiveTaskStatus(existing.status) && existing.streamStatus !== m.status) {
        const updated: Task = { ...existing, streamStatus: m.status };
        tasksById.set(m.taskId, updated);
        board.upsert(updated);
      }
      meeting.streamStatus?.(m.taskId, m.status);
      return;
    }
    case 'task:stream:chunk':
      board.streamChunk(m.taskId, m.chunk);
      meeting.streamChunk?.(m.taskId, m.chunk);
      return;
    case 'error':
      if (store.scanning) {
        store.scanning = false;
        store.emit('providers.scan');
      }
      board.showError(m.message);
      return;
    case 'folders':
      board.foldersResult(m);
      meeting.foldersResult(m);
      return;
    case 'task.accepted':
      if (store.resolveAck(m.requestId, true)) return;
      board.submissionResult(m.requestId);
      return;
    case 'task.rejected':
      if (store.resolveAck(m.requestId, false, m.message)) return;
      board.submissionResult(m.requestId, m.message);
      return;
    case 'snapshot':
      states.clear();
      logs.clear();
      for (const agent of m.agents) states.set(agent.id, agent);
      for (const [id, entries] of Object.entries(m.logs)) logs.set(id, entries);
      office?.reset(m.agents);
      syncOfficeAppearances(store.agents);
      break;
    case 'upsert':
      states.set(m.agent.id, m.agent);
      office?.upsert(m.agent);
      applyAgentAppearance(m.agent.id);
      break;
    case 'remove':
      states.delete(m.id);
      logs.delete(m.id);
      office?.remove(m.id);
      if (selected === m.id) selected = undefined;
      break;
    case 'log': {
      if (m.entry.kind === 'system' && m.entry.text.startsWith('Передаёт ответ коллеге')) {
        office?.agents.get(m.id)?.say(m.entry.text);
      }
      const entries = logs.get(m.id) ?? [];
      entries.push(m.entry);
      if (entries.length > MAX_LOG_ENTRIES) entries.shift();
      logs.set(m.id, entries);
      break;
    }
  }
  sidebar.scheduleRender(states, logs, selected);
  if (m.type !== 'log') syncBoard();
}

// 3. Connect to daemon right away (independent of WebGL).
conn = createConnection(handleServerMessage, (online, info) => {
  store.setConnection(online, info.state, info.detail);
  sidebar.setOnline(online);
  dns.setOnline(online);
  updatePanel.setOnline(online);
  if (!online) board.disconnected();
});
sendMsg = (m) => conn!.send(m);
sidebar.setSend((m) => sendMsg(m));
onCleanup(() => conn?.close());

// 4. Bind scene-level UI controls (safe no-ops until PixiJS loads).
listen(document, 'visibilitychange', applyFps);
listen(window, 'focusin', (event) => {
  const target = event.target;
  typing = target instanceof HTMLElement && target.matches('input, textarea, [contenteditable="true"]');
  applyFps();
});
listen(window, 'focusout', () => {
  typing = false;
  applyFps();
});

if (sceneViewsEl) {
  listen(sceneViewsEl, 'click', (e) => {
    const value = (e.target as HTMLElement).closest<HTMLElement>('[data-view]')?.dataset.view;
    if (value !== 'office' && value !== 'campus' && value !== 'garden') return;
    currentView = value;
    document.querySelectorAll('[data-view]').forEach((button) => {
      button.setAttribute('aria-pressed', String((button as HTMLElement).dataset.view === value));
    });
    fit(false);
  });
}

if (sceneControlsEl) {
  listen(sceneControlsEl, 'click', (e) => {
    const action = (e.target as HTMLElement).closest<HTMLElement>('[data-zoom]')?.dataset.zoom;
    if (!action) return;
    if (action === 'fit') {
      fit(false);
      return;
    }
    const w = sceneFrame.clientWidth || stage.clientWidth;
    const h = sceneFrame.clientHeight || stage.clientHeight;
    zoomAt(zoom * (action === 'in' ? 1.25 : 0.8), w / 2, h / 2);
  });
}

stage.tabIndex = 0;
stage.setAttribute('role', 'region');
stage.setAttribute('aria-label', 'Офис и квартал. Стрелки перемещают камеру, плюс и минус меняют масштаб, 0 возвращает общий вид.');
listen(stage, 'keydown', (e) => {
  if (!world) return;
  const directions: Record<string, [number, number]> = {
    ArrowLeft: [50, 0],
    ArrowRight: [-50, 0],
    ArrowUp: [0, 50],
    ArrowDown: [0, -50],
  };
  const direction = directions[e.key];
  if (direction) {
    cancelCameraAnimation();
    world.position.set(world.x + direction[0], world.y + direction[1]);
  } else if (e.key === '0') {
    fit(false);
  } else if (e.key === '+' || e.key === '=' || e.key === '-') {
    const w = sceneFrame.clientWidth || stage.clientWidth;
    const h = sceneFrame.clientHeight || stage.clientHeight;
    zoomAt(zoom * (e.key === '-' ? 0.8 : 1.25), w / 2, h / 2);
  } else {
    return;
  }
  e.preventDefault();
});

function attachContextLossListeners(pixiApp: Application): void {
  const canvas = pixiApp.canvas;

  listen(canvas, 'webglcontextlost', (event) => {
    event.preventDefault();
    cancelCameraAnimation();
    pixiApp?.ticker?.stop();
    showWebglFallback('lost');
  });

  listen(canvas, 'webglcontextrestored', () => {
    if (disposed) return;
    hideWebglFallback();
    repaintScene();
    syncOfficeTheme(currentTheme() === 'dark');
    office?.forceRedraw?.();
    preserveCameraOnResize();
    pixiApp?.ticker?.start();
  });
}

function attachCanvasInput(canvas: HTMLCanvasElement): void {
  const activePointers = new Map<number, { x: number; y: number }>();
  let drag: DragState | null = null;
  let pinch: PinchState | null = null;
  let gestureStartZoom: number | null = null;

  listen(canvas, 'pointerdown', (e) => {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size === 2 && world) {
      const [p1, p2] = [...activePointers.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (dist > 0) {
        drag = null;
        cancelCameraAnimation();
        pinch = {
          startDist: dist,
          startMidX: (p1.x + p2.x) / 2,
          startMidY: (p1.y + p2.y) / 2,
          startZoom: zoom,
          startWx: world.x,
          startWy: world.y,
        };
      }
      return;
    }
    if (activePointers.size === 1 && world) {
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        wx: world.x,
        wy: world.y,
        moved: false,
      };
    }
  });

  const endPointer = (e: PointerEvent): void => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinch = null;
    if (drag && drag.pointerId === e.pointerId) drag = null;
  };
  listen(window, 'pointerup', endPointer);
  listen(window, 'pointercancel', endPointer);

  listen(window, 'pointermove', (e) => {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (!world) return;

    if (pinch && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (dist <= 0) return;
      const rect = canvas.getBoundingClientRect();
      const prevMidX = pinch.startMidX - rect.left;
      const prevMidY = pinch.startMidY - rect.top;
      const curMidX = (p1.x + p2.x) / 2 - rect.left;
      const curMidY = (p1.y + p2.y) / 2 - rect.top;
      const nextZoom = clampZoom(pinch.startZoom * (dist / pinch.startDist));
      const worldAnchorX = (prevMidX - pinch.startWx) / pinch.startZoom;
      const worldAnchorY = (prevMidY - pinch.startWy) / pinch.startZoom;
      setCameraImmediate(curMidX - worldAnchorX * nextZoom, curMidY - worldAnchorY * nextZoom, nextZoom);
      return;
    }

    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      cancelCameraAnimation();
    }
    world.position.set(drag.wx + dx, drag.wy + dy);
  });

  listen(canvas, 'dblclick', () => fit(false));

  listen(
    canvas,
    'wheel',
    (e) => {
      if (!world) return;
      e.preventDefault();
      cancelCameraAnimation();
      const rect = canvas.getBoundingClientRect();
      const pageW = sceneFrame.clientWidth || stage.clientWidth;
      const pageH = sceneFrame.clientHeight || stage.clientHeight;
      const dx = normalizeWheelDelta(e.deltaX, e.deltaMode, pageW);
      const dy = normalizeWheelDelta(e.deltaY, e.deltaMode, pageH);

      if (e.ctrlKey || e.metaKey) {
        zoomAt(zoom * Math.exp(-dy * PINCH_WHEEL_SENSITIVITY), e.clientX - rect.left, e.clientY - rect.top);
        return;
      }

      if (Math.abs(dx) > 0.5) {
        world.position.set(world.x - dx, world.y - dy);
        return;
      }

      if (e.shiftKey) {
        world.position.set(world.x - dy, world.y);
        return;
      }

      zoomAt(zoom * Math.exp(-dy * WHEEL_ZOOM_SENSITIVITY), e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false },
  );

  // Safari trackpad pinch GestureEvent support.
  listen(
    canvas,
    'gesturestart',
    (event) => {
      event.preventDefault();
      cancelCameraAnimation();
      gestureStartZoom = zoom;
    },
    { passive: false },
  );

  listen(
    canvas,
    'gesturechange',
    (event) => {
      const ge = event as SafariGestureEvent;
      if (gestureStartZoom === null || typeof ge.scale !== 'number' || ge.scale <= 0) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = typeof ge.clientX === 'number' ? ge.clientX - rect.left : rect.width / 2;
      const my = typeof ge.clientY === 'number' ? ge.clientY - rect.top : rect.height / 2;
      zoomAt(gestureStartZoom * ge.scale, mx, my);
    },
    { passive: false },
  );

  listen(canvas, 'gestureend', () => {
    gestureStartZoom = null;
  });
}

// 5. Dynamically load PixiJS and 2.5D scene modules with graceful WebGL fallback.
async function initScene(): Promise<void> {
  try {
    const [pixiMod, officeMod, sceneMod, campusMod] = await Promise.all([
      import('pixi.js'),
      import('./office'),
      import('./scene'),
      import('./campus'),
    ]);
    await import('pixi.js/unsafe-eval');
    if (disposed) return;

    const pixiApp = new pixiMod.Application();
    await pixiApp.init({
      resizeTo: stage,
      background: sceneColor(),
      antialias: true,
      resolution: Math.min(window.devicePixelRatio, 2),
      autoDensity: true,
    });
    if (disposed) {
      pixiApp.destroy(true, { children: true });
      return;
    }

    app = pixiApp;
    hideWebglFallback();
    attachContextLossListeners(pixiApp);
    stage.appendChild(pixiApp.canvas);

    const sceneWorld = new pixiMod.Container({ sortableChildren: true });
    pixiApp.stage.addChild(sceneWorld);
    world = sceneWorld;

    const campus = campusMod.buildCampus(sceneWorld);
    campusBounds = campusMod.CAMPUS_BOUNDS;
    const officeInstance = new officeMod.Office(sceneWorld, sceneMod.buildScene(sceneWorld), campus) as ThemeableOffice;
    office = officeInstance;

    officeInstance.onSelect = (id) => {
      select(id);
      sidebar.show('office');
    };
    officeInstance.onBoard = () => sidebar.show('tasks');
    officeInstance.onUpdate = () => sidebar.show('updates');

    // Hydrate scene with any state received before PixiJS finished loading.
    syncOfficeTheme(currentTheme() === 'dark');
    officeInstance.residents.setMode(store.settings.general.residents);
    if (states.size > 0) officeInstance.reset([...states.values()]);
    if (store.agents.length > 0) syncOfficeAppearances(store.agents);
    if (latestCollabs.length > 0) officeInstance.setCollabs(latestCollabs);
    if (latestTeamRuns.length > 0) officeInstance.setTeamRuns(latestTeamRuns);
    if (latestUpdateState) officeInstance.setUpdate(latestUpdateState);
    if (selected) officeInstance.select(selected);
    officeInstance.setTasks(board.running);
    applyFps();

    const onTick = (t: { deltaMS: number }): void => {
      if (disposed) return;
      const dt = Math.min(t.deltaMS / 1000, 0.1);
      if (cameraAnim && world) {
        cameraAnim.elapsed += dt;
        const progress = Math.min(1, cameraAnim.elapsed / cameraAnim.duration);
        const k = easeOutCubic(progress);
        const nextZoom = cameraAnim.fromZoom + (cameraAnim.toZoom - cameraAnim.fromZoom) * k;
        const nextX = cameraAnim.fromX + (cameraAnim.toX - cameraAnim.fromX) * k;
        const nextY = cameraAnim.fromY + (cameraAnim.toY - cameraAnim.fromY) * k;
        setCameraImmediate(nextX, nextY, nextZoom);
        if (progress >= 1) cameraAnim = null;
      }
      officeInstance.update(dt);
      campus.update(dt);
    };
    pixiApp.ticker.add(onTick);
    onCleanup(() => pixiApp.ticker.remove(onTick));

    fit(true);
    const resizeObserver = new ResizeObserver(() => preserveCameraOnResize());
    resizeObserver.observe(sceneFrame);
    onCleanup(() => resizeObserver.disconnect());

    attachCanvasInput(pixiApp.canvas);
  } catch (err) {
    if (disposed) return;
    console.warn('Не удалось инициализировать 2.5D-сцену:', err);
    showWebglFallback('unavailable');
  }
}

void initScene();

import.meta.hot?.dispose(() => {
  disposed = true;
  shortcuts.destroy();
  cancelCameraAnimation();
  for (const teardown of [
    () => settingsPanel.destroy(),
    () => board.destroy?.(),
    () => meeting.destroy?.(),
    () => dns.destroy?.(),
  ]) {
    try {
      teardown();
    } catch {
      // Continue disposing remaining panels.
    }
  }
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      fn?.();
    } catch {
      // Continue disposing remaining resources.
    }
  }
  try {
    office?.destroy?.();
  } catch {
    // Ignore teardown errors.
  }
  try {
    app?.destroy(true, { children: true });
  } catch {
    // Ignore WebGL teardown errors if context is already lost.
  }
  office = null;
  world = null;
  app = null;
});
