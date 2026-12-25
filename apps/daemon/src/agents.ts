import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ALLOWED_CLI_FLAGS, DEFAULT_ADVANCED, EXECUTOR_IDS, MCP_IDS, ROLE_LABEL, isCustomModelId, type AgentRoleId, type Appearance, type McpId, type AgentProfile, type AgentProfileDraft, type AdvancedSettings } from '@land/protocol';
import { jsonFile, readJson, record, writeJson } from './json-store.ts';
import type { ModelCatalogService } from './model-catalog.ts';

const VALID_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh'];
const VALID_ACCESSORIES: readonly string[] = ['none', 'glasses', 'headphones', 'scarf', 'cap', 'badge'];
const LEGACY_KEYS = [
  'characterAndSystemPrompt',
  'provider',
  'roleType',
  'avatarConfig',
  'mandatoryMcpServers',
  'defaultAccessMode',
  'reasoningEffort',
] as const;

export const text = (v: unknown, max: number, required = false): v is string =>
  typeof v === 'string' && v.length <= max && (!required || !!v.trim()) && !v.includes('\0');
export const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
export const executorId = (v: unknown): v is AgentProfile['executor'] =>
  typeof v === 'string' && EXECUTOR_IDS.includes(v as AgentProfile['executor']);
const strings = (v: unknown, max: number, length: number): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((value) => text(value, length, true));

export function validAdvanced(value: unknown, executor: AgentProfile['executor']): value is AdvancedSettings {
  const v = record(value);
  const budget = record(v?.contextBudget);
  return !!v && !!budget && executorId(executor) &&
    typeof v.temperature === 'string' && ['strict', 'balanced', 'creative'].includes(v.temperature) &&
    integer(budget.maxInputChars, 1, 2_000_000) && integer(budget.maxOutputChars, 1, 2_000_000) &&
    typeof budget.overflow === 'string' && ['compact', 'trim', 'file'].includes(budget.overflow) && integer(v.retries, 0, 3) &&
    (v.timeoutMs === null || integer(v.timeoutMs, 1, 24 * 60 * 60_000)) &&
    strings(v.allowedPaths, 100, 4096) && strings(v.ignoredPaths, 100, 4096) &&
    strings(v.cliFlags, 20, 64) && v.cliFlags.every((flag) => ALLOWED_CLI_FLAGS[executor].includes(flag));
}

function validDraft(value: unknown): value is AgentProfileDraft {
  const a = record(value);
  const appearance = record(a?.appearance);
  return !!a && text(a.name, 120, true) && typeof a.role === 'string' && Object.hasOwn(ROLE_LABEL, a.role) &&
    (a.roleTitle === undefined || text(a.roleTitle, 120)) &&
    text(a.goal, 12_000) && text(a.backstory, 12_000) && text(a.expectedOutputFormat, 12_000) &&
    executorId(a.executor) &&
    typeof a.model === 'string' && (a.model === '' || isCustomModelId(a.model)) &&
    (a.effort === undefined || text(a.effort, 30, true)) &&
    (a.access === 'read' || a.access === 'write') && !!appearance && typeof appearance.outfit === 'string' &&
    /^#[0-9a-f]{6}$/i.test(appearance.outfit) &&
    typeof appearance.accessory === 'string' && VALID_ACCESSORIES.includes(appearance.accessory) &&
    Array.isArray(a.mcp) && a.mcp.every((id) => MCP_IDS.includes(id)) && new Set(a.mcp).size === a.mcp.length &&
    validAdvanced(a.advanced, a.executor) && (a.id === undefined || text(a.id, 100, true));
}

function assertValidDraftInput(input: unknown): asserts input is AgentProfileDraft {
  const raw = record(input);
  if (raw && raw.model !== undefined && (typeof raw.model !== 'string' || (raw.model !== '' && !isCustomModelId(raw.model)))) {
    throw new Error('Некорректный ID модели: ' + String(raw.model).slice(0, 60));
  }
  if (!validDraft(input)) {
    throw new Error('Некорректный профиль агента или недопустимый флаг CLI');
  }
}

export function validAgents(value: unknown): value is AgentProfile[] {
  return Array.isArray(value) && value.every((a) => {
    const data = record(a);
    return validDraft(a) && !!a.id && integer(data?.createdAt, 0, Number.MAX_SAFE_INTEGER) && integer(data?.updatedAt, 0, Number.MAX_SAFE_INTEGER);
  }) && new Set(value.map((a: AgentProfile) => a.id)).size === value.length;
}

const LEGACY_ROLE: Record<string, AgentRoleId> = {
  writer: 'writer', coder: 'coder', reviewer: 'critic', editor: 'editor', planner: 'architect', security: 'security', custom: 'custom',
};
const LEGACY_ACCESSORY: Record<string, Appearance['accessory']> = {
  glasses: 'glasses', crown: 'cap', beret: 'cap', notebook: 'badge', companion: 'badge', none: 'none',
};

function migrateLegacyItem(p: Record<string, unknown>, now: number, seen: Set<string>): AgentProfile {
  const rawExecutor = p.provider ?? p.executor;
  const executor: AgentProfile['executor'] = executorId(rawExecutor) ? rawExecutor : 'codex';
  const rawId = text(p.id, 100, true) ? p.id : undefined;
  const id = rawId && !seen.has(rawId) ? rawId : randomUUID();
  seen.add(id);

  const avatar = record(p.avatarConfig);
  const rawColor = avatar?.outfitColor ?? p.color;
  const outfit = typeof rawColor === 'string' && /^#[0-9a-f]{6}$/i.test(rawColor) ? rawColor : '#4f7b68';
  const rawAccessory = String(avatar?.accessory ?? 'none');
  const accessory: Appearance['accessory'] = Object.hasOwn(LEGACY_ACCESSORY, rawAccessory)
    ? LEGACY_ACCESSORY[rawAccessory]
    : VALID_ACCESSORIES.includes(rawAccessory)
      ? (rawAccessory as Appearance['accessory'])
      : 'none';

  const mcp = Array.isArray(p.mandatoryMcpServers)
    ? MCP_IDS.filter((m: McpId) => (p.mandatoryMcpServers as unknown[]).includes(m))
    : [...MCP_IDS];
  const effort = typeof p.reasoningEffort === 'string' && VALID_EFFORTS.includes(p.reasoningEffort)
    ? p.reasoningEffort
    : undefined;

  const rawName = typeof p.name === 'string' ? p.name.replaceAll('\0', '').trim().slice(0, 120) : '';
  const rawBackstory = typeof p.characterAndSystemPrompt === 'string'
    ? p.characterAndSystemPrompt.replaceAll('\0', '').slice(0, 12_000)
    : '';
  const rawModel = typeof p.model === 'string' ? p.model.trim().slice(0, 200) : '';
  const model = isCustomModelId(rawModel) ? rawModel : '';
  const roleKey = String(p.roleType ?? p.role ?? '');
  const role: AgentRoleId = Object.hasOwn(LEGACY_ROLE, roleKey) ? LEGACY_ROLE[roleKey] : 'custom';

  return {
    id,
    name: rawName || 'Сотрудник',
    role,
    goal: '',
    backstory: rawBackstory,
    expectedOutputFormat: '',
    executor,
    model,
    ...(effort ? { effort } : {}),
    access: p.defaultAccessMode === 'workspace-write' ? 'write' : 'read',
    appearance: { outfit, accessory },
    mcp,
    advanced: structuredClone(DEFAULT_ADVANCED),
    createdAt: integer(p.createdAt, 0, Number.MAX_SAFE_INTEGER) ? p.createdAt : now,
    updatedAt: now,
  };
}

/**
 * land.inc 1.3–1.4 kept «персоны» (provider, roleType, characterAndSystemPrompt…) in the same
 * agents.json. Turn them into 1.5 profiles instead of dropping them; undefined when the file is not that format.
 */
export function migrateLegacyAgents(value: unknown): AgentProfile[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const items = value.map(record);
  if (!items.every((item): item is Record<string, unknown> => !!item)) return undefined;
  const hasV15Shape = (item: Record<string, unknown>) =>
    Object.hasOwn(item, 'executor') && Object.hasOwn(item, 'advanced');
  const hasLegacyShape = (item: Record<string, unknown>) =>
    LEGACY_KEYS.some((key) => Object.hasOwn(item, key));
  if (items.some(hasV15Shape) || !items.some(hasLegacyShape)) return undefined;

  const now = Date.now();
  const seen = new Set<string>();
  return items.map((item) => migrateLegacyItem(item, now, seen));
}

export class AgentService {
  private agents: AgentProfile[];
  private catalog: ModelCatalogService;
  private file: string | null;
  constructor(catalog: ModelCatalogService, file: string | null = join(homedir(), '.land', 'agents.json')) {
    this.catalog = catalog;
    this.file = file;
    const legacy = file ? migrateLegacyAgents(jsonFile(file)) : undefined;
    if (file && legacy && validAgents(legacy)) {
      // Keep the 1.4 file as it was: writeJson's .bak holds only valid 1.5 data.
      copyFileSync(file, file + '.v1.4.bak');
      writeJson(file, legacy, validAgents);
      this.agents = legacy;
    } else this.agents = file ? readJson(file, validAgents) ?? [] : [];
  }

  list(): AgentProfile[] { return structuredClone(this.agents); }
  get(id: string): AgentProfile | undefined { return structuredClone(this.agents.find((agent) => agent.id === id)); }

  private validateModel(agent: AgentProfileDraft): void {
    if (agent.model === '') {
      if (agent.effort !== undefined && !VALID_EFFORTS.includes(agent.effort)) {
        throw new Error('Некорректный уровень рассуждений');
      }
      return;
    }
    if (!isCustomModelId(agent.model)) {
      throw new Error('Некорректный ID модели: ' + String(agent.model).slice(0, 60));
    }
    const model = this.catalog.get().models.find((entry) => entry.executor === agent.executor && entry.id === agent.model);
    if (!model) {
      // Custom model ID (e.g. a local proxy): allowed only as a plain identifier, with validated effort.
      if (agent.effort !== undefined && !VALID_EFFORTS.includes(agent.effort)) {
        throw new Error('Модель не поддерживает выбранный уровень рассуждений');
      }
      return;
    }
    if (agent.effort && !model.efforts?.includes(agent.effort)) {
      throw new Error('Модель не поддерживает выбранный уровень рассуждений');
    }
  }

  save(input: AgentProfileDraft): AgentProfile {
    assertValidDraftInput(input);
    this.validateModel(input);
    const existing = input.id && this.agents.find((agent) => agent.id === input.id);
    if (input.id && !existing) throw new Error('Агент не найден');
    const now = Date.now();
    const agent: AgentProfile = { ...structuredClone(input), name: input.name.trim(), id: input.id ?? randomUUID(),
      createdAt: existing ? existing.createdAt : now, updatedAt: now };
    this.replace(existing ? this.agents.map((item) => item.id === agent.id ? agent : item) : [...this.agents, agent]);
    return structuredClone(agent);
  }

  importProfile(raw: unknown): AgentProfile {
    const data = record(raw);
    if (!data) throw new Error('Некорректный профиль агента');
    const rawId = text(data.id, 100, true) ? data.id : undefined;
    const id = !rawId || this.agents.some((agent) => agent.id === rawId) ? randomUUID() : rawId;
    const draft: AgentProfileDraft = {
      name: data.name as string,
      role: data.role as AgentRoleId,
      ...(data.roleTitle !== undefined ? { roleTitle: data.roleTitle as string } : {}),
      goal: data.goal as string,
      backstory: data.backstory as string,
      expectedOutputFormat: data.expectedOutputFormat as string,
      executor: data.executor as AgentProfile['executor'],
      model: data.model as string,
      ...(data.effort !== undefined ? { effort: data.effort as string } : {}),
      access: data.access as AgentProfile['access'],
      appearance: data.appearance as Appearance,
      mcp: data.mcp as McpId[],
      advanced: data.advanced as AdvancedSettings,
    };
    assertValidDraftInput(draft);
    this.validateModel(draft);
    const now = Date.now();
    const agent: AgentProfile = {
      ...structuredClone(draft),
      id,
      name: draft.name.trim(),
      createdAt: now,
      updatedAt: now,
    };
    this.replace([...this.agents, agent]);
    return structuredClone(agent);
  }

  duplicate(id: string): AgentProfile {
    const agent = this.get(id);
    if (!agent) throw new Error('Агент не найден');
    return this.save({ ...agent, id: undefined, name: agent.name.slice(0, 110) + ' (копия)' });
  }

  delete(id: string): void {
    if (!this.agents.some((agent) => agent.id === id)) throw new Error('Агент не найден');
    this.replace(this.agents.filter((agent) => agent.id !== id));
  }

  replace(agents: AgentProfile[]): void {
    if (!validAgents(agents)) throw new Error('Некорректный список агентов');
    if (this.file) writeJson(this.file, agents, validAgents);
    this.agents = structuredClone(agents);
  }
}
