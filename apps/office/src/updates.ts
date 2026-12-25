// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import type { ClientMessage, OfficeRelease, UpdateState } from '@land/protocol';
import { icon, type IconName } from './icons';
import {
  AUTHORS_LABEL,
  DONATION_URL,
  LICENSE_SUMMARY,
  REPO_URL,
  esc,
  formatDateTime,
  safeHref,
} from './utils';

const RELEASES_URL = `${REPO_URL}/releases`;
const BUSY_PHASES: ReadonlySet<UpdateState['phase']> = new Set([
  'checking',
  'preparing',
  'switching',
]);
const UPDATE_STEPS = ['Подготовка копии', 'Проверки и сборка', 'Перезапуск'] as const;

interface StatusMeta {
  iconName: IconName;
  badgeClass: string;
  label: string;
  title: string;
}

function resolveStatusMeta(
  state: UpdateState | undefined,
  online: boolean,
  reloadRequired: boolean,
): StatusMeta {
  if (reloadRequired) {
    return {
      iconName: 'refresh',
      badgeClass: 'badge-ok',
      label: 'Требуется перезагрузка',
      title: 'Обновление готово',
    };
  }
  if (!online) {
    return {
      iconName: 'warn',
      badgeClass: 'badge-warn',
      label: 'Ожидание связи',
      title: 'Обновления офиса',
    };
  }
  if (!state) {
    return {
      iconName: 'update',
      badgeClass: 'badge-muted',
      label: 'Подключение',
      title: 'Обновления офиса',
    };
  }

  switch (state.phase) {
    case 'checking':
      return {
        iconName: 'update',
        badgeClass: 'badge-info',
        label: 'Проверка',
        title: 'Проверка обновлений',
      };
    case 'preparing':
      return {
        iconName: 'download',
        badgeClass: 'badge-info',
        label: 'Подготовка',
        title: 'Подготовка обновления',
      };
    case 'switching':
      return {
        iconName: 'refresh',
        badgeClass: 'badge-info',
        label: 'Перезапуск',
        title: 'Перезапуск офиса',
      };
    case 'available':
      return {
        iconName: 'download',
        badgeClass: 'badge-info',
        label: 'Есть обновление',
        title: 'Доступна новая версия',
      };
    case 'done':
      return {
        iconName: 'check',
        badgeClass: 'badge-ok',
        label: 'Актуально',
        title: 'Обновление завершено',
      };
    case 'failed':
      return {
        iconName: 'error',
        badgeClass: 'badge-bad',
        label: 'Ошибка',
        title: 'Не удалось обновить',
      };
    case 'idle':
    default:
      return {
        iconName: 'check',
        badgeClass: 'badge-muted',
        label: 'Готово',
        title: 'Обновления офиса',
      };
  }
}

function renderStatusMessage(
  state: UpdateState | undefined,
  online: boolean,
  reloadRequired: boolean,
): string {
  if (reloadRequired) {
    return 'Новая версия запущена. Обновите страницу, когда закончите работу с формами и задачами.';
  }
  if (!online) {
    return 'Связь с офисом восстанавливается. Во время установки обновления это штатная пауза.';
  }
  return state?.message || 'Подключение к серверу обновлений.';
}

function renderReloadBanner(currentVersion: string | undefined): string {
  const versionText = currentVersion ? ` (версия ${esc(currentVersion)})` : '';
  return `<div class="card update-reload-banner" role="status" aria-live="polite">
    <div class="update-banner-head">
      <span class="badge badge-ok">${icon('check', 14)}<span>Обновление применено</span></span>
    </div>
    <p class="note">Переключение завершено${versionText}. Страница не перезагружается автоматически, чтобы не потерять несохранённый ввод.</p>
    <div class="update-actions">
      <button type="button" class="btn primary small" data-reload>${icon('refresh', 14)}<span>Обновить страницу</span></button>
    </div>
  </div>`;
}

function renderVersionBlock(
  state: UpdateState | undefined,
  release: OfficeRelease | undefined,
): string {
  const current = state?.current ? esc(state.current) : 'не определена';
  const nextLine = release
    ? `<p class="note">Доступна версия: <strong>${esc(release.version)}</strong></p>`
    : '';
  return `<div class="card update-version-card">
    <p class="update-version">Установлена версия ${current}</p>
    ${nextLine}
  </div>`;
}

function renderReleaseDetails(release: OfficeRelease): string {
  const releaseHref = safeHref(release.url) ?? safeHref(RELEASES_URL);
  const notes = esc(release.notes || 'Описание релиза пока не заполнено.');
  const releaseLink = releaseHref
    ? `<a class="btn small" href="${esc(releaseHref)}" target="_blank" rel="noopener noreferrer">${icon('external', 14)}<span>Открыть релиз на GitHub</span></a>`
    : '';
  return `<details class="card update-release-details">
    <summary>Что нового в ${esc(release.version)}</summary>
    <div class="release-notes">${notes}</div>
    ${releaseLink}
  </details>`;
}

function renderConfirmBox(release: OfficeRelease): string {
  return `<div class="update-confirm" role="alertdialog" aria-label="Подтверждение обновления">
    <p class="note warn">${icon('warn', 14)} <span>Установить версию ${esc(release.version)} и перезапустить офис? Дождитесь завершения активных задач. Несохранённый текст в формах пропадёт после перезагрузки страницы.</span></p>
    <div class="update-actions">
      <button type="button" class="btn primary small" data-confirm>${icon('download', 14)}<span>Обновить офис</span></button>
      <button type="button" class="btn small" data-cancel>Отмена</button>
    </div>
  </div>`;
}

function renderSteps(): string {
  const items = UPDATE_STEPS.map((step) => `<li>${esc(step)}</li>`).join('');
  return `<ol class="update-steps">${items}</ol>`;
}

function renderFooter(): string {
  const releasesHref = safeHref(RELEASES_URL);
  const donationHref = safeHref(DONATION_URL);
  const releasesLink = releasesHref
    ? `<a class="btn small" href="${esc(releasesHref)}" target="_blank" rel="noopener noreferrer">${icon('external', 14)}<span>Все релизы на GitHub</span></a>`
    : '';
  const supportBlock = donationHref
    ? `<div class="support-notice">
        <span>Проект открыт и бесплатен. При желании его можно поддержать.</span>
        <a href="${esc(donationHref)}" target="_blank" rel="noopener noreferrer">${icon('heart', 14)}<span>Поддержать</span></a>
      </div>`
    : '';

  return `<footer class="update-footer">
    ${releasesLink}
    ${supportBlock}
    <p class="note">${esc(AUTHORS_LABEL)}. Лицензия ${esc(LICENSE_SUMMARY)}.</p>
  </footer>`;
}

export class UpdatePanel {
  private el: HTMLElement;
  private send: (message: ClientMessage) => boolean;
  private state?: UpdateState;
  private online = false;
  private confirm = false;
  private installedVersion?: string;
  private wasSwitching = false;
  private reloadRequired = false;

  constructor(el: HTMLElement, send: (message: ClientMessage) => boolean) {
    this.el = el;
    this.send = send;
    this.render();
  }

  set(state: UpdateState): void {
    const nextState: UpdateState = { ...state };
    if (!this.installedVersion && nextState.current) {
      this.installedVersion = nextState.current;
    }

    if (nextState.phase === 'switching') {
      this.wasSwitching = true;
    }

    const versionChanged = Boolean(
      this.installedVersion && nextState.current && nextState.current !== this.installedVersion,
    );
    const finishedRealSwitch = nextState.phase === 'done' && !nextState.simulated;
    const returnedFromSwitch = this.wasSwitching && nextState.phase === 'idle' && !nextState.simulated;

    if (versionChanged || finishedRealSwitch || returnedFromSwitch) {
      this.reloadRequired = true;
      this.wasSwitching = false;
    } else if (nextState.phase === 'failed') {
      this.wasSwitching = false;
    }

    this.state = nextState;
    if ((nextState.phase !== 'available' && nextState.phase !== 'failed') || !nextState.available) {
      this.setConfirm(false);
    }
    this.render();
  }

  setOnline(online: boolean): void {
    this.online = online;
    this.render();
  }

  destroy(): void {
    this.setConfirm(false);
  }

  private setConfirm(open: boolean): void {
    if (this.confirm === open) return;
    this.confirm = open;
    if (open) {
      document.addEventListener('keydown', this.handleConfirmEscape, true);
    } else {
      document.removeEventListener('keydown', this.handleConfirmEscape, true);
    }
  }

  private dismissConfirm(): void {
    this.setConfirm(false);
    this.render();
    this.el.querySelector<HTMLButtonElement>('[data-install]')?.focus({ preventScroll: true });
  }

  private handleConfirmEscape = (e: KeyboardEvent): void => {
    if (!this.confirm || this.el.hidden || !this.el.isConnected) return;
    if (this.el.closest('.drawer-backdrop')?.hasAttribute('hidden')) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key !== 'Escape' && e.key !== 'Esc' && e.code !== 'Escape') return;

    e.preventDefault();
    e.stopPropagation();
    this.dismissConfirm();
  };

  private reloadPage(): void {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  }

  private bindEvents(release: OfficeRelease | undefined): void {
    this.el.querySelector('[data-reload]')?.addEventListener('click', () => {
      this.reloadPage();
    });
    this.el.querySelector('[data-check]')?.addEventListener('click', () => {
      this.send({ type: 'updates.check' });
    });
    this.el.querySelector('[data-install]')?.addEventListener('click', () => {
      this.setConfirm(true);
      this.render();
      this.el
        .querySelector<HTMLButtonElement>('.update-confirm [data-cancel]')
        ?.focus({ preventScroll: true });
    });
    this.el.querySelector('[data-cancel]')?.addEventListener('click', () => {
      this.dismissConfirm();
    });
    this.el.querySelector('[data-confirm]')?.addEventListener('click', () => {
      if (release && this.online) {
        this.setConfirm(false);
        this.send({ type: 'updates.install', version: release.version, sha: release.sha });
        this.render();
      }
    });
  }

  private render(): void {
    const s = this.state;
    const busy = !!s && BUSY_PHASES.has(s.phase);
    const release = s?.available;
    const meta = resolveStatusMeta(s, this.online, this.reloadRequired);
    const statusMessage = renderStatusMessage(s, this.online, this.reloadRequired);
    const canInstall = Boolean(release && !busy && this.online && (s?.managed || s?.simulated));
    const checkedLabel =
      s?.checkedAt && Number.isFinite(s.checkedAt) ? formatDateTime(s.checkedAt) : '';

    const simulatedNotice = s?.simulated
      ? `<p class="note warn">${icon('warn', 14)} <span>Демонстрация: установка имитируется, файлы не меняются.</span></p>`
      : '';
    const unmanagedNotice =
      !s?.managed && !s?.simulated
        ? '<p class="note">Для установки из интерфейса запустите офис через npm start или npm run dev.</p>'
        : '';

    this.el.innerHTML = `<section class="update-panel">
      <header class="update-head">
        <h3>${esc(meta.title)}</h3>
        <span class="badge ${meta.badgeClass}">${icon(meta.iconName, 14)}<span>${esc(meta.label)}</span></span>
      </header>
      ${this.reloadRequired ? renderReloadBanner(s?.current) : ''}
      ${renderVersionBlock(s, release)}
      ${simulatedNotice}
      <p class="note" role="status">${esc(statusMessage)}</p>
      ${busy ? renderSteps() : ''}
      ${release ? renderReleaseDetails(release) : ''}
      ${unmanagedNotice}
      <div class="update-actions">
        <button type="button" class="btn small" data-check ${busy || !this.online ? 'disabled' : ''}>${icon('refresh', 14)}<span>Проверить обновления</span></button>
        ${release ? `<button type="button" class="btn primary small" data-install ${canInstall ? '' : 'disabled'}>${icon('download', 14)}<span>Установить версию ${esc(release.version)}</span></button>` : ''}
      </div>
      ${this.confirm && release ? renderConfirmBox(release) : ''}
      <p class="note">Новая версия готовится отдельно: исходный Git-каталог и зависимости не заменяются. Во время обновления новые задачи и изменение DNS недоступны. При неудачном запуске вернётся прежняя версия.</p>
      <p class="note">Локальные изменения блокируют установку. Резервная копия данных и журнал хранятся в .land-updates исходной установки. Автоматическая проверка выполняется при запуске и каждые 4 часа.</p>
      ${checkedLabel ? `<p class="note">Последняя проверка: ${esc(checkedLabel)}</p>` : ''}
      ${renderFooter()}
    </section>`;

    this.bindEvents(release);
  }
}
