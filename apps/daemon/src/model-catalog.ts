import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CatalogModel, ModelCatalog } from '@land/protocol';
import { cliFailure, stripAnsi } from './ansi.ts';
import { jsonFile, record } from './json-store.ts';
import { findAgy, sanitizedChildEnv } from './executors/files.ts';
import type { Command } from './executors/types.ts';

const exec = promisify(execFile);
const SLUG_RE = /^[a-z\d][a-z\d._:/-]{0,199}$/i;
const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/i;
const MODEL_SETTING_KEY_RE = /^ANTHROPIC_(?:MODEL|DEFAULT_MODEL|DEFAULT_\w+_MODEL|SMALL_FAST_MODEL|REASONING_MODEL)$/;
const CONTEXT_SUFFIX_RE = /\[1m\]$/i;

const BASIC_EFFORTS = ['low', 'medium', 'high'] as const;
const EXTENDED_EFFORTS = [...BASIC_EFFORTS, 'xhigh'] as const;
const AGY_EFFORTS = BASIC_EFFORTS;
const AGY_TIMEOUT_MS = 15_000;
const AGY_MAX_BUFFER = 1024 * 1024;
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const OLLAMA_TIMEOUT_MS = 2_000;
const OLLAMA_MAX_BYTES = 2 * 1024 * 1024;

const HEADER_WORDS = new Set(['model', 'models', 'slug', 'id', 'name', 'alias', 'description', 'label']);
const PROSE_LEAD_WORDS = new Set([
  'error', 'warning', 'warn', 'info', 'note', 'usage', 'help', 'please', 'failed', 'cannot',
  'could', 'unable', 'no', 'none', 'not', 'available', 'sign', 'login', 'log', 'run', 'try',
  'see', 'for', 'the', 'to', 'a', 'an', 'http', 'https', 'status', 'fetching', 'loading',
  'found', 'missing', 'invalid', 'unknown', 'unauthorized', 'forbidden', 'timeout', 'timed',
  'connection', 'network', 'retry', 'check', 'verify', 'make', 'ensure', 'you', 'your',
  'this', 'that', 'there', 'all', 'some', 'default', 'total', 'list', 'listing', 'showing',
  'output', 'version', 'tip', 'hint', 'debug', 'trace', 'fatal', 'exception', 'panic',
  'traceback', 'at', 'in', 'on', 'by', 'from', 'with',
]);
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.azure.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
  '0.0.0.0',
  '::',
]);

const validSlug = (value: unknown): value is string => typeof value === 'string' && SLUG_RE.test(value);
const stripContextSuffix = (value: string): string => value.replace(CONTEXT_SUFFIX_RE, '');

const model = (
  executor: CatalogModel['executor'],
  origin: CatalogModel['origin'],
  id: string,
  label = id,
  efforts?: readonly string[],
): CatalogModel => ({
  executor,
  origin,
  id,
  label,
  ...(efforts?.length ? { efforts: [...efforts], badges: ['reasoning'] } : {}),
});

function cloneModel(entry: CatalogModel): CatalogModel {
  return {
    ...entry,
    ...(entry.efforts ? { efforts: [...entry.efforts] } : {}),
    ...(entry.badges ? { badges: [...entry.badges] } : {}),
  };
}

function claudeEfforts(id: string): string[] | undefined {
  const clean = stripContextSuffix(id);
  if (/^claude-haiku-/i.test(clean)) return undefined;
  if (/^claude-(?:opus|sonnet)-4-6(?:-|$)/.test(clean)) return [...BASIC_EFFORTS];
  if (/^claude-(?:opus-4-[78]|(?:opus|sonnet)-[5-9])(?:-|$)/.test(clean)) return [...EXTENDED_EFFORTS];
  return undefined;
}

const CLAUDE_BUILTINS: readonly [string, string][] = [
  ['claude-sonnet-4-6', 'Sonnet 4.6'],
  ['claude-opus-4-7', 'Opus 4.7'],
  ['claude-opus-4-6', 'Opus 4.6'],
  ['claude-sonnet-4-5', 'Sonnet 4.5'],
  ['claude-opus-4-5', 'Opus 4.5'],
  ['claude-haiku-4-5', 'Haiku 4.5'],
  ['claude-3-7-sonnet-latest', 'Sonnet 3.7'],
];

const CLAUDE_ALIAS_DEFAULTS: Record<string, string> = {
  sonnet: 'claude-sonnet-4-6',
  opus: 'claude-opus-4-7',
  haiku: 'claude-haiku-4-5',
};

export function claudeModels(home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')): CatalogModel[] {
  const settings = record(jsonFile(join(home, 'settings.json')));
  const env = record(settings?.env);
  const configured = (value: unknown): value is string =>
    typeof value === 'string' && validSlug(stripContextSuffix(value));
  const models = new Map(CLAUDE_BUILTINS.map(([id, label]) => [id, model('claude', 'builtin', id, label, claudeEfforts(id))]));
  const customIds = [
    settings?.model,
    settings?.fallbackModel,
    ...Object.entries(env ?? {}).filter(([key]) => MODEL_SETTING_KEY_RE.test(key)).map(([, value]) => value),
  ];
  for (const id of customIds) {
    if (configured(id) && !models.has(id)) models.set(id, model('claude', 'config', id, id, claudeEfforts(id)));
  }
  for (const alias of ['sonnet', 'opus', 'haiku'] as const) {
    const target = env?.[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`];
    const resolvedTarget = configured(target) ? stripContextSuffix(target) : CLAUDE_ALIAS_DEFAULTS[alias];
    const efforts = alias === 'haiku' ? undefined : claudeEfforts(resolvedTarget);
    const item = model('claude', 'builtin', alias, alias, efforts);
    item.badges = [...(item.badges ?? []), 'alias'];
    models.set(alias, item);
  }
  return [...models.values()];
}

const CODEX_BUILTINS: readonly CatalogModel[] = [
  model('codex', 'builtin', 'gpt-5.4', 'GPT-5.4', EXTENDED_EFFORTS),
  model('codex', 'builtin', 'gpt-5.3-codex', 'GPT-5.3 Codex', EXTENDED_EFFORTS),
  model('codex', 'builtin', 'gpt-5', 'GPT-5', BASIC_EFFORTS),
  model('codex', 'builtin', 'o4-mini', 'o4-mini', BASIC_EFFORTS),
  model('codex', 'builtin', 'o3', 'o3', BASIC_EFFORTS),
  model('codex', 'builtin', 'codex-mini-latest', 'Codex Mini'),
];

function codexProfiles(home: string): { id: string; effort?: string }[] {
  let text: string;
  try { text = readFileSync(join(home, 'config.toml'), 'utf8'); } catch { return []; }
  const profiles = new Map<string, { id?: string; effort?: string }>();
  let section = '';
  let multiline = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    const triple = line.match(/^[^#=]+=\s*("""|''')(.*)$/);
    if (triple) {
      if (!triple[2].includes(triple[1])) multiline = triple[1];
      continue;
    }
    const header = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (line.startsWith('[')) { section = header?.[1].trim() ?? '-'; continue; }
    if (section && !/^profiles\s*\.\s*(?:[\w-]+|"[^"]+"|'[^']+')$/.test(section)) continue;
    const entry = line.match(/^(model|model_reasoning_effort)\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/);
    const value = entry?.[2] ?? entry?.[3];
    if (!entry || !validSlug(value)) continue;
    const values = profiles.get(section) ?? {};
    values[entry[1] === 'model' ? 'id' : 'effort'] = value;
    profiles.set(section, values);
  }
  const root = profiles.get('');
  const resolved: { id: string; effort?: string }[] = [];
  for (const { id, effort } of profiles.values()) {
    const resolvedId = id ?? root?.id;
    if (!resolvedId) continue;
    const resolvedEffort = effort ?? (id === undefined ? root?.effort : undefined);
    resolved.push({ id: resolvedId, ...(resolvedEffort ? { effort: resolvedEffort } : {}) });
  }
  return resolved;
}

/** The provider's local cache describes capabilities, not account entitlement. */
export function codexModels(home = process.env.CODEX_HOME ?? join(homedir(), '.codex')): CatalogModel[] {
  const cache = record(jsonFile(join(home, 'models_cache.json')));
  const models = new Map<string, CatalogModel>();
  const hidden = new Set<string>();
  for (const raw of Array.isArray(cache?.models) ? cache.models : []) {
    const row = record(raw);
    if (!row || !validSlug(row.slug)) continue;
    // Keep models with supported_in_api === false so ChatGPT OAuth Codex models stay visible.
    if (row.visibility === 'hide') { hidden.add(row.slug); continue; }
    const efforts = Array.isArray(row.supported_reasoning_levels)
      ? [...new Set(row.supported_reasoning_levels.map((value: unknown) => record(value)?.effort ?? value).filter(validSlug))]
      : [];
    const item = model('codex', 'cache', row.slug, typeof row.display_name === 'string' ? row.display_name : row.slug, efforts);
    if (typeof row.default_reasoning_level === 'string' && efforts.includes(row.default_reasoning_level)) {
      item.defaultEffort = row.default_reasoning_level;
    }
    models.set(item.id, item);
  }
  for (const { id, effort } of codexProfiles(home)) {
    if (hidden.has(id) || models.get(id)?.origin === 'cache') continue;
    const efforts = [...new Set([...(models.get(id)?.efforts ?? []), ...(effort ? [effort] : [])])];
    models.set(id, model('codex', 'config', id, id, efforts));
  }
  if (models.size === 0) {
    return CODEX_BUILTINS.filter((entry) => !hidden.has(entry.id)).map(cloneModel);
  }
  return [...models.values()];
}

function agyModelEfforts(id: string, explicit?: readonly string[]): string[] | undefined {
  if (EFFORT_SUFFIX_RE.test(id)) return undefined;
  if (explicit) {
    const filtered = AGY_EFFORTS.filter((effort) => explicit.includes(effort));
    return filtered.length ? filtered : undefined;
  }
  return [...AGY_EFFORTS];
}

function isValidAgySlug(value: unknown): value is string {
  return validSlug(value) && !/[:/.]$/.test(value) && !/^https?:\/\//i.test(value);
}

function looksLikeModelSlug(id: string): boolean {
  const lower = id.toLowerCase();
  if (HEADER_WORDS.has(lower) || PROSE_LEAD_WORDS.has(lower)) return false;
  if (/^\d+(?:\.\d+)*$/.test(id) || /^\d{4}-\d{2}-\d{2}/.test(id)) return false;
  return /[-_/:.\d]/.test(id);
}

const AGY_BUILTINS: readonly CatalogModel[] = [
  ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
  ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
  ['gemini-3.1-pro-high', 'Gemini 3.1 Pro (High)'],
].map(([id, label]) => model('antigravity', 'builtin', id, label, agyModelEfforts(id)));

function parseAgyJson(trimmed: string): CatalogModel[] | undefined {
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return undefined;
  let data: unknown;
  try { data = JSON.parse(trimmed); } catch { return undefined; }
  let rows: unknown[] = [];
  if (Array.isArray(data)) {
    rows = data;
  } else {
    const root = record(data);
    if (!root) return [];
    if (Array.isArray(root.models)) rows = root.models;
    else if (Array.isArray(root.data)) rows = root.data;
    else if (isValidAgySlug(root.id ?? root.slug ?? root.model)) rows = [root];
  }
  const models = new Map<string, CatalogModel>();
  for (const raw of rows) {
    const row = record(raw);
    const id = row ? (row.id ?? row.slug ?? row.model ?? row.name) : raw;
    if (!isValidAgySlug(id)) continue;
    const rawLabel = row?.display_name ?? row?.displayName ?? row?.label ??
      (typeof row?.name === 'string' && row.name !== id ? row.name : undefined);
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : id;
    const explicit = Array.isArray(row?.efforts)
      ? row.efforts.map((value: unknown) => record(value)?.effort ?? value).filter(validSlug)
      : undefined;
    models.set(id, model('antigravity', 'cli', id, label, agyModelEfforts(id, explicit)));
  }
  return [...models.values()];
}

function parseAgyLine(trimmed: string): CatalogModel | undefined {
  if (!trimmed) return undefined;
  if (trimmed.includes('|')) {
    if (/^[\s|:-]+$/.test(trimmed)) return undefined;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    const id = cells[0];
    if (isValidAgySlug(id) && !HEADER_WORDS.has(id.toLowerCase())) {
      return model('antigravity', 'cli', id, cells[1] || id, agyModelEfforts(id));
    }
    if (trimmed.startsWith('|')) return undefined;
  }
  if (/\t| {2,}/.test(trimmed)) {
    const cols = trimmed.split(/\t+| {2,}/).map((cell) => cell.trim()).filter(Boolean);
    if (cols.length < 2) return undefined;
    const [id, label] = cols;
    if (!isValidAgySlug(id) || HEADER_WORDS.has(id.toLowerCase())) return undefined;
    return model('antigravity', 'cli', id, label, agyModelEfforts(id));
  }
  const single = trimmed.match(/^(\S+)\s+(.+)$/);
  if (!single) return undefined;
  const id = single[1];
  const label = single[2].trim();
  if (!isValidAgySlug(id) || !looksLikeModelSlug(id) || !label) return undefined;
  return model('antigravity', 'cli', id, label, agyModelEfforts(id));
}

export function parseAgyModels(output: string): CatalogModel[] {
  const clean = stripAnsi(output).trim();
  if (!clean) return [];
  const fromJson = parseAgyJson(clean);
  if (fromJson !== undefined) return fromJson;
  const models = new Map<string, CatalogModel>();
  for (const line of clean.split('\n')) {
    const entry = parseAgyLine(line.trim());
    if (entry && !models.has(entry.id)) models.set(entry.id, entry);
  }
  return [...models.values()];
}

function agyMetadata(home: string): CatalogModel[] {
  const models = new Map<string, CatalogModel>();
  for (const file of ['models.json', 'cache/models.json', 'settings.json', 'config.json']) {
    const data = jsonFile(join(home, file));
    const root = record(data);
    const rows: unknown[] = Array.isArray(data) ? data : Array.isArray(root?.models) ? root.models : [root?.model];
    for (const raw of rows) {
      const row = record(raw);
      const id = row?.id ?? row?.slug ?? raw;
      if (!validSlug(id)) continue;
      const label = row?.display_name ?? row?.label;
      const explicit = Array.isArray(row?.efforts) ? row.efforts.filter(validSlug) : undefined;
      models.set(id, model('antigravity', 'cache', id, typeof label === 'string' ? label : id, agyModelEfforts(id, explicit)));
    }
  }
  return [...models.values()];
}

const GEMINI_BUILTINS: readonly CatalogModel[] = [
  model('gemini', 'builtin', 'gemini-2.5-pro', 'Gemini 2.5 Pro'),
  model('gemini', 'builtin', 'gemini-2.5-flash', 'Gemini 2.5 Flash'),
  model('gemini', 'builtin', 'gemini-2.5-flash-lite', 'Gemini 2.5 Flash Lite'),
];

export function geminiModels(home = join(homedir(), '.gemini')): CatalogModel[] {
  const models = new Map(GEMINI_BUILTINS.map((entry) => [entry.id, cloneModel(entry)]));
  const settings = record(jsonFile(join(home, 'settings.json')));
  const configured = record(settings?.model)?.name ?? settings?.model;
  if (validSlug(configured) && !models.has(configured)) {
    models.set(configured, model('gemini', 'config', configured, configured));
  }
  return [...models.values()];
}

const DEVIN_EFFORTS = ['low', 'medium', 'high', 'max'] as const;
const DEVIN_BUILTINS: readonly CatalogModel[] = [
  { ...model('devin', 'builtin', 'swe-2.1', 'SWE-2.1', DEVIN_EFFORTS), defaultEffort: 'high' },
  { ...model('devin', 'builtin', 'swe-2.1-ultrafast', 'SWE-2.1 Ultrafast'), badges: ['fast'] },
  { ...model('devin', 'builtin', 'swe2', 'SWE-2', ['medium', 'high', 'max']), badges: ['reasoning', 'alias'] },
];

export function devinModels(): CatalogModel[] {
  return DEVIN_BUILTINS.map(cloneModel);
}

export interface OllamaDiscoveryResult {
  models: CatalogModel[];
  note?: string;
}

function decodeMappedIpv4(host: string): string | undefined {
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLinkLocalIpv6(host: string): boolean {
  const first = host.split(':', 1)[0];
  if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return false;
  const value = Number.parseInt(first, 16);
  return (value & 0xffc0) === 0xfe80;
}

function isUnspecifiedIpv6(host: string): boolean {
  if (host === '::') return true;
  const parts = host.split(':');
  return parts.length === 8 && parts.every((part) => /^0{1,4}$/.test(part));
}

function isBlockedMetadataHost(hostname: string): boolean {
  const stripped = hostname.replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '').toLowerCase();
  const mapped = decodeMappedIpv4(stripped);
  const candidates = mapped ? [stripped, mapped] : [stripped];
  for (const host of candidates) {
    if (BLOCKED_METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')) return true;
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (host.includes(':') && (isLinkLocalIpv6(host) || isUnspecifiedIpv6(host))) return true;
  }
  return false;
}

export function validateOllamaBaseUrl(raw?: string): { url?: string; note?: string } {
  const candidate = (raw ?? '').trim() || DEFAULT_OLLAMA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { note: 'Некорректный адрес сервера Ollama' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { note: 'Адрес Ollama должен начинаться с http:// или https://' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { note: 'Некорректный адрес сервера Ollama' };
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    return { note: 'Адрес Ollama указывает на запрещённый узел метаданных' };
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return { url: `${parsed.origin}${pathname}/api/tags` };
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const body = response.body;
  if (!body) {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function formatOllamaModelLabel(name: string, details?: Record<string, unknown>): string {
  const base = name.endsWith(':latest') ? name.slice(0, -':latest'.length) || name : name;
  const rawSize = typeof details?.parameter_size === 'string' ? details.parameter_size.trim() : '';
  const size = /^\d+(?:\.\d+)?[BMK]$/i.test(rawSize) ? rawSize : '';
  return size && !base.toLowerCase().includes(size.toLowerCase()) ? `${base} (${size})` : base;
}

export async function ollamaModels(baseUrl?: string, timeoutMs = OLLAMA_TIMEOUT_MS): Promise<OllamaDiscoveryResult> {
  const validated = validateOllamaBaseUrl(baseUrl);
  if (!validated.url) return { models: [], note: validated.note };
  try {
    const response = await fetch(validated.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return { models: [], note: `Ollama вернул HTTP ${response.status}` };
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > OLLAMA_MAX_BYTES) {
      return { models: [], note: 'Ответ Ollama превысил допустимый размер' };
    }
    const rawText = await readBoundedText(response, OLLAMA_MAX_BYTES);
    if (rawText === null) {
      return { models: [], note: 'Ответ Ollama превысил допустимый размер' };
    }
    const body = record(JSON.parse(rawText));
    if (!body || !Array.isArray(body.models)) {
      return { models: [], note: 'Ollama вернул неожиданный формат списка моделей' };
    }
    const models = new Map<string, CatalogModel>();
    for (const raw of body.models) {
      const row = record(raw);
      const name = row?.name ?? row?.model;
      if (!validSlug(name)) continue;
      const details = record(row?.details);
      models.set(name, model('ollama', 'cli', name, formatOllamaModelLabel(name, details)));
    }
    if (models.size === 0) return { models: [], note: 'В Ollama пока нет скачанных моделей' };
    return { models: [...models.values()] };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { models: [], note: 'Сервер Ollama не ответил вовремя' };
    }
    return { models: [], note: 'Сервер Ollama недоступен' };
  }
}

export interface ModelCatalogOptions {
  claudeHome?: string;
  codexHome?: string;
  antigravityHome?: string;
  geminiHome?: string;
  ollamaBaseUrl?: string | (() => string | undefined);
  ollamaTimeoutMs?: number;
  antigravityCommand?: () => Command | undefined;
  timeoutMs?: number;
  modelsOverride?: CatalogModel[];
}

function resolveOllamaBaseUrl(value: ModelCatalogOptions['ollamaBaseUrl']): string | undefined {
  return typeof value === 'function' ? value() : value;
}

export class ModelCatalogService {
  private current?: ModelCatalog;
  private scanning?: Promise<ModelCatalog>;
  private generation = 0;
  private options: ModelCatalogOptions;
  constructor(options: ModelCatalogOptions = {}) { this.options = options; }

  private local(): ModelCatalog {
    if (this.options.modelsOverride) {
      return { models: structuredClone(this.options.modelsOverride), scannedAt: Date.now(), notes: {} };
    }
    const codex = codexModels(this.options.codexHome);
    const agy = agyMetadata(this.options.antigravityHome ?? join(homedir(), '.gemini', 'antigravity'));
    const fallback = new Map([...AGY_BUILTINS.map(cloneModel), ...agy].map((entry) => [entry.id, entry]));
    return {
      models: [
        ...claudeModels(this.options.claudeHome),
        ...codex,
        ...fallback.values(),
        ...geminiModels(this.options.geminiHome),
        ...devinModels(),
      ],
      scannedAt: Date.now(),
      notes: {},
    };
  }

  get(): ModelCatalog { return this.current ??= this.local(); }

  rescan(restart = false): Promise<ModelCatalog> {
    if (this.scanning && !restart) return this.scanning;
    const gen = ++this.generation;
    const promise = this.scan(gen).finally(() => {
      if (this.scanning === promise) this.scanning = undefined;
    });
    this.scanning = promise;
    return promise;
  }

  private commit(gen: number, next: ModelCatalog): ModelCatalog {
    if (gen === this.generation) {
      this.current = next;
      return next;
    }
    return this.current ?? next;
  }

  private async scanAgy(): Promise<{ models: CatalogModel[]; note?: string }> {
    try {
      const cmd = (this.options.antigravityCommand ?? findAgy)();
      if (!cmd) throw new Error('Antigravity CLI (agy) не найден');
      const { stdout } = await exec(cmd.command, [...cmd.args, 'models'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        env: sanitizedChildEnv(),
        timeout: this.options.timeoutMs ?? AGY_TIMEOUT_MS,
        maxBuffer: AGY_MAX_BUFFER,
      });
      const found = parseAgyModels(stdout);
      if (!found.length) throw new Error(cliFailure('agy', stdout)?.text ?? 'agy models не вернул список моделей');
      return { models: found };
    } catch (error) {
      const e = error as Error & { stdout?: string; stderr?: string };
      return {
        models: [],
        note: cliFailure('agy', e.stdout, e.stderr)?.text ??
          (e.stdout !== undefined || e.stderr !== undefined ? 'Не удалось получить список моделей через agy models' : e.message),
      };
    }
  }

  private async scan(gen: number): Promise<ModelCatalog> {
    const next = this.local();
    if (this.options.modelsOverride) return this.commit(gen, next);
    const [agyResult, ollamaResult] = await Promise.all([
      this.scanAgy(),
      ollamaModels(resolveOllamaBaseUrl(this.options.ollamaBaseUrl), this.options.ollamaTimeoutMs),
    ]);
    if (agyResult.models.length > 0) {
      const metadata = next.models.filter((entry) => entry.executor === 'antigravity' && entry.origin === 'cache');
      const agy = new Map([...metadata, ...agyResult.models].map((entry) => [entry.id, entry]));
      next.models = [...next.models.filter((entry) => entry.executor !== 'antigravity'), ...agy.values()];
    } else if (agyResult.note) {
      next.notes.antigravity = agyResult.note;
    }
    if (ollamaResult.models.length > 0) {
      next.models = [...next.models.filter((entry) => entry.executor !== 'ollama'), ...ollamaResult.models];
    } else if (ollamaResult.note) {
      next.notes.ollama = ollamaResult.note;
    }
    next.scannedAt = Date.now();
    return this.commit(gen, next);
  }
}
