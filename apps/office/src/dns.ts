import type { ClientMessage, DnsAdapter, DnsFamily, DnsProbe, DnsSettings, DnsState, ServerMessage } from '@land/protocol';
import { icon } from './icons';
import { detectOs, esc, randomId, type ClientOs } from './utils';

type Operation = 'read' | 'test' | 'apply' | 'restore';
type FamilyKey = 'ipv4' | 'ipv6';
type DnsResult = Extract<ServerMessage, { type: 'dns.result' }>;

interface OsCopy {
  intro: string;
  refreshBtn: string;
  adapterLabel: string;
  emptyList: string;
  notLoaded: string;
  unknownAllWarn: string;
  unknownIpv4Warn: string;
  ipv6UnboundNote: string;
  ipv6UnboundOption: string;
  ipv6UnboundSummary: string;
  confirmSimulated: string;
  confirmReal: string;
  pendingElevation: string;
  pendingRead: string;
}

const REQUIRED_PROBE_HOSTS = [
  'api.anthropic.com',
  'api.openai.com',
  'generativelanguage.googleapis.com',
] as const;

const FAMILIES: readonly FamilyKey[] = ['ipv4', 'ipv6'];

const OS_COPY: Record<ClientOs, OsCopy> = {
  windows: {
    intro: 'DNS выбранного сетевого адаптера (PowerShell) действует для всех использующих его приложений, включая CLI-агентов. VPN и приложения со своим DNS или DoH могут использовать другие серверы.',
    refreshBtn: 'Обновить адаптеры и DNS',
    adapterLabel: 'Сетевой адаптер',
    emptyList: 'Нет доступных активных адаптеров.',
    notLoaded: 'Откройте вкладку при подключённом демоне, чтобы загрузить адаптеры.',
    unknownAllWarn: 'Источник текущих DNS не определён. Применение заблокировано, так как нельзя гарантировать восстановление. Обновите список или проверьте параметры сетевого адаптера в Windows через PowerShell.',
    unknownIpv4Warn: 'Источник текущих DNS IPv4 не определён. Применение заблокировано, так как нельзя гарантировать восстановление IPv4. Обновите список или проверьте параметры сетевого адаптера в Windows через PowerShell.',
    ipv6UnboundNote: 'IPv6 не привязан к адаптеру: изменения затронут только IPv4',
    ipv6UnboundOption: 'Не привязан к адаптеру',
    ipv6UnboundSummary: 'IPv6 не привязан к адаптеру (не изменяется)',
    confirmSimulated: 'Тестовый режим: настройки Windows не изменяются.',
    confirmReal: 'Изменятся DNS этого сетевого адаптера для всех приложений. Windows покажет запрос UAC для подтверждения прав администратора. Снимок прежних настроек сохранится до изменения.',
    pendingElevation: 'Ожидаем результат. Если Windows показывает UAC, подтвердите действие или отмените его.',
    pendingRead: 'Читаем настройки сетевых адаптеров...',
  },
  macos: {
    intro: 'DNS выбранной сетевой службы (networksetup) действует для всех использующих её приложений, включая CLI-агентов. VPN и приложения со своим DNS или DoH могут использовать другие серверы.',
    refreshBtn: 'Обновить службы и DNS',
    adapterLabel: 'Сетевая служба',
    emptyList: 'Нет доступных сетевых служб.',
    notLoaded: 'Откройте вкладку при подключённом демоне, чтобы загрузить сетевые службы.',
    unknownAllWarn: 'Источник текущих DNS не определён. Применение заблокировано, так как нельзя гарантировать восстановление. Обновите список или проверьте параметры сетевой службы через networksetup.',
    unknownIpv4Warn: 'Источник текущих DNS IPv4 не определён. Применение заблокировано, так как нельзя гарантировать восстановление IPv4. Обновите список или проверьте параметры сетевой службы через networksetup.',
    ipv6UnboundNote: 'IPv6 не привязан к сетевой службе: изменения затронут только IPv4',
    ipv6UnboundOption: 'Не привязан к сетевой службе',
    ipv6UnboundSummary: 'IPv6 не привязан к сетевой службе (не изменяется)',
    confirmSimulated: 'Тестовый режим: настройки macOS не изменяются.',
    confirmReal: 'Изменятся DNS этой сетевой службы через networksetup для всех приложений. Появится системный запрос пароля администратора. Снимок прежних настроек сохранится до изменения.',
    pendingElevation: 'Ожидаем результат. Если macOS показывает системный запрос пароля, подтвердите действие или отмените его.',
    pendingRead: 'Читаем настройки сетевых служб...',
  },
  linux: {
    intro: 'DNS выбранного сетевого подключения (NetworkManager / nmcli или systemd-resolved / resolvectl) действует для всех использующих его приложений, включая CLI-агентов. VPN и приложения со своим DNS или DoH могут использовать другие серверы.',
    refreshBtn: 'Обновить подключения и DNS',
    adapterLabel: 'Сетевое подключение',
    emptyList: 'Нет доступных активных подключений.',
    notLoaded: 'Откройте вкладку при подключённом демоне, чтобы загрузить сетевые подключения.',
    unknownAllWarn: 'Источник текущих DNS не определён. Применение заблокировано, так как нельзя гарантировать восстановление. Обновите список или проверьте параметры через NetworkManager (nmcli) или systemd-resolved (resolvectl).',
    unknownIpv4Warn: 'Источник текущих DNS IPv4 не определён. Применение заблокировано, так как нельзя гарантировать восстановление IPv4. Обновите список или проверьте параметры через NetworkManager (nmcli) или systemd-resolved (resolvectl).',
    ipv6UnboundNote: 'IPv6 не привязан к подключению: изменения затронут только IPv4',
    ipv6UnboundOption: 'Не привязан к подключению',
    ipv6UnboundSummary: 'IPv6 не привязан к подключению (не изменяется)',
    confirmSimulated: 'Тестовый режим: настройки Linux не изменяются.',
    confirmReal: 'Изменятся DNS этого подключения через NetworkManager (nmcli) или systemd-resolved (resolvectl) для всех приложений. Потребуются права администратора. Снимок прежних настроек сохранится до изменения.',
    pendingElevation: 'Ожидаем результат. Если система запрашивает права администратора, подтвердите действие или отмените его.',
    pendingRead: 'Читаем настройки сетевых подключений...',
  },
};

function cloneFamily(family: DnsFamily): DnsFamily {
  return { mode: family.mode, servers: [...family.servers] };
}

function cloneSettings(settings: DnsSettings): DnsSettings {
  return { ipv4: cloneFamily(settings.ipv4), ipv6: cloneFamily(settings.ipv6) };
}

function isIpv6Unbound(adapter: DnsAdapter | undefined): boolean {
  return !!adapter && adapter.ipv6.mode === 'unknown' && adapter.ipv4.mode !== 'unknown';
}

function isAdapterBlocked(adapter: DnsAdapter | undefined): boolean {
  if (!adapter) return true;
  return adapter.ipv4.mode === 'unknown';
}

function formatFamilySummary(value: DnsFamily, unboundIpv6: boolean, copy: OsCopy): string {
  if (value.mode === 'auto') {
    return value.servers.length ? `Автоматически (DHCP): ${value.servers.join(', ')}` : 'Автоматически (DHCP)';
  }
  if (value.mode === 'unknown') {
    return unboundIpv6 ? copy.ipv6UnboundSummary : 'Источник не определён';
  }
  return value.servers.join(', ');
}

function buildProbeHostOrder(probes: readonly DnsProbe[] | undefined): string[] {
  const hosts: string[] = [...REQUIRED_PROBE_HOSTS];
  if (!probes) return hosts;
  for (const probe of probes) {
    if (!hosts.includes(probe.host)) hosts.push(probe.host);
  }
  return hosts;
}

function renderProbeEntry(probe: DnsProbe): string {
  const latency = Number.isFinite(probe.ms) ? `${Math.round(probe.ms)} мс` : '';
  const serverLabel = esc(probe.server);
  if (probe.error) {
    return `<div class="dns-probe failed">${icon('error', 14)} <strong>${serverLabel}</strong>: ${esc(probe.error)}${latency ? ` (${latency})` : ''}</div>`;
  }
  const addrs = probe.addresses.length ? esc(probe.addresses.join(', ')) : 'адреса не получены';
  return `<div class="dns-probe">${icon('check', 14)} <span class="doctor-status-ok">${serverLabel}</span>: ${addrs}${latency ? ` (${latency})` : ''}</div>`;
}

function renderProbeSectionHtml(probes: readonly DnsProbe[] | undefined): string {
  const hosts = buildProbeHostOrder(probes);
  let headerStatus = `<span class="note">${icon('wifi', 14)} Проверка ещё не выполнялась</span>`;

  if (probes) {
    const failedCount = probes.filter((p) => !!p.error).length;
    const totalCount = probes.length;
    if (totalCount === 0) {
      headerStatus = `<span class="doctor-status-warn">${icon('warn', 14)} Нет результатов проверки</span>`;
    } else if (failedCount === 0) {
      headerStatus = `<span class="doctor-status-ok">${icon('check', 14)} Проверено записей: ${totalCount}, ошибок: 0</span>`;
    } else if (failedCount === totalCount) {
      headerStatus = `<span class="doctor-status-fail">${icon('error', 14)} Проверено записей: ${totalCount}, ошибок: ${failedCount}</span>`;
    } else {
      headerStatus = `<span class="doctor-status-warn">${icon('warn', 14)} Проверено записей: ${totalCount}, ошибок: ${failedCount}</span>`;
    }
  }

  const hostBlocks = hosts.map((host) => {
    const hostProbes = probes ? probes.filter((p) => p.host === host) : [];
    const safeHost = esc(host);
    if (!probes) {
      return `<div class="dns-probe">${icon('wifi', 14)} <strong>${safeHost}</strong>: ожидает проверки</div>`;
    }
    if (!hostProbes.length) {
      return `<div class="dns-probe">${icon('warn', 14)} <strong>${safeHost}</strong>: нет результата проверки</div>`;
    }
    const hasOk = hostProbes.some((p) => !p.error);
    const hasErr = hostProbes.some((p) => !!p.error);
    const hostIcon = hasErr && !hasOk ? 'error' : hasErr ? 'warn' : 'check';
    const statusClass = hasErr && !hasOk ? 'doctor-status-fail' : hasErr ? 'doctor-status-warn' : 'doctor-status-ok';
    return `<div class="dns-probe ${hasErr && !hasOk ? 'failed' : ''}"><div><span class="${statusClass}">${icon(hostIcon, 14)}</span> <strong>${safeHost}</strong></div>${hostProbes.map(renderProbeEntry).join('')}</div>`;
  }).join('');

  return `<div class="dns-current" data-probe-card>
    <div><strong>${icon('wifi', 14)} Проверка DNS-имён сервисов</strong></div>
    <div>${headerStatus}</div>
    ${hostBlocks}
  </div>`;
}

export class DnsPanel {
  private el: HTMLElement;
  private send: (message: ClientMessage) => boolean;
  private state?: DnsState;
  private selected = '';
  private draft?: DnsSettings;
  private lastProbes?: DnsProbe[];
  private dirty = false;
  private pending?: { id: string; op: Operation };
  private needsRead = true;
  private online = false;
  private active = false;
  private destroyed = false;
  private confirmOpener?: HTMLElement;
  private readonly onDnsOpen = (): void => {
    this.active = true;
    if (!this.state && !this.pending && this.online) this.request('read');
  };
  private readonly onConfirmKeydown = (e: KeyboardEvent): void => {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key !== 'Escape' && e.key !== 'Esc' && e.code !== 'Escape') return;
    if (document.querySelector('dialog[open]')) return;
    const pane = this.el.querySelector<HTMLElement>('[data-confirm]');
    if (!pane || pane.hidden || !this.el.isConnected || this.el.closest('[hidden], .hidden')) {
      this.detachConfirmEscape();
      return;
    }
    const target = e.target;
    if (
      target instanceof Node &&
      target !== document &&
      target !== document.body &&
      target !== document.documentElement &&
      !this.el.contains(target)
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    this.dismissConfirm(true);
  };

  constructor(el: HTMLElement, send: (message: ClientMessage) => boolean) {
    this.el = el;
    this.send = send;
    el.addEventListener('dns-open', this.onDnsOpen);
    this.render();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = false;
    this.detachConfirmEscape();
    this.confirmOpener = undefined;
    this.el.removeEventListener('dns-open', this.onDnsOpen);
  }

  setOnline(online: boolean): void {
    this.online = online;
    if (!online && this.pending) {
      this.pending = undefined;
      this.needsRead = true;
      this.message('Связь прервалась. Результат операции не подтверждён. Обновите состояние DNS перед следующими изменениями.', true);
    }
    this.buttons();
    if (online && this.active && !this.pending) this.request('read');
  }

  result(result: DnsResult): void {
    if (result.requestId !== this.pending?.id) return;
    const op = this.pending.op;
    this.pending = undefined;
    if (result.error) {
      if (op === 'apply' || op === 'restore') this.needsRead = true;
      this.buttons();
      this.message(result.error, true);
      return;
    }
    if (result.state) {
      const prevSelected = this.selected;
      this.state = result.state;
      this.needsRead = false;
      const adapter = this.state.adapters.find((a) => a.id === this.selected) ?? this.state.adapters[0];
      if (adapter) {
        const changedAdapter = adapter.id !== prevSelected;
        if (changedAdapter || op === 'apply' || op === 'restore') {
          this.lastProbes = undefined;
        }
        if (changedAdapter || !this.dirty || op === 'apply' || op === 'restore') {
          this.draft = cloneSettings({ ipv4: adapter.ipv4, ipv6: adapter.ipv6 });
          this.dirty = false;
        }
        this.selected = adapter.id;
      } else {
        this.selected = '';
        this.draft = undefined;
        this.lastProbes = undefined;
      }
      this.render();
    }
    if (result.probes) {
      this.lastProbes = [...result.probes];
      this.renderProbes();
      this.message(
        this.state?.simulated
          ? 'Тестовые ответы: настоящие DNS-запросы не выполнялись.'
          : 'Проверка DNS завершена. Ответ DNS ещё не подтверждает доступность API или вход в аккаунт.',
      );
    } else {
      this.message(
        result.message ?? (this.dirty ? 'Состояние обновлено. Ваши несохранённые адреса оставлены в полях.' : 'Состояние DNS обновлено.'),
      );
    }
    this.buttons();
  }

  private copy(): OsCopy {
    return OS_COPY[detectOs()];
  }

  private adapter(): DnsAdapter | undefined {
    return this.state?.adapters.find((a) => a.id === this.selected);
  }

  private renderProbes(): void {
    const container = this.el.querySelector<HTMLElement>('[data-probes]');
    if (!container) return;
    container.innerHTML = renderProbeSectionHtml(this.lastProbes);
  }

  private renderFamilyFields(family: FamilyKey, adapter: DnsAdapter, copy: OsCopy): string {
    const value = this.draft![family];
    const label = family === 'ipv4' ? 'IPv4' : 'IPv6';
    const modeId = `dns-mode-${family}`;
    const serversId = `dns-servers-${family}`;
    const unbound = family === 'ipv6' && isIpv6Unbound(adapter);
    const describedBy = unbound ? ' aria-describedby="dns-ipv6-unbound-note"' : '';
    const modeOptions = unbound
      ? `<option value="unknown" selected>${esc(copy.ipv6UnboundOption)}</option>`
      : `<option value="auto" ${value.mode === 'auto' ? 'selected' : ''}>Автоматически (DHCP)</option><option value="manual" ${value.mode === 'manual' ? 'selected' : ''}>Вручную</option>${value.mode === 'unknown' ? '<option value="unknown" selected>Источник не определён</option>' : ''}`;
    const placeholder = family === 'ipv4'
      ? 'Основной IPv4 DNS&#10;Дополнительный IPv4 DNS'
      : 'Основной IPv6 DNS&#10;Дополнительный IPv6 DNS';
    const serverText = !unbound && value.mode === 'manual' ? value.servers.join('\n') : '';
    const disableInput = unbound || value.mode !== 'manual';

    return `<label for="${modeId}">Режим ${label}</label>
      <select id="${modeId}" data-mode="${family}"${describedBy}${unbound ? ' disabled' : ''}>${modeOptions}</select>
      <label for="${serversId}">DNS ${label}, по одному адресу на строку</label>
      <textarea id="${serversId}" data-servers="${family}" rows="2" spellcheck="false" placeholder="${placeholder}"${describedBy}${disableInput ? ' disabled' : ''}>${esc(serverText)}</textarea>
      ${unbound ? `<p class="note warn" id="dns-ipv6-unbound-note">${icon('warn', 14)} ${esc(copy.ipv6UnboundNote)}</p>` : ''}`;
  }

  private render(): void {
    this.detachConfirmEscape();
    this.confirmOpener = undefined;
    const copy = this.copy();
    const adapter = this.adapter();
    const backup = this.state?.backups.find((b) => b.id === this.selected);
    const unboundIpv6 = isIpv6Unbound(adapter);
    const blocked = isAdapterBlocked(adapter);
    const warnUnknown = adapter && blocked
      ? adapter.ipv6.mode === 'unknown'
        ? copy.unknownAllWarn
        : copy.unknownIpv4Warn
      : '';

    const adapterOptions = this.state?.adapters
      .map((a) => `<option value="${esc(a.id)}" ${a.id === this.selected ? 'selected' : ''}>${esc(a.name)} (#${esc(String(a.index))})</option>`)
      .join('') ?? '';

    const adapterDetails = adapter
      ? `<div class="dns-current">
          <strong>Текущие настройки</strong>
          <p>IPv4: ${esc(formatFamilySummary(adapter.ipv4, false, copy))}</p>
          <p>IPv6: ${esc(formatFamilySummary(adapter.ipv6, unboundIpv6, copy))}</p>
        </div>
        <fieldset data-fields>
          <legend>Новые настройки</legend>
          ${FAMILIES.map((family) => this.renderFamilyFields(family, adapter, copy)).join('')}
          <p class="note">Порядок адресов сохраняется. Можно указать до 8 серверов каждого семейства. Автоматический режим возвращает получение DNS от сети.</p>
        </fieldset>
        ${warnUnknown ? `<p class="note warn">${icon('warn', 14)} ${esc(warnUnknown)}</p>` : ''}
        <button type="button" class="btn" data-test>${icon('wifi', 14)} Проверить DNS</button>
        <p class="note">Проверяет разрешение имён сервисов агентов выбранными DNS. При автоматическом режиме проверяются текущие адреса.</p>
        <button type="button" class="btn btn-primary" data-apply>Просмотреть и применить</button>
        ${backup ? `<div class="dns-backup">
          <strong>Сохранено до первого изменения</strong>
          <p>${esc(new Date(backup.at).toLocaleString('ru-RU'))}</p>
          <p>IPv4: ${esc(formatFamilySummary(backup.settings.ipv4, false, copy))}</p>
          <p>IPv6: ${esc(formatFamilySummary(backup.settings.ipv6, backup.settings.ipv6.mode === 'unknown' && unboundIpv6, copy))}</p>
          <button type="button" class="btn" data-restore>Восстановить прежние настройки</button>
        </div>` : ''}
        <div class="dns-confirm" data-confirm role="alertdialog" aria-label="Подтверждение изменения DNS" hidden></div>`
      : `<p class="note">${esc(this.state ? copy.emptyList : copy.notLoaded)}</p>`;

    this.el.innerHTML = `<section class="dns-panel">
      <h3>DNS-серверы</h3>
      <p class="note">${esc(copy.intro)}</p>
      ${this.state?.note ? `<p class="note warn">${icon('warn', 14)} ${esc(this.state.note)}</p>` : ''}
      <button type="button" class="btn" data-read>${icon('refresh', 14)} ${esc(copy.refreshBtn)}</button>
      <label for="dns-adapter-select">${esc(copy.adapterLabel)}</label>
      <select id="dns-adapter-select" data-adapter>${adapterOptions}</select>
      ${adapterDetails}
      <div data-probes aria-live="polite">${renderProbeSectionHtml(this.lastProbes)}</div>
      <p data-message role="status" aria-live="polite"></p>
    </section>`;

    this.el.querySelector('[data-read]')?.addEventListener('click', () => this.request('read'));
    this.el.querySelector<HTMLSelectElement>('[data-adapter]')?.addEventListener('change', (event) => {
      this.selected = (event.target as HTMLSelectElement).value;
      const current = this.adapter();
      this.draft = current ? cloneSettings({ ipv4: current.ipv4, ipv6: current.ipv6 }) : undefined;
      this.dirty = false;
      this.lastProbes = undefined;
      this.render();
    });
    this.el.querySelectorAll<HTMLSelectElement>('[data-mode]').forEach((field) => field.addEventListener('change', () => this.edited()));
    this.el.querySelectorAll<HTMLTextAreaElement>('[data-servers]').forEach((field) => field.addEventListener('input', () => this.edited()));
    this.el.querySelector('[data-test]')?.addEventListener('click', () => this.request('test'));
    this.el.querySelector('[data-apply]')?.addEventListener('click', () => this.confirm('apply'));
    this.el.querySelector('[data-restore]')?.addEventListener('click', () => this.confirm('restore'));
    this.buttons();
  }

  private edited(): void {
    const adapter = this.adapter();
    if (!this.draft || !adapter) return;
    const unboundIpv6 = isIpv6Unbound(adapter);
    const nextDraft: DnsSettings = { ipv4: cloneFamily(this.draft.ipv4), ipv6: cloneFamily(this.draft.ipv6) };

    for (const family of FAMILIES) {
      const modeEl = this.el.querySelector<HTMLSelectElement>(`[data-mode="${family}"]`);
      const inputEl = this.el.querySelector<HTMLTextAreaElement>(`[data-servers="${family}"]`);
      if (!modeEl || !inputEl) continue;

      if (family === 'ipv6' && unboundIpv6) {
        modeEl.disabled = true;
        inputEl.disabled = true;
        nextDraft.ipv6 = { mode: 'unknown', servers: [] };
        continue;
      }

      const mode = modeEl.value as DnsFamily['mode'];
      inputEl.disabled = mode !== 'manual';
      nextDraft[family] = {
        mode,
        servers: inputEl.value.split(/[\s,;]+/).filter(Boolean),
      };
    }

    this.draft = nextDraft;
    this.dirty = true;
    this.lastProbes = undefined;
    this.dismissConfirm(false);
    this.renderProbes();
    this.message('Настройки в полях ещё не применены.');
  }

  private detachConfirmEscape(): void {
    document.removeEventListener('keydown', this.onConfirmKeydown, true);
  }

  private dismissConfirm(restoreFocus: boolean): void {
    this.detachConfirmEscape();
    const pane = this.el.querySelector<HTMLElement>('[data-confirm]');
    if (pane) pane.hidden = true;
    const opener = this.confirmOpener;
    this.confirmOpener = undefined;
    if (restoreFocus && opener?.isConnected) {
      opener.focus({ preventScroll: true });
    }
  }

  private confirm(op: 'apply' | 'restore'): void {
    if (this.pending || this.needsRead) return;
    const adapter = this.adapter();
    if (!adapter || isAdapterBlocked(adapter)) return;
    const backup = this.state?.backups.find((b) => b.id === this.selected);
    const settings = op === 'apply' ? this.draft : backup?.settings;
    if (!settings) return;
    const pane = this.el.querySelector<HTMLElement>('[data-confirm]');
    if (!pane) return;

    const copy = this.copy();
    const unboundIpv6 = isIpv6Unbound(adapter);
    const title = op === 'restore' ? 'Восстановление DNS' : 'Применение DNS';
    const note = this.state?.simulated ? copy.confirmSimulated : copy.confirmReal;

    this.confirmOpener = this.el.querySelector<HTMLElement>(op === 'restore' ? '[data-restore]' : '[data-apply]') ?? undefined;
    pane.hidden = false;
    pane.innerHTML = `<strong>${title}: ${esc(adapter.name)}</strong>
      <p>IPv4: ${esc(formatFamilySummary(settings.ipv4, false, copy))}</p>
      <p>IPv6: ${esc(formatFamilySummary(settings.ipv6, settings.ipv6.mode === 'unknown' && unboundIpv6, copy))}</p>
      <p>${esc(note)}</p>
      <button type="button" class="btn btn-primary" data-confirm-action>${op === 'restore' ? 'Восстановить DNS' : 'Применить DNS'}</button>
      <button type="button" class="btn" data-confirm-cancel>Отмена</button>`;

    pane.querySelector('[data-confirm-action]')?.addEventListener('click', () => {
      this.dismissConfirm(false);
      this.request(op);
    });
    pane.querySelector('[data-confirm-cancel]')?.addEventListener('click', () => {
      this.dismissConfirm(true);
    });
    this.detachConfirmEscape();
    document.addEventListener('keydown', this.onConfirmKeydown, true);
    this.buttons();
    pane.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.focus({ preventScroll: true });
  }

  private request(op: Operation): void {
    if (this.pending) return;
    const requestId = randomId('dns');
    const adapter = this.adapter();
    const copy = this.copy();
    let msg: ClientMessage;

    if (op === 'read') {
      msg = { type: 'dns.read', requestId };
    } else if (op === 'test') {
      if (!adapter || !this.draft) return;
      const servers = [
        ...new Set(
          FAMILIES.flatMap((family) =>
            this.draft![family].mode === 'manual' ? this.draft![family].servers : adapter[family].servers,
          ),
        ),
      ];
      msg = { type: 'dns.test', requestId, servers };
    } else {
      if (!adapter || !this.draft || this.needsRead || isAdapterBlocked(adapter)) return;
      if (op === 'apply') {
        const settings: DnsSettings = {
          ipv4: cloneFamily(this.draft.ipv4),
          ipv6: isIpv6Unbound(adapter) ? { mode: 'unknown', servers: [] } : cloneFamily(this.draft.ipv6),
        };
        msg = { type: 'dns.apply', requestId, adapterId: adapter.id, revision: adapter.revision, settings };
      } else {
        msg = { type: 'dns.restore', requestId, adapterId: adapter.id, revision: adapter.revision };
      }
    }

    if (!this.send(msg)) {
      this.message('Нет связи с демоном', true);
      return;
    }

    this.pending = { id: requestId, op };
    this.buttons();
    const pendingText = op === 'apply' || op === 'restore'
      ? copy.pendingElevation
      : op === 'test'
        ? 'Проверяем DNS...'
        : copy.pendingRead;
    this.message(pendingText);
  }

  private buttons(): void {
    const adapter = this.adapter();
    const busy = !!this.pending || !this.online;
    const blocked = isAdapterBlocked(adapter);
    const unboundIpv6 = isIpv6Unbound(adapter);

    this.el.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
      const mutation = button.hasAttribute('data-apply') || button.hasAttribute('data-restore') || button.hasAttribute('data-confirm-action');
      button.disabled = busy || (mutation && (this.needsRead || !this.state?.supported || blocked));
    });

    const select = this.el.querySelector<HTMLSelectElement>('[data-adapter]');
    if (select) select.disabled = busy || !this.state?.adapters.length;

    const fields = this.el.querySelector<HTMLFieldSetElement>('[data-fields]');
    if (fields) fields.disabled = busy;

    if (this.draft && adapter) {
      const ipv6Mode = this.el.querySelector<HTMLSelectElement>('[data-mode="ipv6"]');
      const ipv6Input = this.el.querySelector<HTMLTextAreaElement>('[data-servers="ipv6"]');
      if (ipv6Mode) ipv6Mode.disabled = busy || unboundIpv6;
      if (ipv6Input) ipv6Input.disabled = busy || unboundIpv6 || this.draft.ipv6.mode !== 'manual';

      const ipv4Input = this.el.querySelector<HTMLTextAreaElement>('[data-servers="ipv4"]');
      if (ipv4Input) ipv4Input.disabled = busy || this.draft.ipv4.mode !== 'manual';
    }
  }

  private message(text: string, error = false): void {
    const element = this.el.querySelector<HTMLElement>('[data-message]');
    if (!element) return;
    element.textContent = text;
    element.className = error ? 'error' : 'note';
  }
}
