import { icon } from './icons';
import { showModal } from './ui-kit';

export type ShortcutTab = 'tasks' | 'team' | 'office';

export interface ShortcutEntry {
  readonly key: string;
  readonly description: string;
}

export interface ShortcutsOptions {
  readonly onTab: (tab: ShortcutTab) => void;
  readonly onNewTask: () => void;
  readonly onOpenSettings: () => void;
  readonly onToggleLimits?: () => void;
  readonly onEscape: () => void;
  readonly isBlocked?: () => boolean;
  readonly triggerEl?: HTMLElement | null;
}

export interface ShortcutsController {
  openLegend(): void;
  destroy(): void;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

const TAB_BY_DIGIT: Readonly<Record<string, ShortcutTab>> = {
  '1': 'tasks',
  '2': 'team',
  '3': 'office',
};

const TAB_BY_CODE: Readonly<Record<string, ShortcutTab>> = {
  Digit1: 'tasks',
  Digit2: 'team',
  Digit3: 'office',
};

const SHORTCUT_ENTRIES: readonly ShortcutEntry[] = [
  { key: '1', description: 'Раздел «Разговоры»' },
  { key: '2', description: 'Раздел «Команда»' },
  { key: '3', description: 'Раздел «Сотрудники»' },
  { key: 'N', description: 'Новая задача' },
  { key: 'L', description: 'Открыть лимиты и квоты' },
  { key: ',', description: 'Открыть настройки' },
  { key: '?', description: 'Показать горячие клавиши' },
  { key: 'Esc', description: 'Закрыть панель или окно' },
];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.closest(EDITABLE_SELECTOR) !== null;
}

function hasOpenDialog(): boolean {
  return document.querySelector('dialog[open]') !== null;
}

function hasOpenDrawer(): boolean {
  return document.querySelector('.drawer-backdrop:not([hidden])') !== null;
}

function buildLegendContent(entries: readonly ShortcutEntry[]): HTMLElement {
  const root = document.createElement('div');
  root.className = 'shortcut-legend';

  const intro = document.createElement('p');
  intro.className = 'shortcut-legend-intro';
  intro.innerHTML =
    `<span class="shortcut-legend-icon" aria-hidden="true">${icon('keyboard', 18)}</span>` +
    '<span>Быстрые клавиши действуют вне полей ввода.</span>';

  const list = document.createElement('dl');
  list.className = 'shortcut-list';

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';

    const dt = document.createElement('dt');
    const kbd = document.createElement('kbd');
    kbd.className = 'kbd';
    kbd.textContent = entry.key;
    dt.appendChild(kbd);

    const dd = document.createElement('dd');
    dd.textContent = entry.description;

    row.append(dt, dd);
    list.appendChild(row);
  }

  root.append(intro, list);
  return root;
}

function resolveTabShortcut(event: KeyboardEvent): ShortcutTab | undefined {
  if (event.shiftKey) return undefined;
  return TAB_BY_DIGIT[event.key] ?? TAB_BY_CODE[event.code];
}

function isNewTaskShortcut(event: KeyboardEvent): boolean {
  if (event.shiftKey) return false;
  return event.key.toLowerCase() === 'n' || event.code === 'KeyN';
}

function isLimitsShortcut(event: KeyboardEvent): boolean {
  if (event.shiftKey) return false;
  return event.key.toLowerCase() === 'l' || event.code === 'KeyL';
}

function isSettingsShortcut(event: KeyboardEvent): boolean {
  return event.key === ',' || (event.code === 'Comma' && !event.shiftKey);
}

/** Bind global keyboard shortcuts and the shortcuts legend modal. */
export function mountShortcuts(options: ShortcutsOptions): ShortcutsController {
  const triggerEl = options.triggerEl ?? null;
  let legendModal: { close: () => void } | null = null;
  let destroyed = false;

  const openLegend = (): void => {
    if (destroyed || legendModal || hasOpenDialog()) return;
    legendModal = showModal({
      title: 'Горячие клавиши',
      className: 'shortcuts-dialog',
      content: buildLegendContent(SHORTCUT_ENTRIES),
      actions: [
        {
          label: 'Закрыть',
          kind: 'default',
          onClick: ({ close }) => close(),
        },
      ],
      onClose: () => {
        legendModal = null;
      },
    });
  };

  const handleKeydown = (event: KeyboardEvent): void => {
    if (destroyed || event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (hasOpenDialog()) return;

    if (event.key === 'Escape') {
      options.onEscape();
      return;
    }

    if (hasOpenDrawer() || options.isBlocked?.()) return;
    if (isEditableTarget(event.target) || event.repeat) return;

    if (event.key === '?') {
      event.preventDefault();
      openLegend();
      return;
    }

    const tab = resolveTabShortcut(event);
    if (tab) {
      event.preventDefault();
      options.onTab(tab);
      return;
    }

    if (isNewTaskShortcut(event)) {
      event.preventDefault();
      options.onNewTask();
      return;
    }

    if (options.onToggleLimits && isLimitsShortcut(event)) {
      event.preventDefault();
      options.onToggleLimits();
      return;
    }

    if (isSettingsShortcut(event)) {
      event.preventDefault();
      options.onOpenSettings();
    }
  };

  const handleTriggerClick = (): void => {
    openLegend();
  };

  document.addEventListener('keydown', handleKeydown);
  triggerEl?.addEventListener('click', handleTriggerClick);

  return {
    openLegend,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      document.removeEventListener('keydown', handleKeydown);
      triggerEl?.removeEventListener('click', handleTriggerClick);
      legendModal?.close();
      legendModal = null;
    },
  };
}
