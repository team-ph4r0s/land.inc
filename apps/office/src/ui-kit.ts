import {
  EXECUTOR_IDS,
  isCustomModelId,
  type ClientMessage,
  type Executor,
  type ModelCatalog,
} from '@land/protocol';
import { icon } from './icons';
import { store } from './store';
import { base, esc, formatCountdown, formatTokens, providerLabel } from './utils';

export { base, esc };

/** Capability badges in model lists: <option> holds plain text only. */
const BADGE_LABEL: Record<string, string> = {
  reasoning: 'рассуждения',
  fast: 'быстрая',
  alias: 'алиас',
  vision: 'зрение',
  custom: 'своя',
  cache: 'из кеша CLI',
  config: 'из конфига',
};

const EXECUTOR_SET: ReadonlySet<string> = new Set(EXECUTOR_IDS);
const CUSTOM_MODEL_VAL = '__custom__';
const TOAST_MAX_VISIBLE = 5;
const TOAST_FADE_MS = 220;
const RESCAN_SPIN_MS = 1200;

/** One line for a model in a <select>: its name followed by capability labels. */
export function modelOptionLabel(m: { label: string; badges?: string[] }): string {
  if (!m.badges?.length) return m.label;
  return `${m.label} (${m.badges.map((b) => BADGE_LABEL[b] ?? b).join(', ')})`;
}

/** Standard badge HTML snippet. */
export function badge(text: string, kind = 'default', title?: string): string {
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  return `<span class="badge ${esc(kind)}"${titleAttr}>${esc(text)}</span>`;
}

export interface ModalAction {
  label: string;
  kind?: 'primary' | 'danger' | 'default';
  onClick: (modal: { close: () => void }) => void;
}

export interface ShowModalOptions {
  title: string;
  content: HTMLElement | string;
  actions?: ModalAction[];
  onClose?: () => void;
  onCancel?: () => void;
  dismissible?: boolean;
  className?: string;
  /** Keep an already-open modal underneath instead of closing it first. */
  stack?: boolean;
}

let modalSeq = 0;
const dialogStack: Array<{ close: (reason?: 'programmatic' | 'cancel') => void }> = [];

function focusInitialElement(dialog: HTMLDialogElement, body: HTMLElement, footer: HTMLElement): void {
  const field = body.querySelector<HTMLElement>(
    'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])',
  );
  if (field) {
    field.focus({ preventScroll: true });
    return;
  }
  const primary = footer.querySelector<HTMLButtonElement>('.btn.primary:not([disabled])');
  if (primary) {
    primary.focus({ preventScroll: true });
    return;
  }
  const closeBtn = dialog.querySelector<HTMLButtonElement>('.modal-close');
  closeBtn?.focus({ preventScroll: true });
}

function buildModalActions(
  actions: ModalAction[] | undefined,
  footer: HTMLElement,
  controller: { close: () => void },
): void {
  if (!actions || actions.length === 0) {
    footer.classList.add('hidden');
    return;
  }
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${action.kind ?? 'default'}`;
    btn.textContent = action.label;
    btn.addEventListener('click', () => action.onClick(controller));
    footer.appendChild(btn);
  }
}

/** Show a native <dialog> modal with focus trap, Escape/backdrop handling, and focus restoration. */
export function showModal(options: ShowModalOptions): { close: () => void; modal: HTMLElement } {
  if (!options.stack) {
    // Prevent duplicate stacked modals cleanly.
    for (const entry of [...dialogStack].reverse()) {
      entry.close('programmatic');
    }
  }

  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismissible = options.dismissible ?? true;
  const titleId = `studio-dialog-title-${++modalSeq}`;

  const dialog = document.createElement('dialog');
  dialog.className = `studio-dialog ${options.className ?? ''}`.trim();
  dialog.setAttribute('aria-labelledby', titleId);

  const card = document.createElement('div');
  card.className = 'modal-card';

  const head = document.createElement('div');
  head.className = 'modal-head';
  head.innerHTML =
    `<h3 id="${titleId}">${esc(options.title)}</h3>` +
    `<button type="button" class="modal-close" aria-label="Закрыть">${icon('close', 16)}</button>`;

  const body = document.createElement('div');
  body.className = 'modal-body';
  if (typeof options.content === 'string') {
    body.innerHTML = options.content;
  } else {
    body.appendChild(options.content);
  }

  const footer = document.createElement('div');
  footer.className = 'modal-footer';

  let closed = false;
  let wasCancelled = false;
  let pointerDownOnBackdrop = false;

  const close = (reason: 'programmatic' | 'cancel' = 'programmatic'): void => {
    if (closed) return;
    closed = true;
    wasCancelled = reason === 'cancel';
    if (dialog.open) {
      dialog.close(reason);
    } else {
      finalize();
    }
  };

  const dialogEntry = { close };

  const finalize = (): void => {
    const idx = dialogStack.indexOf(dialogEntry);
    if (idx !== -1) {
      dialogStack.splice(idx, 1);
    }
    dialog.remove();
    if (opener && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
    if (wasCancelled) {
      options.onCancel?.();
    }
    options.onClose?.();
  };

  const controller = {
    close: () => close('programmatic'),
    modal: dialog,
  };

  dialog.addEventListener('close', finalize, { once: true });

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (dismissible) close('cancel');
  });

  dialog.addEventListener('pointerdown', (event) => {
    pointerDownOnBackdrop = event.target === dialog;
  });

  dialog.addEventListener('click', (event) => {
    if (dismissible && pointerDownOnBackdrop && event.target === dialog) {
      close('cancel');
    }
    pointerDownOnBackdrop = false;
  });

  head.querySelector<HTMLButtonElement>('.modal-close')!.addEventListener('click', () => {
    close('cancel');
  });

  buildModalActions(options.actions, footer, controller);

  card.append(head, body, footer);
  dialog.appendChild(card);
  document.body.appendChild(dialog);

  dialogStack.push(dialogEntry);
  dialog.showModal();
  focusInitialElement(dialog, body, footer);

  return controller;
}

export type ToastKind = 'info' | 'ok' | 'warn' | 'bad';

const TOAST_ICON_NAME: Record<ToastKind, 'info' | 'check' | 'warn' | 'error'> = {
  info: 'info',
  ok: 'check',
  warn: 'warn',
  bad: 'error',
};

let toastStack: HTMLElement | null = null;
const toastCleanupMap = new WeakMap<HTMLElement, () => void>();

function ensureToastStack(): HTMLElement {
  if (toastStack && toastStack.isConnected) return toastStack;
  toastStack = document.createElement('div');
  toastStack.className = 'toast-stack toast-container';
  toastStack.setAttribute('aria-live', 'polite');
  toastStack.setAttribute('aria-relevant', 'additions text');
  document.body.appendChild(toastStack);
  return toastStack;
}

/** Show an accessible toast notification with icon, dismiss button, and safe timer cleanup. */
export function showToast(message: string, kind: ToastKind = 'info', durationMs = 3500): void {
  const stack = ensureToastStack();

  while (stack.children.length >= TOAST_MAX_VISIBLE) {
    const oldest = stack.firstElementChild as HTMLElement | null;
    if (!oldest) break;
    const cleanup = toastCleanupMap.get(oldest);
    if (cleanup) cleanup();
    else oldest.remove();
  }

  const item = document.createElement('div');
  item.className = `toast-item ${kind}`;
  item.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
  item.setAttribute('aria-atomic', 'true');
  if (kind === 'bad') {
    item.setAttribute('aria-live', 'assertive');
  }

  const iconEl = document.createElement('span');
  iconEl.className = 'toast-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  iconEl.innerHTML = icon(TOAST_ICON_NAME[kind], 16);

  const textEl = document.createElement('span');
  textEl.className = 'toast-message';
  textEl.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Закрыть уведомление');
  closeBtn.innerHTML = icon('close', 14);

  let dismissed = false;
  let hideTimer: number | null = null;
  let removeTimer: number | null = null;

  const clearTimers = (): void => {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (removeTimer !== null) {
      window.clearTimeout(removeTimer);
      removeTimer = null;
    }
  };

  const removeNow = (): void => {
    if (dismissed) return;
    dismissed = true;
    clearTimers();
    toastCleanupMap.delete(item);
    item.remove();
  };

  const dismiss = (): void => {
    if (dismissed) return;
    clearTimers();
    item.classList.add('fading');
    removeTimer = window.setTimeout(removeNow, TOAST_FADE_MS);
  };

  toastCleanupMap.set(item, removeNow);
  closeBtn.addEventListener('click', dismiss);

  item.append(iconEl, textEl, closeBtn);
  stack.appendChild(item);

  if (durationMs > 0) {
    hideTimer = window.setTimeout(dismiss, durationMs);
  }
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
    return sharedAudioCtx;
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  sharedAudioCtx = new AudioCtx();
  return sharedAudioCtx;
}

function scheduleChime(ctx: AudioContext): void {
  const now = ctx.currentTime;
  const notes = [
    { freq: 587.33, start: 0, dur: 0.35 },
    { freq: 880, start: 0.12, dur: 0.43 },
  ];

  for (const note of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(note.freq, now + note.start);
    gain.gain.setValueAtTime(0.08, now + note.start);
    gain.gain.exponentialRampToValueAtTime(0.001, now + note.start + note.dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
    osc.start(now + note.start);
    osc.stop(now + note.start + note.dur);
  }
}

/** Subtle Web Audio completion chime backed by a singleton AudioContext. */
export function playCompletionChime(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().then(
        () => scheduleChime(ctx),
        () => undefined,
      );
      return;
    }
    scheduleChime(ctx);
  } catch {
    // Ignore audio failures caused by autoplay policies or missing devices.
  }
}

/** Request browser notification permission strictly from an explicit user gesture. */
export async function requestDesktopNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted' || Notification.permission === 'denied') {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/** Send a desktop browser notification only when permission was already granted. */
export function notifyDesktop(title: string, body: string): void {
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    new Notification(title, { body, icon: '/favicon.svg' });
  } catch {
    // Ignore notification errors in restricted browser contexts.
  }
}

export interface ModelSelectOptions {
  container: HTMLElement;
  send: (msg: ClientMessage) => boolean;
  filterExecutor?: Executor;
  initialExecutor?: Executor;
  initialModel?: string;
  initialEffort?: string;
  showUnified?: boolean;
  showEffort?: boolean;
  onChange?: (val: { executor: Executor; model: string; effort?: string }) => void;
  onExecutorChange?: (executor: Executor) => void;
}

export interface ModelSelectController {
  getValue(): { executor: Executor; model: string; effort?: string };
  setValue(executor: Executor, model: string, effort?: string): void;
  setFilterExecutor(executor: Executor | undefined): void;
  updateCatalog(): void;
  destroy(): void;
}

let modelSelectSeq = 0;

function customPlaceholder(executor: Executor): string {
  if (executor === 'ollama') return 'Например: qwen2.5-coder:32b';
  if (executor === 'gemini') return 'Например: gemini-2.5-pro';
  if (executor === 'claude') return 'Например: claude-sonnet-4-6';
  if (executor === 'codex') return 'Например: gpt-5.4 или o4-mini';
  if (executor === 'antigravity') return 'Например: gemini-2.5-pro или gemini-3.1-pro-high';
  if (executor === 'devin') return 'Например: swe-2.1 или swe-2.1-ultrafast';
  return 'Идентификатор модели';
}

function isExecutorId(value: string | undefined): value is Executor {
  return value !== undefined && EXECUTOR_SET.has(value);
}

/**
 * Catalog-backed model selector covering all 6 executors with optgroups,
 * capability labels, validated custom model IDs, live limit hints, and effort selector.
 */
export function modelSelect(opts: ModelSelectOptions): ModelSelectController {
  const { container, send, onChange, onExecutorChange } = opts;
  const uid = ++modelSelectSeq;
  const customHintId = `model-custom-hint-${uid}`;

  let currentExecutor: Executor = opts.initialExecutor ?? opts.filterExecutor ?? 'codex';
  let currentModel: string = opts.initialModel ?? '';
  let currentEffort: string = opts.initialEffort ?? '';
  let filterExecutor: Executor | undefined = opts.filterExecutor;
  const showUnified = opts.showUnified ?? true;
  const showEffort = opts.showEffort ?? true;
  let rescanTimer: number | null = null;

  container.innerHTML = `
    <div class="model-select-wrapper">
      <div class="model-select-controls">
        <select class="model-select" aria-label="Модель"></select>
        <button type="button" class="btn-rescan" title="Обновить каталог моделей" aria-label="Обновить каталог моделей">${icon('refresh', 14)}</button>
      </div>
      <input
        type="text"
        class="model-custom-input"
        aria-label="Свой идентификатор модели"
        aria-describedby="${customHintId}"
        placeholder="${esc(customPlaceholder(currentExecutor))}"
        maxlength="120"
        spellcheck="false"
        autocomplete="off"
        hidden
      />
      <p class="model-custom-hint" id="${customHintId}" hidden>Допустимы латиница, цифры и символы . _ - : / @ [ ]</p>
      <div class="model-limit-hint" hidden aria-live="polite"></div>
      <div class="effort-select-row" ${showEffort ? '' : 'hidden'}>
        <label class="effort-label">Уровень рассуждений
          <select class="effort-select" aria-label="Уровень рассуждений"></select>
        </label>
      </div>
    </div>
  `;

  const modelSelectEl = container.querySelector<HTMLSelectElement>('.model-select')!;
  const rescanBtn = container.querySelector<HTMLButtonElement>('.btn-rescan')!;
  const customInputEl = container.querySelector<HTMLInputElement>('.model-custom-input')!;
  const customHintEl = container.querySelector<HTMLElement>('.model-custom-hint')!;
  const limitHintEl = container.querySelector<HTMLElement>('.model-limit-hint')!;
  const effortSelectEl = container.querySelector<HTMLSelectElement>('.effort-select')!;
  const effortRowEl = container.querySelector<HTMLElement>('.effort-select-row')!;

  function updateLimitHint(): void {
    const snap = store.getProviderQuota(currentExecutor);
    if (!snap) {
      limitHintEl.hidden = true;
      limitHintEl.textContent = '';
      limitHintEl.className = 'model-limit-hint';
      return;
    }
    const now = Date.now();
    if (typeof snap.cooldownUntil === 'number' && snap.cooldownUntil > now) {
      limitHintEl.hidden = false;
      limitHintEl.className = 'model-limit-hint is-bad';
      limitHintEl.textContent = `Провайдер на паузе: осталось ~${formatCountdown(snap.cooldownUntil, now)}`;
      return;
    }
    const modelId = modelSelectEl.value === CUSTOM_MODEL_VAL ? customInputEl.value.trim() : modelSelectEl.value;
    const modelUsage = modelId ? store.getModelUsage(currentExecutor, modelId) : undefined;
    const parts: string[] = [];
    if (snap.status === 'near-limit') parts.push('близко к лимиту');
    const winWithPct = snap.windows.find((w) => typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent));
    if (winWithPct && typeof winWithPct.usedPercent === 'number') {
      parts.push(`${winWithPct.label}: ${Math.round(winWithPct.usedPercent)}%`);
    }
    if (modelUsage && (modelUsage.requestsDay > 0 || modelUsage.inputTokens > 0 || modelUsage.outputTokens > 0)) {
      const tok = modelUsage.inputTokens > 0 || modelUsage.outputTokens > 0
        ? ` (${formatTokens(modelUsage.inputTokens)} → ${formatTokens(modelUsage.outputTokens)} ток)`
        : '';
      parts.push(`сегодня: ${modelUsage.requestsDay} запр.${tok}`);
    } else if (snap.source === 'unlimited') {
      parts.push('локально, без внешнего лимита');
    }
    if (parts.length === 0) {
      limitHintEl.hidden = true;
      limitHintEl.textContent = '';
      limitHintEl.className = 'model-limit-hint';
      return;
    }
    limitHintEl.hidden = false;
    limitHintEl.className = snap.status === 'near-limit' ? 'model-limit-hint is-warn' : 'model-limit-hint';
    limitHintEl.textContent = parts.join(' · ');
  }

  function updateCustomValidity(): void {
    const isCustom = modelSelectEl.value === CUSTOM_MODEL_VAL;
    if (!isCustom) {
      customInputEl.removeAttribute('aria-invalid');
      customInputEl.classList.remove('is-invalid');
      customHintEl.hidden = true;
      return;
    }
    const raw = customInputEl.value.trim();
    const invalid = raw.length > 0 && !isCustomModelId(raw);
    customInputEl.classList.toggle('is-invalid', invalid);
    if (invalid) {
      customInputEl.setAttribute('aria-invalid', 'true');
    } else {
      customInputEl.removeAttribute('aria-invalid');
    }
    customHintEl.hidden = !invalid;
  }

  function updateEfforts(): void {
    if (!showEffort) {
      effortRowEl.hidden = true;
      return;
    }
    effortRowEl.hidden = false;

    const selectedOpt = modelSelectEl.selectedOptions[0];
    const ex = isExecutorId(selectedOpt?.dataset.executor) ? selectedOpt.dataset.executor : currentExecutor;
    const modelId = modelSelectEl.value === CUSTOM_MODEL_VAL ? customInputEl.value.trim() : modelSelectEl.value;

    const modelObj = store.catalog.models.find((m) => m.id === modelId && m.executor === ex);
    const efforts = modelObj?.efforts ?? [];
    const defaultEffort = modelObj?.defaultEffort;

    let effortHtml = `<option value="">по умолчанию${defaultEffort ? ` (${esc(defaultEffort)})` : ''}</option>`;
    for (const ef of efforts) {
      effortHtml += `<option value="${esc(ef)}" ${ef === currentEffort ? 'selected' : ''}>${esc(ef)}</option>`;
    }

    effortSelectEl.innerHTML = effortHtml;
    effortSelectEl.disabled = efforts.length === 0;

    if (currentEffort && efforts.includes(currentEffort)) {
      effortSelectEl.value = currentEffort;
    } else if (!efforts.includes(currentEffort)) {
      currentEffort = '';
    }
  }

  function populateModels(): void {
    const catalog: ModelCatalog = store.catalog;
    const executorsToRender: readonly Executor[] = filterExecutor
      ? [filterExecutor]
      : showUnified
        ? EXECUTOR_IDS
        : [currentExecutor];

    let html = '';
    let optionCount = 0;
    let foundCurrent = false;

    for (const ex of executorsToRender) {
      const models = catalog.models.filter((m) => m.executor === ex);
      if (models.length === 0) continue;

      html += `<optgroup label="${esc(providerLabel(ex))}">`;
      for (const m of models) {
        const isSel = m.id === currentModel && (filterExecutor ? true : m.executor === currentExecutor);
        if (isSel) foundCurrent = true;
        optionCount += 1;
        html += `<option value="${esc(m.id)}" data-executor="${esc(m.executor)}" ${isSel ? 'selected' : ''}>${esc(modelOptionLabel(m))}</option>`;
      }
      html += '</optgroup>';
    }

    const isCustom = !foundCurrent && currentModel.length > 0 && currentModel !== CUSTOM_MODEL_VAL;
    if (optionCount === 0 && !isCustom) {
      html += '<option value="" disabled selected>Модели не найдены</option>';
    }
    html += `<option value="${CUSTOM_MODEL_VAL}" ${isCustom ? 'selected' : ''}>Указать свою модель</option>`;

    modelSelectEl.innerHTML = html;
    customInputEl.placeholder = customPlaceholder(currentExecutor);

    if (isCustom) {
      customInputEl.hidden = false;
      customInputEl.value = currentModel;
    } else {
      customInputEl.hidden = modelSelectEl.value !== CUSTOM_MODEL_VAL;
      if (customInputEl.hidden) customInputEl.value = '';
    }

    updateCustomValidity();
    updateEfforts();
    updateLimitHint();
  }

  function emitChange(): void {
    const selectedOpt = modelSelectEl.selectedOptions[0];
    const isCustom = modelSelectEl.value === CUSTOM_MODEL_VAL;
    const optExecutor = selectedOpt?.dataset.executor;

    if (isExecutorId(optExecutor) && !filterExecutor && showUnified && optExecutor !== currentExecutor) {
      currentExecutor = optExecutor;
      customInputEl.placeholder = customPlaceholder(currentExecutor);
      onExecutorChange?.(optExecutor);
    }

    const modelVal = isCustom ? customInputEl.value.trim() : modelSelectEl.value;
    currentModel = modelVal;
    currentEffort = effortSelectEl.value;

    onChange?.({
      executor: currentExecutor,
      model: modelVal,
      effort: currentEffort || undefined,
    });
  }

  modelSelectEl.addEventListener('change', () => {
    const isCustom = modelSelectEl.value === CUSTOM_MODEL_VAL;
    customInputEl.hidden = !isCustom;
    if (isCustom) {
      customInputEl.focus();
    }
    updateCustomValidity();
    updateEfforts();
    updateLimitHint();
    emitChange();
  });

  customInputEl.addEventListener('input', () => {
    updateCustomValidity();
    updateEfforts();
    updateLimitHint();
    emitChange();
  });

  effortSelectEl.addEventListener('change', () => {
    currentEffort = effortSelectEl.value;
    emitChange();
  });

  rescanBtn.addEventListener('click', () => {
    rescanBtn.classList.add('spinning');
    send({ type: 'models.rescan' });
    showToast('Запрошено обновление каталога моделей', 'info');
    if (rescanTimer !== null) {
      window.clearTimeout(rescanTimer);
    }
    rescanTimer = window.setTimeout(() => {
      rescanTimer = null;
      rescanBtn.classList.remove('spinning');
    }, RESCAN_SPIN_MS);
  });

  const unsub = store.on('catalog', () => {
    populateModels();
  });
  const unsubQuotas = store.on('quotas', () => {
    updateLimitHint();
  });

  populateModels();

  return {
    getValue: () => {
      const isCustom = modelSelectEl.value === CUSTOM_MODEL_VAL;
      const modelVal = isCustom ? customInputEl.value.trim() : modelSelectEl.value;
      return {
        executor: currentExecutor,
        model: modelVal,
        effort: effortSelectEl.value || undefined,
      };
    },
    setValue: (ex: Executor, model: string, effort?: string) => {
      currentExecutor = ex;
      currentModel = model;
      currentEffort = effort ?? '';
      populateModels();
    },
    setFilterExecutor: (ex?: Executor) => {
      const changed = Boolean(ex && ex !== currentExecutor);
      filterExecutor = ex;
      if (ex) currentExecutor = ex;
      if (changed) {
        currentModel = '';
        currentEffort = '';
      }
      populateModels();
    },
    updateCatalog: () => {
      populateModels();
    },
    destroy: () => {
      unsub();
      unsubQuotas();
      if (rescanTimer !== null) {
        window.clearTimeout(rescanTimer);
        rescanTimer = null;
      }
    },
  };
}
