import {
  DEFAULT_SETTINGS,
  EXECUTOR_IDS,
  MCP_IDS,
  isCustomModelId,
  type BackupFile,
  type ConversationMeta,
  type DeepPartial,
  type Executor,
  type LandSettings,
  type WorkflowPreset,
} from '@land/protocol';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { type AgentService, integer, text, validAdvanced, validAgents } from './agents.ts';
import { readJson, record, type Validator, writeJson } from './json-store.ts';
import { isForbiddenPath } from './workspace-path.ts';

export const LAND_HOME = process.env.LAND_HOME ?? join(homedir(), '.land');

const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 2048;
const MAX_COMPLETED_TASKS = 1_000_000;
const MAX_META_LIST = 5_000;
const MAX_PRESETS = 200;
const MAX_PRESET_STEPS = 12;
const SHELL_META_RE = /[;&|`$<>\r\n]/;
const SCRIPT_EXT_RE = /\.(?:exe|cmd|bat|ps1|js|mjs|cjs)$/;
const PROVIDER_BINARY_RE: Record<Executor, RegExp> = {
  claude: /^(claude|anthropic|node)/i,
  codex: /^(codex|node)/i,
  antigravity: /^(agy|antigravity-cli|node)/i,
  gemini: /^(gemini|node)/i,
  ollama: /^(ollama)/i,
  devin: /^(devin|node)/i,
};
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);
const VALID_BACKUP_VERSIONS = new Set(['1.5', '2.0']);
const VALID_TOPOLOGIES = ['sequential', 'critic-loop', 'council', 'manager', 'orchestrator'];
const VALID_STEP_KINDS = ['worker', 'critic', 'fixer', 'synthesizer', 'manager'];
const VALID_PRODUCES = [
  'ArchitectureSpec', 'ImplementationDiff', 'VerificationReport', 'SecurityAudit',
  'ChapterOutline', 'ChapterDraft', 'ContinuityAndLogicCritique', 'StylisticPolishedManuscript',
  'Synthesis', 'Plan', 'Generic',
];

const isExecutorId = (value: unknown): value is Executor =>
  typeof value === 'string' && EXECUTOR_IDS.includes(value as Executor);

type Rule = (value: unknown) => boolean;
type Rules = { [key: string]: Rule | Rules };
const oneOf = (...values: unknown[]): Rule => (value) => values.includes(value);
const bool: Rule = (value) => typeof value === 'boolean';
const path: Rule = (value) => text(value, MAX_PATH_LENGTH) && (!value || isAbsolute(value));
const artifactsPath: Rule = (value) => path(value) && (!value || !isForbiddenPath(value as string));

function hasTraversalSegment(raw: string): boolean {
  return raw.split(/[\\/]/).includes('..');
}

function isAllowedProviderPath(executor: Executor, value: unknown): boolean {
  if (!text(value, MAX_PATH_LENGTH)) return false;
  if (!value) return true;
  if (!isAbsolute(value) || hasTraversalSegment(value) || SHELL_META_RE.test(value)) return false;
  const file = value.split(/[\\/]/).pop() ?? '';
  const stem = file.toLowerCase().replace(SCRIPT_EXT_RE, '');
  return stem.length > 0 && PROVIDER_BINARY_RE[executor].test(stem);
}

const providerPath = (executor: Executor): Rule =>
  (value) => isAllowedProviderPath(executor, value);

function isBlockedMetadataHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host || host.includes('%')) return true;
  if (BLOCKED_METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  // Reject IPv4-mapped IPv6 addresses (e.g. [::ffff:169.254.169.254] / [::ffff:a9fe:a9fe]).
  if (/^::ffff:/i.test(host) || /^0*:0*:0*:0*:0*:ffff:/i.test(host)) return true;
  return false;
}

const providerBaseUrl: Rule = (value) => {
  if (!text(value, MAX_URL_LENGTH)) return false;
  if (!value) return true;
  if (value !== value.trim() || /[\s\r\n]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  return !isBlockedMetadataHost(parsed.hostname);
};

const nullableBudgetInt = (max: number): Rule => (v) => v === null || integer(v, 0, max);

const rules: Rules = {
  general: {
    theme: oneOf('system', 'dark', 'light'),
    uiScale: (v) => typeof v === 'number' && v >= 0.8 && v <= 1.4,
    fps: oneOf(30, 60),
    backgroundPowerSave: bool,
    residents: oneOf('on', 'calm', 'off'),
    soundOnFinish: bool,
    browserNotifications: bool,
    onboardingDone: bool,
    completedTasksCount: (v) => integer(v, 0, MAX_COMPLETED_TASKS),
  },
  providers: Object.fromEntries(
    EXECUTOR_IDS.map((id) => [id, { pathOverride: providerPath(id), baseUrl: providerBaseUrl }]),
  ),
  mcp: { enabled: Object.fromEntries(MCP_IDS.map((id) => [id, bool])), compactThresholdChars: (v) => integer(v, 1, 2_000_000) },
  teams: { maxConcurrentTasks: (v) => integer(v, 1, 8), artifactsDir: artifactsPath, autosaveDrafts: bool, captureLimitChars: (v) => integer(v, 200_000, 2_000_000) },
  security: { shieldEnabled: bool },
  orchestration: {
    policy: oneOf('safe', 'balanced', 'custom'),
    maxConcurrentPerProvider: (v) => integer(v, 1, 8),
    minStepDelayMs: (v) => integer(v, 0, 30_000),
    stopOnRateLimit: bool,
    pauseBeforeWrite: bool,
    maxStepsPerRun: (v) => integer(v, 2, 12),
    defaultCooldownSec: (v) => integer(v, 15, 3_600),
    softBudgets: Object.fromEntries(
      EXECUTOR_IDS.map((id) => [id, {
        hourlyRequests: nullableBudgetInt(10_000),
        dailyRequests: nullableBudgetInt(100_000),
      }]),
    ),
  },
};

function merge(base: object, input: unknown, schema: Rules, parent = ''): object {
  const value = record(input);
  if (!value) throw new Error('Некорректные настройки ' + parent);
  const result: Record<string, unknown> = { ...base };
  for (const [key, field] of Object.entries(value)) {
    const name = parent + key;
    const rule = Object.hasOwn(schema, key) ? schema[key] : undefined;
    if (!rule) throw new Error('Неизвестная настройка ' + name);
    if (field === undefined) continue;
    if (typeof rule !== 'function') {
      result[key] = merge(record(result[key]) ?? {}, field, rule, name + '.');
    } else if (rule(field)) {
      if (parent.startsWith('orchestration.softBudgets.') && (field === null || field === 0)) {
        delete result[key];
      } else {
        result[key] = field;
      }
    } else throw new Error('Некорректное значение ' + name);
  }
  return result;
}

export function mergeSettings(input: unknown, base = DEFAULT_SETTINGS): LandSettings {
  return merge(base, input, rules) as LandSettings;
}
const settingsPatch: Validator<DeepPartial<LandSettings>> = (v): v is DeepPartial<LandSettings> => {
  try { mergeSettings(v); return true; } catch { return false; }
};

function validMeta(value: unknown): value is ConversationMeta {
  const v = record(value);
  return !!v && text(v.id, 100, true) && (v.title === undefined || text(v.title, 200)) &&
    (v.pinned === undefined || typeof v.pinned === 'boolean');
}
const validMetaList = (v: unknown): v is ConversationMeta[] =>
  Array.isArray(v) && v.length <= MAX_META_LIST && v.every(validMeta) && new Set(v.map((meta) => meta.id)).size === v.length;

function validPresetTopology(topology: string, steps: Record<string, unknown>[]): boolean {
  if (steps.length < 1 || steps.length > MAX_PRESET_STEPS) return false;
  if (topology === 'critic-loop') {
    return steps[0]?.kind === 'worker' && steps.some((s) => s.kind === 'critic');
  }
  if (topology === 'council') {
    return steps.length >= 3 && steps.at(-1)?.kind === 'synthesizer';
  }
  if (topology === 'manager') {
    return steps.length >= 2 && steps.length < MAX_PRESET_STEPS && steps[0]?.kind === 'manager';
  }
  if (topology === 'orchestrator') {
    return steps.length >= 2;
  }
  return topology === 'sequential';
}

export function validPresets(value: unknown): value is WorkflowPreset[] {
  return Array.isArray(value) && value.length <= MAX_PRESETS && value.every((item) => {
    const v = record(item);
    if (!v || !text(v.id, 100, true) || !text(v.name, 160, true) || !text(v.description, 12_000)) return false;
    if (v.builtin !== undefined && typeof v.builtin !== 'boolean') return false;
    if (typeof v.topology !== 'string' || !VALID_TOPOLOGIES.includes(v.topology)) return false;
    if (!Array.isArray(v.steps) || v.steps.length === 0 || v.steps.length > MAX_PRESET_STEPS) return false;
    const stepRecords: Record<string, unknown>[] = [];
    for (const step of v.steps) {
      const s = record(step);
      if (!s || !isExecutorId(s.executor) || !text(s.title, 160, true)) return false;
      if (!text(s.model, 200, false) || (s.model !== '' && !isCustomModelId(s.model))) return false;
      if (s.agentId !== undefined && !text(s.agentId, 100, true)) return false;
      if (s.effort !== undefined && !text(s.effort, 30, true)) return false;
      if (s.access !== 'read' && s.access !== 'write') return false;
      if (typeof s.kind !== 'string' || !VALID_STEP_KINDS.includes(s.kind)) return false;
      if (typeof s.produces !== 'string' || !VALID_PRODUCES.includes(s.produces)) return false;
      if (s.advanced !== undefined && !validAdvanced(s.advanced, s.executor)) return false;
      stepRecords.push(s);
    }
    return validPresetTopology(v.topology, stepRecords);
  }) && new Set(value.map((v: WorkflowPreset) => v.id)).size === value.length;
}

function inspectBackupProviders(
  rawSettings: Record<string, unknown>,
  previousProviders: LandSettings['providers'],
): boolean {
  if (rawSettings.providers === undefined) return false;
  const providers = record(rawSettings.providers);
  if (!providers) throw new Error('Некорректные настройки providers');
  let ignoredOverrides = false;
  for (const [id, entry] of Object.entries(providers)) {
    if (!isExecutorId(id)) throw new Error('Неизвестная настройка providers.' + id);
    const fields = record(entry);
    if (!fields) throw new Error('Некорректные настройки providers.' + id);
    for (const [key, field] of Object.entries(fields)) {
      if (key !== 'pathOverride' && key !== 'baseUrl') {
        throw new Error(`Неизвестная настройка providers.${id}.${key}`);
      }
      if (field === undefined) continue;
      if (key === 'pathOverride') {
        if (!text(field, MAX_PATH_LENGTH)) throw new Error(`Некорректное значение providers.${id}.pathOverride`);
        if (field !== previousProviders[id].pathOverride) ignoredOverrides = true;
      } else {
        if (!providerBaseUrl(field)) throw new Error(`Некорректное значение providers.${id}.baseUrl`);
        if (field !== previousProviders[id].baseUrl) ignoredOverrides = true;
      }
    }
  }
  return ignoredOverrides;
}

class Collection<T> {
  private data: T;
  private file: string | null;
  private valid: Validator<T>;
  constructor(file: string | null, initial: T, valid: Validator<T>) {
    this.file = file;
    this.valid = valid;
    this.data = file ? readJson(file, valid) ?? initial : initial;
  }
  get(): T { return structuredClone(this.data); }
  replace(data: T): void {
    if (!this.valid(data)) throw new Error('Некорректные данные');
    if (this.file) writeJson(this.file, data, this.valid);
    this.data = structuredClone(data);
  }
}

export class SettingsService {
  private settings: Collection<DeepPartial<LandSettings>>;
  private conversations: Collection<ConversationMeta[]>;
  private presets: Collection<WorkflowPreset[]>;
  constructor(home: string | null = LAND_HOME) {
    const file = (name: string) => home === null ? null : join(home, name + '.json');
    this.settings = new Collection(file('settings'), {}, settingsPatch);
    this.conversations = new Collection(file('conversations'), [], validMetaList);
    this.presets = new Collection(file('presets'), [], validPresets);
  }

  get(): LandSettings { return mergeSettings(this.settings.get(), structuredClone(DEFAULT_SETTINGS)); }
  update(patch: DeepPartial<LandSettings>): void { this.settings.replace(mergeSettings(patch, this.get())); }
  listPresets(): WorkflowPreset[] { return this.presets.get(); }
  replacePresets(list: WorkflowPreset[]): void { this.presets.replace(list); }
  meta(): ConversationMeta[] { return this.conversations.get(); }
  setMeta(meta: ConversationMeta): void {
    if (!validMeta(meta)) throw new Error('Некорректные метаданные разговора');
    const list = this.meta();
    const old = list.find((item) => item.id === meta.id);
    const next = { id: meta.id, title: meta.title === undefined ? old?.title : meta.title.trim(), pinned: meta.pinned ?? old?.pinned };
    this.conversations.replace([...list.filter((item) => item.id !== meta.id), next]);
  }

  exportBackup(agents: AgentService, presets = this.listPresets()): BackupFile {
    return { format: 'land-backup', version: '2.0', exportedAt: Date.now(), settings: this.get(),
      agents: agents.list(), presets, conversations: this.meta() };
  }

  importBackup(value: unknown, agents: AgentService): boolean {
    const v = record(value);
    if (!v || v.format !== 'land-backup' || typeof v.version !== 'string' || !VALID_BACKUP_VERSIONS.has(v.version) ||
      !integer(v.exportedAt, 0, Number.MAX_SAFE_INTEGER) ||
      !validAgents(v.agents) || !validPresets(v.presets) || v.presets.some((p) => p.builtin === true) ||
      !validMetaList(v.conversations)) throw new Error('Некорректный файл резервной копии');
    const rawSettings = record(v.settings);
    if (!rawSettings) throw new Error('Некорректные настройки ');
    const previous = this.exportBackup(agents);
    // A backup is data. Importing it cannot select a local executable or redirect provider endpoints.
    const ignoredOverrides = inspectBackupProviders(rawSettings, previous.settings.providers);
    const next = mergeSettings({ ...rawSettings, providers: previous.settings.providers });
    const rollback: (() => void)[] = [];
    try {
      this.settings.replace(next);
      rollback.push(() => this.settings.replace(previous.settings));
      agents.replace(v.agents);
      rollback.push(() => agents.replace(previous.agents));
      this.presets.replace(v.presets);
      rollback.push(() => this.presets.replace(previous.presets));
      this.conversations.replace(v.conversations);
    } catch (error) {
      const failures: unknown[] = [];
      for (const undo of rollback.reverse()) try { undo(); } catch (failure) { failures.push(failure); }
      if (failures.length) throw new AggregateError([error, ...failures], 'Не удалось полностью восстановить настройки после ошибки импорта');
      throw error;
    }
    return ignoredOverrides;
  }
}
