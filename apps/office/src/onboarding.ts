import {
  EXECUTOR_IDS,
  type ClientMessage,
  type Executor,
  type LandSettings,
} from '@land/protocol';
import { icon, type IconName } from './icons';
import type { store as appStore } from './store';
import { showModal, showToast } from './ui-kit';
import {
  PROVIDER_META,
  detectOs,
  esc,
  providerLabel,
  providerShort,
  randomId,
  type ClientOs,
} from './utils';

type Store = typeof appStore;
type ThemeMode = LandSettings['general']['theme'];
type OnboardingTab = 'tasks' | 'team' | 'office' | 'settings';

export interface OnboardingOptions {
  store: Store;
  send: (msg: ClientMessage) => boolean;
  onOpenTab?: (tab: OnboardingTab) => void;
  onOpenProviders?: () => void;
  onNewTask?: () => void;
}

export interface OnboardingController {
  maybeStart(): void;
  open(): void;
  startTour(): void;
  close(): void;
  destroy(): void;
}

interface TourStep {
  selector: string;
  title: string;
  description: string;
  iconName: IconName;
}

const THEME_KEY = 'land-theme';
const REPLAY_EVENT = 'land:replay-onboarding';
const POPOVER_MARGIN_PX = 12;
const POPOVER_GAP_PX = 12;
const MAX_SCAN_RESULTS_SHOWN = 20;

const OS_LABEL: Record<ClientOs, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

const THEME_OPTIONS: ReadonlyArray<{ value: ThemeMode; label: string; iconName: IconName }> = [
  { value: 'light', label: 'Светлая', iconName: 'sun' },
  { value: 'dark', label: 'Тёмная', iconName: 'moon' },
  { value: 'system', label: 'Системная', iconName: 'monitor' },
];

const TOUR_STEPS: readonly TourStep[] = [
  {
    selector: '.scene-frame',
    title: '2.5D-студия',
    description: 'Наблюдайте за работой агентов и переключайте ракурс: Офис, Квартал, Сад.',
    iconName: 'compass',
  },
  {
    selector: '[data-tab="tasks"]',
    title: 'Разговоры',
    description: 'Отправляйте задачи, прикрепляйте файлы и читайте ответы в потоке.',
    iconName: 'chat',
  },
  {
    selector: '[data-tab="team"]',
    title: 'Команда',
    description: 'Запускайте кросс-ИИ оркестратор с подтверждением правок, цикл с проверкой, консилиум и менеджера.',
    iconName: 'team',
  },
  {
    selector: '.limits-menu-btn',
    title: 'Лимиты и квоты',
    description: 'Пассивная телеметрия CLI, локальные счётчики за час и сутки, пауза при ответе 429.',
    iconName: 'gauge',
  },
  {
    selector: '#settings-toggle',
    title: 'Настройки и диагностика',
    description: 'Провайдеры, сканер, правила защиты аккаунта, сеть и DNS, масштаб и раздел «О проекте».',
    iconName: 'settings',
  },
];

let tourSeq = 0;

function getAvailableExecutors(store: Store): Executor[] {
  const readySet = new Set<Executor>(
    store.providers.filter((provider) => provider.available).map((provider) => provider.executor),
  );
  return EXECUTOR_IDS.filter((id) => readySet.has(id));
}

function getOsQuickTip(os: ClientOs): string {
  if (os === 'windows') {
    return 'Подсказка для Windows: ставьте CLI через PowerShell, npm или winget, затем нажмите «Найти CLI».';
  }
  if (os === 'macos') {
    return 'Подсказка для macOS: ставьте CLI через Терминал (Homebrew, curl или npm), затем нажмите «Найти CLI».';
  }
  return 'Подсказка для Linux: ставьте CLI через Терминал (curl или npm), затем нажмите «Найти CLI».';
}

function applyThemeChoice(theme: ThemeMode): void {
  if (theme === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
  }
  try {
    if (theme === 'system') {
      localStorage.removeItem(THEME_KEY);
    } else {
      localStorage.setItem(THEME_KEY, theme);
    }
  } catch {
    // Storage can be blocked in private contexts; DOM theme is still updated.
  }
}

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function computePopoverPosition(
  targetRect: DOMRect,
  popoverRect: DOMRect,
  viewportW: number,
  viewportH: number,
): { left: number; top: number } {
  const pw = popoverRect.width;
  const ph = popoverRect.height;
  const maxLeft = viewportW - pw - POPOVER_MARGIN_PX;
  const maxTop = viewportH - ph - POPOVER_MARGIN_PX;
  const centeredLeft = clamp(targetRect.left + (targetRect.width - pw) / 2, POPOVER_MARGIN_PX, maxLeft);
  const centeredTop = clamp(targetRect.top + (targetRect.height - ph) / 2, POPOVER_MARGIN_PX, maxTop);

  // Try placing outside the target on each side before falling back inside large targets.
  if (targetRect.bottom + POPOVER_GAP_PX + ph <= viewportH - POPOVER_MARGIN_PX) {
    return { left: centeredLeft, top: targetRect.bottom + POPOVER_GAP_PX };
  }
  if (targetRect.top - POPOVER_GAP_PX - ph >= POPOVER_MARGIN_PX) {
    return { left: centeredLeft, top: targetRect.top - POPOVER_GAP_PX - ph };
  }
  if (targetRect.left - POPOVER_GAP_PX - pw >= POPOVER_MARGIN_PX) {
    return { left: targetRect.left - POPOVER_GAP_PX - pw, top: centeredTop };
  }
  if (targetRect.right + POPOVER_GAP_PX + pw <= viewportW - POPOVER_MARGIN_PX) {
    return { left: targetRect.right + POPOVER_GAP_PX, top: centeredTop };
  }

  return {
    left: centeredLeft,
    top: clamp(viewportH - ph - POPOVER_MARGIN_PX - 24, POPOVER_MARGIN_PX, maxTop),
  };
}

function buildProviderInstallDetailsHtml(os: ClientOs, readySet: ReadonlySet<Executor>): string {
  const rows = EXECUTOR_IDS.map((ex) => {
    const status = readySet.has(ex) ? 'подключён' : 'не найден';
    const hint = PROVIDER_META[ex].installHint[os];
    return (
      `<div style="margin-top:0.375rem;">` +
      `<strong>${esc(providerLabel(ex))}</strong> (${esc(status)})` +
      `<div class="note">${esc(hint)}</div>` +
      `</div>`
    );
  }).join('');

  return (
    `<details data-onboarding-hints style="margin-top:0.375rem;">` +
    `<summary class="note" style="cursor:pointer;">Команды установки для ${esc(OS_LABEL[os])}</summary>` +
    rows +
    `</details>`
  );
}

function buildScanResultsHtml(store: Store): string {
  const scan = store.providerScan;
  if (store.scanning || !scan) return '';

  const candidates = scan.candidates;
  if (candidates.length === 0) {
    return (
      `<div class="note" data-onb-scan-results role="status">` +
      `Сканирование завершено: установленные CLI не найдены.` +
      `</div>`
    );
  }

  const visible = candidates.slice(0, MAX_SCAN_RESULTS_SHOWN);
  const hiddenCount = candidates.length - visible.length;
  const appliedCount = scan.applied.length;
  const summary = appliedCount > 0
    ? `Найдено CLI: ${candidates.length}, применено: ${appliedCount}`
    : `Найдено CLI: ${candidates.length}`;

  const rows = visible.map((candidate) => {
    const statusLabel = candidate.works ? '' : ' (не запускается)';
    return (
      `<li style="display:flex;align-items:baseline;gap:0.375rem;min-width:0;font-size:0.75rem;line-height:1.35;">` +
      `<strong style="flex-shrink:0;color:var(--ink);">${esc(providerShort(candidate.executor))}</strong>` +
      `<code style="min-width:0;overflow-wrap:anywhere;background:var(--surface-2);color:var(--ink);">${esc(candidate.path)}</code>` +
      (statusLabel ? `<span class="note" style="flex-shrink:0;">${esc(statusLabel)}</span>` : '') +
      `</li>`
    );
  }).join('');

  const overflowNote = hiddenCount > 0
    ? `<div class="note">И ещё ${hiddenCount} (см. в разделе «Провайдеры»).</div>`
    : '';

  return (
    `<div data-onb-scan-results role="status" style="display:flex;flex-direction:column;gap:0.25rem;margin-top:0.25rem;padding:0.5rem 0.625rem;border:1px solid var(--line);border-radius:var(--radius-xs);background:var(--panel);color:var(--ink);">` +
    `<div class="note" style="font-weight:600;color:var(--ink-2);">${esc(summary)}</div>` +
    `<ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0.25rem;max-height:7.5rem;overflow-y:auto;">` +
    rows +
    `</ul>` +
    overflowNote +
    `</div>`
  );
}

function buildProviderStepBodyHtml(
  store: Store,
  os: ClientOs,
  hasOpenProviders: boolean,
): string {
  const ready = getAvailableExecutors(store);
  const readySet = new Set<Executor>(ready);
  const total = EXECUTOR_IDS.length;
  const readyList = ready.length > 0
    ? `Активны: ${ready.map((id) => esc(providerLabel(id))).join(', ')}.`
    : 'Пока не найдено ни одного CLI-провайдера.';
  const scanLabel = store.scanning ? 'Ищем CLI...' : 'Найти CLI';
  const providersBtn = hasOpenProviders
    ? `<button type="button" class="btn small" data-onb-act="open-providers">${icon('settings', 14)} Провайдеры</button>`
    : '';

  return (
    `<span aria-hidden="true" style="display:inline-flex;flex-shrink:0;margin-top:0.125rem;color:currentColor;">${icon(ready.length > 0 ? 'check' : 'search', 16)}</span>` +
    `<div style="display:flex;flex-direction:column;gap:0.375rem;min-width:0;flex:1;">` +
    `<strong>1. Проверьте подключённые провайдеры</strong>` +
    `<div class="note">Доступно: ${ready.length} из ${total}. ${readyList}</div>` +
    `<div class="note">${esc(getOsQuickTip(os))}</div>` +
    `<div class="row" style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-top:0.125rem;">` +
    `<button type="button" class="btn small" data-onb-act="scan-cli"${store.scanning ? ' disabled' : ''}>${icon('search', 14)} ${esc(scanLabel)}</button>` +
    providersBtn +
    `</div>` +
    buildScanResultsHtml(store) +
    buildProviderInstallDetailsHtml(os, readySet) +
    `</div>`
  );
}

function buildThemeStepBodyHtml(currentTheme: ThemeMode): string {
  const buttons = THEME_OPTIONS.map((option) => {
    const active = option.value === currentTheme;
    return (
      `<button type="button" class="btn small${active ? ' primary' : ''}" ` +
      `data-onb-theme="${esc(option.value)}" aria-pressed="${active ? 'true' : 'false'}">` +
      `${icon(option.iconName, 14)} ${esc(option.label)}` +
      `</button>`
    );
  }).join('');

  return (
    `<span aria-hidden="true" style="display:inline-flex;flex-shrink:0;margin-top:0.125rem;color:currentColor;">${icon('monitor', 16)}</span>` +
    `<div style="display:flex;flex-direction:column;gap:0.375rem;min-width:0;flex:1;">` +
    `<strong>2. Выберите тему студии</strong>` +
    `<div class="note">Тему можно в любой момент переключить в верхней панели или настройках.</div>` +
    `<div class="row" role="group" aria-label="Тема студии" style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-top:0.125rem;">` +
    buttons +
    `</div>` +
    `</div>`
  );
}

function buildStartStepBodyHtml(): string {
  return (
    `<span aria-hidden="true" style="display:inline-flex;flex-shrink:0;margin-top:0.125rem;color:currentColor;">${icon('compass', 16)}</span>` +
    `<div style="display:flex;flex-direction:column;gap:0.375rem;min-width:0;flex:1;">` +
    `<strong>3. Начните работу</strong>` +
    `<div class="note">Отправьте первую задачу, запустите команду или пройдите короткий тур по интерфейсу.</div>` +
    `<div class="row" style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-top:0.125rem;">` +
    `<button type="button" class="btn small" data-onb-act="new-task">${icon('chat', 14)} Создать задачу</button>` +
    `<button type="button" class="btn small" data-onb-act="open-team">${icon('team', 14)} Открыть команду</button>` +
    `<button type="button" class="btn small" data-onb-act="start-tour">${icon('compass', 14)} Пройти тур по студии</button>` +
    `</div>` +
    `</div>`
  );
}

export function createOnboarding(options: OnboardingOptions): OnboardingController {
  const { store, send, onOpenTab, onOpenProviders, onNewTask } = options;
  const os = detectOs();

  let destroyed = false;
  let autoStarted = false;
  let completedThisRun = false;
  let themePicked = false;
  let scanRequestedHere = false;

  let modalCtrl: { close: () => void; modal: HTMLElement } | null = null;
  let modalRoot: HTMLElement | null = null;
  let pendingAfterModal: (() => void) | null = null;

  let tourActive = false;
  let tourSteps: TourStep[] = [];
  let tourIndex = 0;
  let tourPopover: HTMLElement | null = null;
  let tourHighlightEl: HTMLElement | null = null;
  let tourOpener: HTMLElement | null = null;
  let repositionRaf: number | null = null;

  function markComplete(): void {
    autoStarted = true;
    if (completedThisRun) return;
    completedThisRun = true;

    const sent = send({ type: 'onboarding.complete', requestId: randomId('req') });
    if (!sent) {
      showToast('Не удалось сохранить состояние обучения: нет связи с демоном', 'warn');
      return;
    }

    if (store.settings.general.onboardingDone !== true) {
      store.setSettings({
        ...store.settings,
        general: {
          ...store.settings.general,
          onboardingDone: true,
        },
      });
    }
  }

  function updateProviderStep(): void {
    if (!modalRoot) return;
    const item = modalRoot.querySelector<HTMLElement>('[data-onb-step="providers"]');
    if (!item) return;

    const hintsEl = item.querySelector<HTMLDetailsElement>('[data-onboarding-hints]');
    const wasOpen = Boolean(hintsEl?.open);
    const readyCount = getAvailableExecutors(store).length;
    const done = readyCount > 0;

    item.classList.toggle('done', done);
    item.setAttribute('data-done', String(done));
    item.innerHTML = buildProviderStepBodyHtml(store, os, Boolean(onOpenProviders));

    if (wasOpen) {
      const nextHints = item.querySelector<HTMLDetailsElement>('[data-onboarding-hints]');
      if (nextHints) nextHints.open = true;
    }
  }

  function updateThemeStep(): void {
    if (!modalRoot) return;
    const item = modalRoot.querySelector<HTMLElement>('[data-onb-step="theme"]');
    if (!item) return;

    const activeEl = document.activeElement;
    const focusedTheme =
      activeEl instanceof HTMLButtonElement && item.contains(activeEl)
        ? activeEl.dataset.onbTheme
        : undefined;

    item.classList.toggle('done', themePicked);
    item.setAttribute('data-done', String(themePicked));
    item.innerHTML = buildThemeStepBodyHtml(store.settings.general.theme);

    if (focusedTheme === 'light' || focusedTheme === 'dark' || focusedTheme === 'system') {
      item
        .querySelector<HTMLButtonElement>(`[data-onb-theme="${focusedTheme}"]`)
        ?.focus({ preventScroll: true });
    }
  }

  function triggerProviderScan(): void {
    if (store.scanning) return;
    scanRequestedHere = true;
    store.scanning = true;
    store.emit('providers.scan');

    const sent = send({ type: 'providers.scan', apply: true, requestId: randomId('req') });
    if (!sent) {
      scanRequestedHere = false;
      store.scanning = false;
      store.emit('providers.scan');
      showToast('Нет связи с демоном', 'bad');
    }
  }

  function selectTheme(theme: ThemeMode): void {
    themePicked = true;
    applyThemeChoice(theme);
    store.setSettings({
      ...store.settings,
      general: {
        ...store.settings.general,
        theme,
      },
    });
    const sent = send({
      type: 'settings.update',
      patch: { general: { theme } },
      requestId: randomId('req'),
    });
    if (!sent) {
      showToast('Тема переключена локально, но не сохранена: нет связи с демоном', 'warn');
    }
  }

  function closeModalOnly(): void {
    if (!modalCtrl) return;
    const ctrl = modalCtrl;
    modalCtrl = null;
    modalRoot = null;
    ctrl.close();
  }

  function closeModalAndRun(action?: () => void, complete = true): void {
    if (complete) markComplete();
    pendingAfterModal = action ?? null;
    closeModalOnly();
  }

  function buildChecklistElement(): HTMLElement {
    const card = document.createElement('div');
    card.className = 'onboarding-card';
    card.innerHTML =
      `<h3>Первоначальная настройка</h3>` +
      `<p class="note">Три коротких шага, чтобы проверить CLI-провайдеры, оформить студию и запустить первую задачу.</p>` +
      `<div class="checklist-item" data-onb-step="providers"></div>` +
      `<div class="checklist-item" data-onb-step="theme"></div>` +
      `<div class="checklist-item" data-onb-step="start">${buildStartStepBodyHtml()}</div>`;

    card.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const themeBtn = target.closest<HTMLButtonElement>('[data-onb-theme]');
      if (themeBtn) {
        const value = themeBtn.dataset.onbTheme;
        if (value === 'light' || value === 'dark' || value === 'system') {
          selectTheme(value);
        }
        return;
      }

      const actionBtn = target.closest<HTMLButtonElement>('[data-onb-act]');
      if (!actionBtn) return;

      switch (actionBtn.dataset.onbAct) {
        case 'scan-cli':
          triggerProviderScan();
          break;
        case 'open-providers':
          autoStarted = true;
          closeModalAndRun(() => onOpenProviders?.(), false);
          break;
        case 'new-task':
          closeModalAndRun(() => {
            if (onNewTask) onNewTask();
            else onOpenTab?.('tasks');
          }, true);
          break;
        case 'open-team':
          closeModalAndRun(() => onOpenTab?.('team'), true);
          break;
        case 'start-tour':
          autoStarted = true;
          closeModalAndRun(() => startTour(), false);
          break;
        default:
          break;
      }
    });

    return card;
  }

  function clearHighlight(): void {
    if (tourHighlightEl) {
      tourHighlightEl.classList.remove('tour-highlight');
      tourHighlightEl = null;
    }
  }

  function cancelReposition(): void {
    if (repositionRaf !== null) {
      window.cancelAnimationFrame(repositionRaf);
      repositionRaf = null;
    }
  }

  function positionTourPopover(): void {
    if (!tourActive || !tourPopover || !tourHighlightEl) return;
    if (!isElementVisible(tourHighlightEl)) {
      if (!advanceToVisibleStep(1) && !advanceToVisibleStep(-1)) {
        endTour(true);
      }
      return;
    }
    const targetRect = tourHighlightEl.getBoundingClientRect();
    const popoverRect = tourPopover.getBoundingClientRect();
    const pos = computePopoverPosition(targetRect, popoverRect, window.innerWidth, window.innerHeight);
    tourPopover.style.left = `${Math.round(pos.left)}px`;
    tourPopover.style.top = `${Math.round(pos.top)}px`;
  }

  function scheduleReposition(): void {
    if (repositionRaf !== null) return;
    repositionRaf = window.requestAnimationFrame(() => {
      repositionRaf = null;
      positionTourPopover();
    });
  }

  function handleTourKeydown(event: KeyboardEvent): void {
    if (!tourActive || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      endTour(true);
    }
  }

  function detachTourListeners(): void {
    window.removeEventListener('resize', scheduleReposition);
    window.removeEventListener('scroll', scheduleReposition, true);
    document.removeEventListener('keydown', handleTourKeydown, true);
  }

  function endTour(complete: boolean): void {
    if (!tourActive && !tourPopover && !tourHighlightEl) return;
    tourActive = false;
    cancelReposition();
    detachTourListeners();
    clearHighlight();

    if (tourPopover) {
      tourPopover.remove();
      tourPopover = null;
    }

    const opener = tourOpener;
    tourOpener = null;
    tourSteps = [];
    tourIndex = 0;

    if (complete) markComplete();
    if (opener && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
  }

  function findVisibleStepIndex(fromIndex: number, direction: 1 | -1): number {
    for (let i = fromIndex; i >= 0 && i < tourSteps.length; i += direction) {
      const candidate = document.querySelector(tourSteps[i].selector);
      if (isElementVisible(candidate)) return i;
    }
    return -1;
  }

  function advanceToVisibleStep(direction: 1 | -1): boolean {
    const nextIndex = findVisibleStepIndex(tourIndex + direction, direction);
    if (nextIndex === -1) return false;
    tourIndex = nextIndex;
    renderTourStep();
    return true;
  }

  function renderTourStep(): void {
    if (!tourActive || !tourPopover) return;
    const step = tourSteps[tourIndex];
    if (!step) {
      endTour(true);
      return;
    }

    const target = document.querySelector(step.selector);
    if (!isElementVisible(target)) {
      const forward = findVisibleStepIndex(tourIndex + 1, 1);
      const fallback = forward !== -1 ? forward : findVisibleStepIndex(tourIndex - 1, -1);
      if (fallback === -1) {
        endTour(true);
        return;
      }
      tourIndex = fallback;
      renderTourStep();
      return;
    }

    clearHighlight();
    tourHighlightEl = target;
    target.classList.add('tour-highlight');
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    const uid = ++tourSeq;
    const titleId = `tour-step-title-${uid}`;
    const descId = `tour-step-desc-${uid}`;
    const isFirst = findVisibleStepIndex(tourIndex - 1, -1) === -1;
    const isLast = findVisibleStepIndex(tourIndex + 1, 1) === -1;

    tourPopover.setAttribute('aria-labelledby', titleId);
    tourPopover.setAttribute('aria-describedby', descId);
    tourPopover.innerHTML =
      `<div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;">` +
      `<div style="display:flex;align-items:center;gap:0.5rem;min-width:0;">` +
      `<span aria-hidden="true" style="display:inline-flex;color:var(--accent);">${icon(step.iconName, 16)}</span>` +
      `<h4 id="${titleId}" style="margin:0;">${esc(step.title)}</h4>` +
      `</div>` +
      `<div style="display:flex;align-items:center;gap:0.375rem;flex-shrink:0;">` +
      `<span class="note" style="font-variant-numeric:tabular-nums;">${tourIndex + 1} / ${tourSteps.length}</span>` +
      `<button type="button" class="modal-close" data-tour-act="skip" aria-label="Закрыть тур">${icon('close', 14)}</button>` +
      `</div>` +
      `</div>` +
      `<p id="${descId}" style="margin:0;">${esc(step.description)}</p>` +
      `<div class="tour-popover-actions">` +
      `<button type="button" class="btn small" data-tour-act="skip">Пропустить</button>` +
      `<div style="display:flex;align-items:center;gap:0.375rem;">` +
      `<button type="button" class="btn small" data-tour-act="prev"${isFirst ? ' disabled' : ''}>Назад</button>` +
      (isLast
        ? `<button type="button" class="btn small primary" data-tour-act="finish">${icon('check', 14)} Готово</button>`
        : `<button type="button" class="btn small primary" data-tour-act="next">Далее ${icon('chevronRight', 14)}</button>`) +
      `</div>` +
      `</div>`;

    positionTourPopover();
    const primaryBtn = tourPopover.querySelector<HTMLButtonElement>('[data-tour-act="next"], [data-tour-act="finish"]');
    primaryBtn?.focus({ preventScroll: true });
  }

  function startTour(): void {
    if (destroyed) return;
    closeModalOnly();
    endTour(false);

    const visibleSteps = TOUR_STEPS.filter((step) => isElementVisible(document.querySelector(step.selector)));
    if (visibleSteps.length === 0) {
      showToast('Элементы тура сейчас не видны на экране', 'info');
      markComplete();
      return;
    }

    autoStarted = true;
    tourOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    tourSteps = visibleSteps;
    tourIndex = 0;
    tourActive = true;

    const popover = document.createElement('div');
    popover.className = 'tour-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'false');
    popover.tabIndex = -1;

    popover.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const btn = target.closest<HTMLButtonElement>('[data-tour-act]');
      if (!btn || btn.disabled) return;

      switch (btn.dataset.tourAct) {
        case 'skip':
        case 'finish':
          endTour(true);
          break;
        case 'prev':
          advanceToVisibleStep(-1);
          break;
        case 'next':
          if (!advanceToVisibleStep(1)) endTour(true);
          break;
        default:
          break;
      }
    });

    tourPopover = popover;
    document.body.appendChild(popover);

    window.addEventListener('resize', scheduleReposition, { passive: true });
    window.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
    document.addEventListener('keydown', handleTourKeydown, true);

    renderTourStep();
  }

  function open(): void {
    if (destroyed) return;
    autoStarted = true;
    completedThisRun = false;
    pendingAfterModal = null;
    endTour(false);

    if (modalCtrl) {
      updateProviderStep();
      updateThemeStep();
      return;
    }

    const root = buildChecklistElement();
    modalRoot = root;

    const ctrl = showModal({
      title: 'Добро пожаловать в land.inc',
      content: root,
      className: 'onboarding-dialog',
      actions: [
        {
          label: 'Пропустить',
          kind: 'default',
          onClick: () => closeModalAndRun(undefined, true),
        },
        {
          label: 'Готово',
          kind: 'primary',
          onClick: () => closeModalAndRun(undefined, true),
        },
      ],
      onCancel: () => {
        markComplete();
      },
      onClose: () => {
        if (modalCtrl === ctrl) {
          modalCtrl = null;
          modalRoot = null;
        }
        const nextAction = pendingAfterModal;
        pendingAfterModal = null;
        nextAction?.();
      },
    });

    ctrl.modal.style.margin = 'auto';
    ctrl.modal.style.width = 'min(32rem, calc(100vw - 3rem))';
    ctrl.modal.style.maxWidth = 'calc(100vw - 3rem)';
    ctrl.modal.style.maxHeight = 'calc(100dvh - 3rem)';
    const modalCard = ctrl.modal.querySelector<HTMLElement>('.modal-card');
    if (modalCard) modalCard.style.maxHeight = '100%';

    modalCtrl = ctrl;
    updateProviderStep();
    updateThemeStep();
  }

  function maybeStart(): void {
    if (destroyed || autoStarted) return;
    if (store.settings.general.onboardingDone === true) return;
    autoStarted = true;
    open();
  }

  function close(): void {
    pendingAfterModal = null;
    closeModalOnly();
    endTour(false);
  }

  function handleReplayEvent(): void {
    if (destroyed) return;
    open();
  }

  const unsubSettings = store.on('settings', () => {
    if (destroyed) return;
    updateProviderStep();
    updateThemeStep();
  });

  const unsubScan = store.on('providers.scan', () => {
    if (destroyed) return;
    updateProviderStep();
    if (scanRequestedHere && !store.scanning && store.providerScan) {
      scanRequestedHere = false;
      const found = store.providerScan.candidates.length;
      const applied = store.providerScan.applied.length;
      if (applied > 0) {
        showToast(`Найдено CLI: ${found}, применено путей: ${applied}`, 'ok');
      } else if (found > 0) {
        showToast(`Найдено CLI: ${found}`, 'info');
      } else {
        showToast('Установленные CLI на диске не найдены', 'warn');
      }
    }
  });

  window.addEventListener(REPLAY_EVENT, handleReplayEvent);

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    close();
    unsubSettings();
    unsubScan();
    window.removeEventListener(REPLAY_EVENT, handleReplayEvent);
  }

  return {
    maybeStart,
    open,
    startTour,
    close,
    destroy,
  };
}
