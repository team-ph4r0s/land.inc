import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DnsAdapter, DnsFamily, DnsProbe, DnsSettings, DnsState } from '@land/protocol';
import { readJson, record, writeJson } from './json-store.ts';

type Adapter = Omit<DnsAdapter, 'revision'> & {
  ipv4Bound?: boolean;
  ipv6Bound?: boolean;
};

export interface DnsBackend {
  supported: boolean;
  simulated?: boolean;
  read(): Promise<Adapter[]>;
  /** Must check before again after elevation, verify the result and roll back on failure. */
  change(before: Adapter, settings: DnsSettings): Promise<void>;
}

const HOSTS = ['api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com'];
const PROBE_TIMEOUT_MS = 2500;
const PROBE_HARD_TIMEOUT_MS = 3500;
const READ_TIMEOUT_MS = 30_000;
const APPLY_TIMEOUT_MS = 120_000;

const NETWORKSETUP = '/usr/sbin/networksetup';
const OSASCRIPT = '/usr/bin/osascript';
const MAC_SERVICE_RE = /^(?!-)[\p{L}\p{N} ._()/\-+',]{1,128}$/u;
const LINUX_IFACE_RE = /^(?!-)[a-zA-Z0-9._:@-]{1,64}$/;
const LINUX_CONN_RE = /^(?!-)[\p{L}\p{N} ._()/\-:]{1,128}$/u;

const exec = promisify(execFile);
const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windowsScriptPath = fileURLToPath(new URL('./windows-dns.ps1', import.meta.url));

const revision = (a: Adapter) =>
  createHash('sha256')
    .update(JSON.stringify([a.id, a.index, a.name, a.ipv4.mode, a.ipv4.servers, a.ipv6.mode, a.ipv6.servers]))
    .digest('hex');

function toPublicAdapter(a: Adapter): DnsAdapter {
  return {
    id: a.id,
    index: a.index,
    name: a.name,
    ipv4: a.ipv4,
    ipv6: a.ipv6,
    revision: revision(a),
    ...(a.status !== undefined ? { status: a.status } : {}),
    ...(a.mediaConnectionState !== undefined ? { mediaConnectionState: a.mediaConnectionState } : {}),
    ...(a.interfaceOperationalStatus !== undefined ? { interfaceOperationalStatus: a.interfaceOperationalStatus } : {}),
    ...(a.operStatus !== undefined ? { operStatus: a.operStatus } : {}),
    ...(a.interfaceDescription !== undefined ? { interfaceDescription: a.interfaceDescription } : {}),
    ...(a.macAddress !== undefined ? { macAddress: a.macAddress } : {}),
    ...(a.physical !== undefined ? { physical: a.physical } : {}),
  };
}

function psQuote(value: string): string {
  if (/[\0\r\n"]/.test(value)) {
    throw new Error('Недопустимый путь для системного помощника DNS.');
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function appleScriptString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function sameFamily(a: DnsFamily, b: DnsFamily): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'manual') {
    return a.servers.length === b.servers.length && a.servers.every((s, i) => s.toLowerCase() === b.servers[i].toLowerCase());
  }
  return true;
}

function sameSettings(a: DnsSettings, b: DnsSettings): boolean {
  return sameFamily(a.ipv4, b.ipv4) && sameFamily(a.ipv6, b.ipv6);
}

function errorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const e = error as { message?: unknown; stderr?: unknown; stdout?: unknown; code?: unknown };
  return [e.message, e.stderr, e.stdout, e.code].filter((v) => typeof v === 'string' || typeof v === 'number').join(' ');
}

function isPrivilegeError(error: unknown): boolean {
  return /permission denied|not permitted|not authorized|insufficient privileges|requires? (?:an )?administrator|authorization|EACCES|EPERM|polkit/i.test(errorText(error));
}

function servers(value: unknown, family?: 4 | 6): string[] {
  if (
    !Array.isArray(value) ||
    value.length > (family ? 8 : 16) ||
    value.some((s) => typeof s !== 'string' || !isIP(s) || (family && isIP(s) !== family) || s === '0.0.0.0' || s === '::')
  ) {
    throw new Error('Укажите от одного до восьми IP-адресов DNS нужного семейства, без портов и URL');
  }
  if (new Set(value.map((s) => s.toLowerCase())).size !== value.length) throw new Error('Адреса DNS не должны повторяться');
  return [...value];
}

function validateFamily(item: DnsFamily | undefined, ip: 4 | 6): DnsFamily {
  if (!item || (item.mode !== 'auto' && item.mode !== 'manual')) {
    throw new Error('Не удалось определить режим DNS. Обновите список адаптеров');
  }
  if (item.mode === 'auto') return { mode: 'auto', servers: [] };
  const list = servers(item.servers, ip);
  if (!list.length) throw new Error(`Укажите основной DNS IPv${ip}`);
  return { mode: 'manual', servers: list };
}

export function validateDnsSettings(value: unknown): DnsSettings {
  const v = value as DnsSettings | undefined;
  return { ipv4: validateFamily(v?.ipv4, 4), ipv6: validateFamily(v?.ipv6, 6) };
}

function validateAdapterDnsSettings(value: unknown, adapter: Adapter): DnsSettings {
  const v = value as DnsSettings | undefined;
  const pick = (item: DnsFamily | undefined, ip: 4 | 6): DnsFamily => {
    const key = ip === 4 ? 'ipv4' : 'ipv6';
    const bound = ip === 4 ? adapter.ipv4Bound : adapter.ipv6Bound;
    if (bound === false) {
      if (item?.mode === 'manual') {
        throw new Error(`IPv${ip} отключён на этом сетевом адаптере. Измените только активное семейство адресов или включите IPv${ip} в свойствах адаптера.`);
      }
      return { mode: adapter[key].mode === 'auto' ? 'auto' : 'unknown', servers: [] };
    }
    return validateFamily(item, ip);
  };
  return { ipv4: pick(v?.ipv4, 4), ipv6: pick(v?.ipv6, 6) };
}

export class WindowsDnsBackend implements DnsBackend {
  supported = process.platform === 'win32';

  async read(): Promise<Adapter[]> {
    try {
      const { stdout } = await exec(
        ps,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowsScriptPath, '-Action', 'read'],
        { windowsHide: true, shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      );
      return parseWindowsAdapters(stdout);
    } catch {
      throw new Error('Не удалось прочитать DNS Windows. Проверьте доступ к сетевым адаптерам и повторите обновление.');
    }
  }

  async change(before: Adapter, settings: DnsSettings): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'land-dns-'));
    const requestPath = join(dir, 'request.json');
    try {
      writeFileSync(requestPath, JSON.stringify({ before, settings }), { encoding: 'utf8', mode: 0o600 });
      const argString = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${windowsScriptPath}" -Action apply -RequestPath "${requestPath}"`;
      // No elevated file writes, arbitrary paths or client-supplied commands. Only an exit code is returned.
      const wrapper = `$ErrorActionPreference = 'Stop'; try { $p = Start-Process -FilePath ${psQuote(ps)} -ArgumentList ${psQuote(argString)} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; Write-Output $p.ExitCode } catch { Write-Output 'UAC_CANCELLED' }`;
      let stdout: string;
      try {
        ({ stdout } = await exec(
          ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapper],
          { windowsHide: true, shell: false, timeout: APPLY_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024 },
        ));
      } catch {
        throw new Error('Не получен результат системного помощника. Обновите DNS и проверьте текущее состояние; копия прежних настроек сохранена');
      }
      const code = stdout.trim();
      if (code === '0') return;
      if (code === 'UAC_CANCELLED') throw new Error('Изменение DNS не выполнено: запрос прав администратора отменён или недоступен');
      if (code === '10') throw new Error('Не удалось применить DNS. Помощник восстановил настройки до попытки');
      if (code === '11') throw new Error('Не удалось применить DNS и подтвердить автоматический откат. Обновите состояние и восстановите сохранённые настройки');
      if (code === '12') throw new Error('Адаптер или его DNS изменились. Обновите список и повторите действие');
      if (code === '13') throw new Error('Системный помощник DNS уже выполняет другую операцию. Дождитесь её завершения и обновите состояние');
      if (code === '14') throw new Error('Некорректный запрос к системному помощнику DNS. Обновите список адаптеров и повторите попытку');
      if (code === '15') throw new Error('Выбранное семейство IP отключено на этом сетевом адаптере. Измените только активное семейство или включите его в свойствах адаптера');
      throw new Error(`Системный помощник завершился с кодом ${code || 'неизвестно'}. Обновите состояние DNS`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export function parseMacNetworkServices(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('*') && !/^An asterisk \(\*\)/i.test(line))
    .filter((line) => MAC_SERVICE_RE.test(line));
}

export function parseMacDnsServers(stdout: string): DnsSettings {
  const trimmed = stdout.trim();
  if (!trimmed || /There aren'?t any DNS Servers set on/i.test(trimmed)) {
    return { ipv4: { mode: 'auto', servers: [] }, ipv6: { mode: 'auto', servers: [] } };
  }
  const v4: string[] = [];
  const v6: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const ip = line.trim();
    const family = isIP(ip);
    if (family === 4 && !v4.includes(ip)) v4.push(ip);
    else if (family === 6 && !v6.includes(ip)) v6.push(ip);
  }
  return {
    ipv4: v4.length ? { mode: 'manual', servers: v4 } : { mode: 'auto', servers: [] },
    ipv6: v6.length ? { mode: 'manual', servers: v6 } : { mode: 'auto', servers: [] },
  };
}

function macServiceId(name: string): string {
  return `mac-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
}

export class MacDnsBackend implements DnsBackend {
  supported = process.platform === 'darwin';

  async read(): Promise<Adapter[]> {
    try {
      const { stdout } = await exec(NETWORKSETUP, ['-listallnetworkservices'], {
        shell: false,
        timeout: READ_TIMEOUT_MS,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
      });
      const services = parseMacNetworkServices(stdout);
      const adapters: Adapter[] = [];
      for (let i = 0; i < services.length; i++) {
        const name = services[i];
        const { stdout: dnsOut } = await exec(NETWORKSETUP, ['-getdnsservers', name], {
          shell: false,
          timeout: READ_TIMEOUT_MS,
          encoding: 'utf8',
          maxBuffer: 64 * 1024,
        });
        const parsed = parseMacDnsServers(dnsOut);
        adapters.push({ id: macServiceId(name), index: i + 1, name, ...parsed });
      }
      return adapters;
    } catch {
      throw new Error('Не удалось прочитать DNS macOS. Проверьте доступность утилиты networksetup и повторите обновление.');
    }
  }

  async change(before: Adapter, settings: DnsSettings): Promise<void> {
    if (!MAC_SERVICE_RE.test(before.name)) {
      throw new Error('Недопустимое имя сетевой службы macOS.');
    }
    const valid = validateDnsSettings(settings);
    const live = (await this.read()).find((a) => a.id === before.id);
    if (!live || revision(live) !== revision(before)) {
      throw new Error('Адаптер или его DNS изменились. Обновите список и повторите действие');
    }
    const apply = (target: DnsSettings) => this.applyServiceDns(live.name, target);
    await apply(valid);
    const after = (await this.read()).find((a) => a.id === before.id);
    if (!after || !sameSettings(after, valid)) {
      try {
        await apply(before);
      } catch {
        throw new Error('Не удалось подтвердить изменение DNS и выполнить автоматический откат. Проверьте настройки сети macOS.');
      }
      throw new Error('Не удалось подтвердить изменение DNS. Прежние настройки восстановлены.');
    }
  }

  private async applyServiceDns(service: string, settings: DnsSettings): Promise<void> {
    const dnsList = [
      ...(settings.ipv4.mode === 'manual' ? settings.ipv4.servers : []),
      ...(settings.ipv6.mode === 'manual' ? settings.ipv6.servers : []),
    ];
    const args = ['-setdnsservers', service, ...(dnsList.length ? dnsList : ['Empty'])];
    try {
      await exec(NETWORKSETUP, args, { shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024 });
      return;
    } catch (error) {
      if (!isPrivilegeError(error)) {
        throw new Error('Не удалось применить DNS через networksetup. Обновите список сетевых служб и повторите попытку.');
      }
    }
    const shellCommand = [NETWORKSETUP, ...args].map(shQuote).join(' ');
    const script = `do shell script "${appleScriptString(shellCommand)}" with administrator privileges`;
    try {
      await exec(OSASCRIPT, ['-e', script], { shell: false, timeout: APPLY_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024 });
    } catch (error) {
      if (/canceled|-128/i.test(errorText(error))) {
        throw new Error('Изменение DNS не выполнено: запрос прав администратора отменён.');
      }
      throw new Error('Для изменения DNS на macOS требуются права администратора. Повторите попытку или измените серверы вручную в разделе «Сеть» системных настроек.');
    }
  }
}

function splitNmcliFields(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1];
      i++;
    } else if (ch === ':') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseNmcliConnections(stdout: string): { name: string; device: string; type: string }[] {
  const rows: { name: string; device: string; type: string }[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [name = '', device = '', type = '', state = ''] = splitNmcliFields(line);
    if (!name || !device || device === '--' || !LINUX_CONN_RE.test(name) || !LINUX_IFACE_RE.test(device)) continue;
    if (state && state.toLowerCase() !== 'activated') continue;
    if (type === 'loopback') continue;
    rows.push({ name, device, type });
  }
  return rows;
}

export function parseNmcliDetails(stdout: string): DnsSettings {
  const map = new Map<string, string[]>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [key = '', ...rest] = splitNmcliFields(line);
    const value = rest.join(':').trim();
    if (!key) continue;
    const existing = map.get(key) ?? [];
    if (value) existing.push(value);
    map.set(key, existing);
  }
  const parseFamily = (family: 4 | 6): DnsFamily => {
    const staticRaw = (map.get(`ipv${family}.dns`) ?? []).join(',');
    const staticServers = staticRaw
      .split(/[,\s;]+/)
      .map((s) => s.trim())
      .filter((s) => isIP(s) === family);
    const ignoreAuto = (map.get(`ipv${family}.ignore-auto-dns`) ?? [])[0]?.toLowerCase() === 'yes';
    const dynamicServers: string[] = [];
    for (const [key, values] of map.entries()) {
      if (key.startsWith(`IP${family}.DNS`)) {
        for (const v of values) {
          if (isIP(v) === family && !dynamicServers.includes(v)) dynamicServers.push(v);
        }
      }
    }
    if (ignoreAuto || staticServers.length > 0) {
      return { mode: 'manual', servers: staticServers.length ? [...new Set(staticServers)] : dynamicServers };
    }
    return { mode: 'auto', servers: dynamicServers };
  };
  return { ipv4: parseFamily(4), ipv6: parseFamily(6) };
}

export function parseResolvectlStatus(stdout: string): Adapter[] {
  const adapters: Adapter[] = [];
  let current: { index: number; name: string; v4: string[]; v6: string[]; inDns: boolean } | null = null;
  const flush = () => {
    if (!current) return;
    const ipv4: DnsFamily = current.v4.length ? { mode: 'manual', servers: current.v4 } : { mode: 'auto', servers: [] };
    const ipv6: DnsFamily = current.v6.length ? { mode: 'manual', servers: current.v6 } : { mode: 'auto', servers: [] };
    adapters.push({ id: `rc:${current.name}`, index: current.index, name: current.name, ipv4, ipv6 });
    current = null;
  };
  for (const raw of stdout.split(/\r?\n/)) {
    const linkMatch = raw.match(/^Link\s+(\d+)\s+\(([^)]+)\)/);
    if (linkMatch) {
      flush();
      const index = Number(linkMatch[1]);
      const name = linkMatch[2].trim();
      if (Number.isInteger(index) && index > 0 && LINUX_IFACE_RE.test(name) && name !== 'lo') {
        current = { index, name, v4: [], v6: [], inDns: false };
      }
      continue;
    }
    if (!current) continue;
    const trimmed = raw.trim();
    if (!trimmed) {
      current.inDns = false;
      continue;
    }
    const dnsMatch = trimmed.match(/^(?:Current DNS Server|DNS Servers):\s*(.*)$/i);
    if (dnsMatch) {
      current.inDns = /^DNS Servers:/i.test(trimmed);
      for (const token of dnsMatch[1].split(/\s+/)) {
        const ip = token.split('#')[0].split('%')[0];
        const fam = isIP(ip);
        if (fam === 4 && !current.v4.includes(ip)) current.v4.push(ip);
        else if (fam === 6 && !current.v6.includes(ip)) current.v6.push(ip);
      }
      continue;
    }
    if (current.inDns && /^\s+/.test(raw) && !trimmed.includes(': ')) {
      for (const token of trimmed.split(/\s+/)) {
        const ip = token.split('#')[0].split('%')[0];
        const fam = isIP(ip);
        if (fam === 4 && !current.v4.includes(ip)) current.v4.push(ip);
        else if (fam === 6 && !current.v6.includes(ip)) current.v6.push(ip);
      }
    } else if (trimmed.includes(':')) {
      current.inDns = false;
    }
  }
  flush();
  return adapters;
}

export class LinuxDnsBackend implements DnsBackend {
  supported = process.platform === 'linux';

  private async detectTool(): Promise<'nmcli' | 'resolvectl' | null> {
    for (const tool of ['nmcli', 'resolvectl'] as const) {
      try {
        await exec(tool, ['--version'], { shell: false, timeout: 5_000, encoding: 'utf8', maxBuffer: 16 * 1024 });
        return tool;
      } catch {
        // try next tool
      }
    }
    return null;
  }

  async read(): Promise<Adapter[]> {
    const tool = await this.detectTool();
    if (!tool) {
      throw new Error('На Linux не найдены утилиты nmcli или resolvectl для чтения и изменения DNS.');
    }
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
    try {
      if (tool === 'nmcli') {
        const { stdout } = await exec(
          'nmcli',
          ['-t', '-f', 'NAME,DEVICE,TYPE,STATE', 'connection', 'show', '--active'],
          { shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 256 * 1024, env },
        );
        const conns = parseNmcliConnections(stdout);
        const adapters: Adapter[] = [];
        for (let i = 0; i < conns.length; i++) {
          const conn = conns[i];
          const { stdout: details } = await exec(
            'nmcli',
            ['-t', '-f', 'ipv4.ignore-auto-dns,ipv4.dns,ipv6.ignore-auto-dns,ipv6.dns,IP4.DNS,IP6.DNS', 'connection', 'show', conn.name],
            { shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 128 * 1024, env },
          );
          adapters.push({
            id: `nm:${conn.name}`,
            index: i + 1,
            name: conn.name,
            interfaceDescription: conn.device,
            ...parseNmcliDetails(details),
          });
        }
        return adapters;
      }
      const { stdout } = await exec('resolvectl', ['status'], {
        shell: false,
        timeout: READ_TIMEOUT_MS,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
        env,
      });
      return parseResolvectlStatus(stdout);
    } catch {
      throw new Error('Не удалось прочитать настройки DNS Linux. Проверьте состояние NetworkManager или systemd-resolved.');
    }
  }

  private validateAdapterId(id: string): void {
    if (id.startsWith('nm:')) {
      if (!LINUX_CONN_RE.test(id.slice(3))) {
        throw new Error('Недопустимое имя подключения NetworkManager.');
      }
      return;
    }
    if (id.startsWith('rc:')) {
      if (!LINUX_IFACE_RE.test(id.slice(3))) {
        throw new Error('Недопустимое имя сетевого интерфейса Linux.');
      }
      return;
    }
    throw new Error('Неизвестный тип сетевого подключения Linux.');
  }

  async change(before: Adapter, settings: DnsSettings): Promise<void> {
    this.validateAdapterId(before.id);
    const valid = validateDnsSettings(settings);
    const live = (await this.read()).find((a) => a.id === before.id);
    if (!live || revision(live) !== revision(before)) {
      throw new Error('Адаптер или его DNS изменились. Обновите список и повторите действие');
    }
    const apply = async (target: DnsSettings) => {
      if (live.id.startsWith('nm:')) {
        const connName = live.id.slice(3);
        const device = live.interfaceDescription ?? '';
        if (!LINUX_CONN_RE.test(connName)) throw new Error('Недопустимое имя подключения NetworkManager.');
        const buildModifyArgs = (dns: DnsSettings) => [
          'connection', 'modify', connName,
          'ipv4.dns', dns.ipv4.mode === 'manual' ? dns.ipv4.servers.join(' ') : '',
          'ipv4.ignore-auto-dns', dns.ipv4.mode === 'manual' ? 'yes' : 'no',
          'ipv6.dns', dns.ipv6.mode === 'manual' ? dns.ipv6.servers.join(' ') : '',
          'ipv6.ignore-auto-dns', dns.ipv6.mode === 'manual' ? 'yes' : 'no',
        ];
        const reapplyArgs = device && LINUX_IFACE_RE.test(device)
          ? ['device', 'reapply', device]
          : ['connection', 'up', connName];
        const execOpts = { shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024 } as const;
        let modified = false;
        try {
          await exec('nmcli', buildModifyArgs(target), execOpts);
          modified = true;
          await exec('nmcli', reapplyArgs, execOpts);
        } catch (error) {
          if (modified && target !== before) {
            try {
              await exec('nmcli', buildModifyArgs(before), execOpts);
              await exec('nmcli', reapplyArgs, execOpts);
            } catch {
              throw new Error('Не удалось обновить DNS через nmcli и подтвердить автоматический откат. Проверьте настройки сети Linux.');
            }
          }
          if (isPrivilegeError(error)) {
            throw new Error('Для изменения DNS на Linux требуются права администратора (через pkexec или sudo).');
          }
          throw new Error('Не удалось обновить DNS через nmcli. Проверьте права пользователя и состояние подключения.');
        }
        return;
      }
      if (live.id.startsWith('rc:')) {
        const iface = live.id.slice(3);
        if (!LINUX_IFACE_RE.test(iface)) throw new Error('Недопустимое имя сетевого интерфейса Linux.');
        const list = [
          ...(target.ipv4.mode === 'manual' ? target.ipv4.servers : []),
          ...(target.ipv6.mode === 'manual' ? target.ipv6.servers : []),
        ];
        try {
          const args = list.length ? ['dns', iface, ...list] : ['revert', iface];
          await exec('resolvectl', args, { shell: false, timeout: READ_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024 });
        } catch (error) {
          if (isPrivilegeError(error)) {
            throw new Error('Для изменения DNS через resolvectl требуются права администратора (через pkexec или sudo).');
          }
          throw new Error('Не удалось обновить DNS через resolvectl. Проверьте состояние systemd-resolved и права пользователя.');
        }
        return;
      }
      throw new Error('Неизвестный тип сетевого подключения Linux.');
    };

    await apply(valid);
    const after = (await this.read()).find((a) => a.id === before.id);
    if (!after || !sameSettings(after, valid)) {
      try {
        await apply(before);
      } catch {
        throw new Error('Не удалось подтвердить изменение DNS и выполнить автоматический откат. Проверьте настройки сети Linux.');
      }
      throw new Error('Не удалось подтвердить изменение DNS. Прежние настройки восстановлены.');
    }
  }
}

export function createDefaultDnsBackend(platform: NodeJS.Platform = process.platform): DnsBackend {
  if (platform === 'win32') return new WindowsDnsBackend();
  if (platform === 'darwin') return new MacDnsBackend();
  if (platform === 'linux') return new LinuxDnsBackend();
  return {
    supported: false,
    read: async () => [],
    change: async () => {
      throw new Error('Изменение DNS не поддерживается на этой операционной системе.');
    },
  };
}

/** No OS or network operations: used by --fake-agents and tests. */
export class FakeDnsBackend implements DnsBackend {
  supported = true;
  simulated = true;
  adapters: Adapter[] = [{ id: '00000000-0000-0000-0000-000000000001', index: 1, name: 'Тестовый Wi-Fi', ipv4: { mode: 'auto', servers: ['192.0.2.53'] }, ipv6: { mode: 'auto', servers: [] } }];
  async read(): Promise<Adapter[]> { return structuredClone(this.adapters); }
  async change(before: Adapter, settings: DnsSettings): Promise<void> {
    const index = this.adapters.findIndex((a) => a.id === before.id);
    if (index < 0 || revision(this.adapters[index]) !== revision(before)) throw new Error('Адаптер изменился');
    this.adapters[index] = { ...before, ...structuredClone(settings) };
  }
}

async function resolveWithHardTimeout<T>(resolver: Resolver, run: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          resolver.cancel();
          const err = new Error('Превышено время ожидания DNS') as NodeJS.ErrnoException;
          err.code = 'ETIMEOUT';
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeOne(server: string, host: string): Promise<DnsProbe> {
  const resolver = new Resolver({ timeout: PROBE_TIMEOUT_MS, tries: 1 });
  const start = Date.now();
  try {
    resolver.setServers([server]);
    try {
      const addresses = await resolveWithHardTimeout(resolver, () => resolver.resolve4(host), PROBE_HARD_TIMEOUT_MS);
      return { server, host, addresses, ms: Date.now() - start };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const remaining = PROBE_HARD_TIMEOUT_MS - (Date.now() - start);
      if (code === 'ENODATA' && remaining > 250) {
        const addresses = await resolveWithHardTimeout(resolver, () => resolver.resolve6(host), remaining);
        return { server, host, addresses, ms: Date.now() - start };
      }
      throw error;
    }
  } catch (error) {
    return {
      server,
      host,
      addresses: [],
      ms: Date.now() - start,
      error: (error as NodeJS.ErrnoException).code ?? 'Ошибка DNS',
    };
  } finally {
    resolver.cancel();
  }
}

export class DnsService {
  private backend: DnsBackend;
  private file: string | null;
  private backups: DnsState['backups'] = [];
  private busy = false;
  private loadError = false;
  get changing(): boolean { return this.busy; }

  constructor(options: { backend?: DnsBackend; file?: string | null } = {}) {
    this.backend = options.backend ?? createDefaultDnsBackend();
    this.file = options.file === undefined ? join(homedir(), '.land', 'dns-backups.json') : options.file;
    if (this.file && ['', '.tmp', '.bak'].some((suffix) => existsSync(this.file + suffix))) {
      const saved = readJson(this.file, validBackups);
      if (saved) this.backups = saved;
      else this.loadError = true;
    }
  }

  async state(): Promise<DnsState> {
    const supported = this.backend.supported;
    return {
      supported: supported && !this.loadError,
      simulated: !!this.backend.simulated,
      adapters: supported ? (await this.backend.read()).map(toPublicAdapter) : [],
      backups: structuredClone(this.backups),
      note: this.loadError
        ? 'Файл резервных копий DNS повреждён. Изменения заблокированы, чтобы не потерять прежние настройки.'
        : !supported
          ? 'Изменение DNS не поддерживается на этой операционной системе.'
          : this.backend.simulated
            ? 'Демонстрация: тестовый адаптер. Реальные DNS компьютера не меняются.'
            : undefined,
    };
  }

  async test(input: unknown): Promise<DnsProbe[]> {
    const list = servers(input);
    if (!list.length) throw new Error('Укажите хотя бы один IP-адрес DNS для проверки');
    if (this.backend.simulated) {
      return list.flatMap((server) => HOSTS.map((host) => ({ server, host, addresses: ['192.0.2.1'], ms: 12 })));
    }
    return Promise.all(list.flatMap((server) => HOSTS.map((host) => probeOne(server, host))));
  }

  async change(id: string, expected: string, input?: DnsSettings): Promise<DnsState> {
    if (this.busy) throw new Error('Другая операция DNS ещё выполняется');
    if (!this.backend.supported || this.loadError) throw new Error('Изменение DNS недоступно');
    this.busy = true;
    try {
      const adapter = (await this.backend.read()).find((a) => a.id === id);
      if (!adapter || revision(adapter) !== expected) throw new Error('Адаптер или DNS изменились. Обновите список перед применением');
      const before = validateAdapterDnsSettings(adapter, adapter);
      const backup = this.backups.find((b) => b.id === id);
      const settings = input === undefined ? (backup ? validateAdapterDnsSettings(backup.settings, adapter) : undefined) : validateAdapterDnsSettings(input, adapter);
      if (!settings) throw new Error('Нет сохранённых настроек для этого адаптера');
      if (!backup) {
        this.backups.push({ id, name: adapter.name, at: Date.now(), settings: before });
        try { this.save(); } catch (e) { this.backups = this.backups.filter((b) => b.id !== id); throw e; }
      }
      await this.backend.change(adapter, settings);
      if (input === undefined) {
        const old = this.backups;
        this.backups = old.filter((b) => b.id !== id);
        try { this.save(); } catch (e) { this.backups = old; throw e; }
      }
      return await this.state();
    } finally {
      this.busy = false;
    }
  }

  private save(): void {
    if (!this.file) return;
    writeJson(this.file, this.backups, validBackups);
  }
}

export function parseWindowsAdapters(stdout: string): Adapter[] {
  const value: unknown = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
  if (!Array.isArray(value)) throw new Error('Некорректный список адаптеров');
  return value.map((raw) => {
    const row = record(raw);
    if (
      !row ||
      typeof row.id !== 'string' ||
      typeof row.name !== 'string' ||
      typeof row.index !== 'number' ||
      !Number.isInteger(row.index)
    ) {
      throw new Error('Некорректный адаптер');
    }
    const family = (input: unknown, ip: 4 | 6): DnsFamily => {
      const v = record(input);
      if (!v || (v.mode !== 'auto' && v.mode !== 'manual' && v.mode !== 'unknown') || !Array.isArray(v.servers)) {
        throw new Error('Некорректное состояние DNS');
      }
      const addresses = v.servers.filter((server): server is string => typeof server === 'string' && isIP(server) === ip);
      return { mode: v.mode, servers: addresses };
    };
    return {
      id: row.id,
      name: row.name,
      index: row.index,
      ipv4: family(row.ipv4, 4),
      ipv6: family(row.ipv6, 6),
      ...(typeof row.status === 'string' ? { status: row.status } : {}),
      ...(typeof row.mediaConnectionState === 'string' ? { mediaConnectionState: row.mediaConnectionState } : {}),
      ...(typeof row.interfaceOperationalStatus === 'string' ? { interfaceOperationalStatus: row.interfaceOperationalStatus } : {}),
      ...(typeof row.operStatus === 'number' && Number.isInteger(row.operStatus) ? { operStatus: row.operStatus } : {}),
      ...(typeof row.interfaceDescription === 'string' ? { interfaceDescription: row.interfaceDescription } : {}),
      ...(typeof row.macAddress === 'string' ? { macAddress: row.macAddress } : {}),
      ...(typeof row.physical === 'boolean' ? { physical: row.physical } : {}),
      ...(typeof row.ipv4Bound === 'boolean' ? { ipv4Bound: row.ipv4Bound } : {}),
      ...(typeof row.ipv6Bound === 'boolean' ? { ipv6Bound: row.ipv6Bound } : {}),
    };
  });
}

function validBackupSettings(value: unknown): boolean {
  const row = record(value);
  if (!row) return false;
  const check = (family: DnsFamily | undefined, ip: 4 | 6) => {
    if (family?.mode === 'unknown' && Array.isArray(family.servers) && family.servers.length === 0) {
      return;
    }
    validateFamily(family, ip);
  };
  try {
    check(row.ipv4 as DnsFamily | undefined, 4);
    check(row.ipv6 as DnsFamily | undefined, 6);
    return true;
  } catch {
    return false;
  }
}

function validBackups(value: unknown): value is DnsState['backups'] {
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every((raw) => {
      const row = record(raw);
      return !!row && typeof row.id === 'string' && typeof row.name === 'string' && Number.isFinite(row.at) && validBackupSettings(row.settings);
    })
  );
}
