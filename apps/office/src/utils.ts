// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import { EXECUTOR_IDS, type Executor } from '@land/protocol';

export const DONATION_URL = 'https://app.lava.top/pharosteam';
export const REPO_URL = 'https://github.com/team-ph4r0s/land.inc';
export const AUTHORS_LABEL = 'Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky';
export const COPYRIGHT_LABEL = 'Copyright (c) 2025-2026 Pharos Team (team-ph4r0s)';
export const LICENSE_SPDX = 'GPL-3.0-or-later';
export const LICENSE_SUMMARY = 'GNU GPL-3.0-or-later (+ §7(b) Additional Terms)';

export type ClientOs = 'windows' | 'macos' | 'linux';

export interface ProviderMeta {
  label: string;
  short: string;
  installHint: Record<ClientOs, string>;
}

const ALLOWED_HREF_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const BYTE_UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'] as const;
const KNOWN_EXECUTORS = new Set<string>(EXECUTOR_IDS);

let idCounter = 0;

const dateTimeFormatter = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export const esc = (s: unknown): string => {
  if (s === null || s === undefined) return '';
  return String(s).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
};

export const base = (p: string): string => {
  if (!p) return '';
  const segments = p.split(/[\\/]/).filter(Boolean);
  return segments.pop() ?? p;
};

export function safeHref(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)) return null;
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (!parsed.hostname) return null;
      if (parsed.username || parsed.password) return null;
    }
    if (parsed.protocol === 'mailto:' && !parsed.pathname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function randomId(prefix = 'id'): string {
  const safePrefix = prefix.trim() || 'id';
  const cryptoApi = globalThis.crypto;

  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `${safePrefix}-${cryptoApi.randomUUID()}`;
  }

  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(12);
    cryptoApi.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    idCounter = (idCounter + 1) >>> 0;
    return `${safePrefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${hex}`;
  }

  idCounter = (idCounter + 1) >>> 0;
  return `${safePrefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeFilename(filename: string): string {
  const cleaned = filename.replace(/[\u0000-\u001F\u007F\\/]/g, '_').trim();
  return cleaned || 'download.txt';
}

export function downloadBlob(
  content: string | Blob,
  filename: string,
  mime = 'text/plain;charset=utf-8',
): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;

  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = sanitizeFilename(filename);
  link.style.display = 'none';

  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    }, 0);
  }
}

function legacyCopyText(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus();
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      return legacyCopyText(text);
    }
  }
  return legacyCopyText(text);
}

export function detectOs(userAgent?: string, platform?: string): ClientOs {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const ua = (userAgent ?? nav?.userAgent ?? '').toLowerCase();
  const navWithUad = nav as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const plat = (platform ?? navWithUad?.userAgentData?.platform ?? nav?.platform ?? '').toLowerCase();
  const source = `${plat} ${ua}`;

  if (source.includes('mac') || source.includes('darwin') || source.includes('iphone') || source.includes('ipad') || source.includes('ipod')) {
    return 'macos';
  }
  if (/(?:^|[\s/;(])win(?:32|64|dows|nt)?(?:$|[\s/;)])/.test(source)) return 'windows';
  return 'linux';
}

export const PROVIDER_META: Record<Executor, ProviderMeta> = {
  claude: {
    label: 'Claude Code',
    short: 'Claude',
    installHint: {
      windows: 'PowerShell: irm https://claude.ai/install.ps1 | iex, затем выполните claude auth login.',
      macos: 'Терминал: curl -fsSL https://claude.ai/install.sh | bash, затем выполните claude auth login.',
      linux: 'Терминал: curl -fsSL https://claude.ai/install.sh | bash, затем выполните claude auth login.',
    },
  },
  codex: {
    label: 'Codex',
    short: 'Codex',
    installHint: {
      windows: 'Установите через npm install -g @openai/codex, затем выполните codex login.',
      macos: 'Установите через npm install -g @openai/codex, затем выполните codex login.',
      linux: 'Установите через npm install -g @openai/codex, затем выполните codex login.',
    },
  },
  antigravity: {
    label: 'Antigravity',
    short: 'Antigravity',
    installHint: {
      windows: 'PowerShell: irm https://antigravity.google/cli/install.ps1 | iex, затем запустите agy.',
      macos: 'Терминал: curl -fsSL https://antigravity.google/cli/install.sh | bash, затем запустите agy.',
      linux: 'Терминал: curl -fsSL https://antigravity.google/cli/install.sh | bash, затем запустите agy.',
    },
  },
  gemini: {
    label: 'Gemini CLI',
    short: 'Gemini',
    installHint: {
      windows: 'Установите через npm install -g @google/gemini-cli, затем запустите gemini для входа.',
      macos: 'Установите через npm install -g @google/gemini-cli, затем запустите gemini для входа.',
      linux: 'Установите через npm install -g @google/gemini-cli, затем запустите gemini для входа.',
    },
  },
  ollama: {
    label: 'Ollama',
    short: 'Ollama',
    installHint: {
      windows: 'Скачайте установщик с ollama.com/download/windows или выполните winget install Ollama.Ollama.',
      macos: 'Скачайте приложение с ollama.com/download/mac или выполните brew install ollama.',
      linux: 'Терминал: curl -fsSL https://ollama.com/install.sh | sh, затем загрузите модель через ollama pull.',
    },
  },
  devin: {
    label: 'Devin CLI (SWE-2.1)',
    short: 'Devin',
    installHint: {
      windows: 'PowerShell: irm https://static.devin.ai/cli/setup.ps1 | iex, затем выполните devin auth login.',
      macos: 'Терминал: brew install --cask devin-cli, затем выполните devin auth login.',
      linux: 'Терминал: curl -fsSL https://cli.devin.ai/install.sh | bash, затем выполните devin auth login.',
    },
  },
};

export function providerLabel(id: Executor): string {
  return KNOWN_EXECUTORS.has(id) ? PROVIDER_META[id].label : String(id);
}

export function providerShort(id: Executor): string {
  return KNOWN_EXECUTORS.has(id) ? PROVIDER_META[id].short : String(id);
}

export function formatDateTime(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  return dateTimeFormatter.format(new Date(ts));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return `0 ${BYTE_UNITS[0]}`;
  if (bytes < 1024) return `${Math.round(bytes)} ${BYTE_UNITS[0]}`;

  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const formatted = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}

export function osShortcutHint(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  const mod = detectOs() === 'macos' ? 'Cmd' : 'Ctrl';
  if (/\bmod\b/i.test(trimmed)) {
    return trimmed.replace(/\bmod\b/gi, mod);
  }
  return `${mod}+${trimmed}`;
}

export function formatTokens(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0';
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')}M`;
}

export function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 1) return '<1 с';
  if (totalSec < 60) return `${totalSec} с`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min} мин ${sec} с` : `${min} мин`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hours} ч ${remMin} мин` : `${hours} ч`;
}

export function formatCountdown(untilMs: number, now = Date.now()): string {
  if (!Number.isFinite(untilMs)) return '';
  const remaining = Math.max(0, Math.ceil((untilMs - now) / 1_000));
  if (remaining <= 0) return '0 с';
  if (remaining < 60) return `${remaining} с`;
  const min = Math.floor(remaining / 60);
  const sec = remaining % 60;
  if (min < 60) return sec > 0 ? `${min} мин ${sec} с` : `${min} мин`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hours} ч ${remMin} мин` : `${hours} ч`;
}
