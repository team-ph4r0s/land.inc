import {
  ALLOWED_CLI_FLAGS,
  DEFAULT_ADVANCED,
  EXECUTOR_IDS,
  MCP_IDS,
  ROLE_LABEL,
  TEMPERATURE,
  TIMEOUT_CHOICES,
  isCustomModelId,
  type Access,
  type AdvancedSettings,
  type AgentProfile,
  type AgentProfileDraft,
  type AgentRoleId,
  type Appearance,
  type ClientMessage,
  type Executor,
  type McpId,
  type OverflowStrategy,
  type TemperaturePreset,
} from '@land/protocol';
import { icon } from './icons';
import { store } from './store';
import { modelSelect, showModal, showToast, type ModalAction } from './ui-kit';
import { downloadBlob, esc, providerLabel, randomId } from './utils';

export const ROLE_TEMPLATES: Record<
  AgentRoleId,
  { name: string; goal: string; backstory: string; expectedOutputFormat: string; roleTitle?: string }
> = {
  writer: {
    name: 'Писатель',
    goal: 'Создавать увлекательные, логичные и глубокие тексты и повествования.',
    backstory: 'Опытный литератор и публицист с богатым словарным запасом и ясным стилем.',
    expectedOutputFormat: 'Готовая глава или статья в Markdown с подзаголовками и цитатами.',
  },
  critic: {
    name: 'Критик',
    goal: 'Проверять логику, факты, непротиворечивость и соблюдение требований.',
    backstory: 'Внимательный рецензент, который находит сюжетные дыры и скрытые дефекты.',
    expectedOutputFormat: 'Аналитический отчёт с перечнем замечаний и вердиктом APPROVED или NEEDS_REVISION.',
  },
  editor: {
    name: 'Редактор',
    goal: 'Доводить черновики до высокого качества, исправлять стиль и форматирование.',
    backstory: 'Опытный редактор с многолетней практикой подготовки рукописей к публикации.',
    expectedOutputFormat: 'Вычитанный финальный текст в чистом Markdown.',
  },
  architect: {
    name: 'Архитектор',
    goal: 'Проектировать архитектуру решений, контракты API и структуры данных.',
    backstory: 'Системный архитектор, сторонник модульности, простоты и строгих контрактов.',
    expectedOutputFormat: 'Спецификация со схемами Mermaid и интерфейсами TypeScript.',
  },
  coder: {
    name: 'Кодер',
    goal: 'Писать чистый, типизированный и проверенный код без временных заглушек.',
    backstory: 'Опытный разработчик, соблюдающий строгую типизацию и покрывающий логику тестами.',
    expectedOutputFormat: 'Готовые файлы с кодом и тестами без пропусков.',
  },
  security: {
    name: 'Безопасник',
    goal: 'Искать уязвимости, проверять границы доступа, валидацию и безопасность команд.',
    backstory: 'Специалист по информационной безопасности и анализу защищённости приложений.',
    expectedOutputFormat: 'Отчёт об аудите безопасности с приоритетами и мерами устранения рисков.',
  },
  custom: {
    name: 'Специалист',
    goal: 'Выполнение специализированных проектных задач.',
    backstory: 'Эксперт в предметной области с прикладным опытом.',
    expectedOutputFormat: 'Структурированный отчёт о результатах работы.',
  },
};

const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_NAME_LEN = 120;
const MAX_TEXT_LEN = 12_000;
const MAX_EFFORT_LEN = 30;
const MAX_BUDGET_CHARS = 2_000_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;
const MAX_PATHS = 100;
const MAX_PATH_LEN = 4096;
const MAX_FLAGS = 20;
const DEFAULT_EXECUTOR: Executor = 'codex';
const DEFAULT_OUTFIT_COLOR = '#1d6346';
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

const PALETTE: readonly { hex: string; label: string; cls: string }[] = [
  { hex: '#a34e2c', label: 'Терракотовый', cls: 'swatch-terracotta' },
  { hex: '#1d6346', label: 'Изумрудный', cls: 'swatch-emerald' },
  { hex: '#35508c', label: 'Индиго', cls: 'swatch-indigo' },
  { hex: '#a36a14', label: 'Янтарный', cls: 'swatch-amber' },
  { hex: '#a62626', label: 'Багровый', cls: 'swatch-crimson' },
  { hex: '#1d5478', label: 'Синий', cls: 'swatch-navy' },
  { hex: '#2a5c6b', label: 'Морской', cls: 'swatch-teal' },
  { hex: '#5a4585', label: 'Фиолетовый', cls: 'swatch-violet' },
  { hex: '#4a5550', label: 'Графитовый', cls: 'swatch-slate' },
  { hex: '#4f7a58', label: 'Оливковый', cls: 'swatch-olive' },
];

const ACCESSORIES: readonly { id: Appearance['accessory']; label: string }[] = [
  { id: 'none', label: 'Нет' },
  { id: 'glasses', label: 'Очки' },
  { id: 'headphones', label: 'Наушники' },
  { id: 'scarf', label: 'Шарф' },
  { id: 'cap', label: 'Кепка' },
  { id: 'badge', label: 'Бейдж' },
];

const MCP_LIST: readonly { id: McpId; label: string; note: string }[] = [
  { id: 'markitdown', label: 'MarkItDown', note: 'Конвертация документов в чистый Markdown' },
  { id: 'context-budget', label: 'Context Budget', note: 'Контроль объёма контекста' },
  { id: 'strategic-compact', label: 'Strategic Compact', note: 'Сжатие длинной истории работы' },
  { id: 'agentic-shield', label: 'Agentic Shield', note: 'Проверка потенциально опасных команд' },
];

const VALID_EXECUTORS: ReadonlySet<string> = new Set(EXECUTOR_IDS);
const VALID_ACCESSORIES: ReadonlySet<string> = new Set(ACCESSORIES.map((a) => a.id));
const VALID_TEMPERATURES: ReadonlySet<string> = new Set(['strict', 'balanced', 'creative']);
const VALID_OVERFLOWS: ReadonlySet<string> = new Set(['compact', 'trim', 'file']);
const VALID_MCP_IDS: ReadonlySet<string> = new Set(MCP_IDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExecutor(value: unknown): value is Executor {
  return typeof value === 'string' && VALID_EXECUTORS.has(value);
}

function isRoleId(value: unknown): value is AgentRoleId {
  return typeof value === 'string' && Object.hasOwn(ROLE_LABEL, value);
}

function isMcpId(value: unknown): value is McpId {
  return typeof value === 'string' && VALID_MCP_IDS.has(value);
}

function isSafeText(value: unknown, max: number, required = false): value is string {
  return typeof value === 'string' && value.length <= max && (!required || value.trim().length > 0) && !value.includes('\0');
}

function isValidInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function safeHexColor(value: unknown): string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value) ? value.toLowerCase() : DEFAULT_OUTFIT_COLOR;
}

function parsePathList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function filterAllowedFlags(flags: readonly string[], executor: Executor): string[] {
  const allowed = ALLOWED_CLI_FLAGS[executor] ?? [];
  const allowedSet = new Set(allowed);
  return [...new Set(flags.filter((flag) => allowedSet.has(flag)))];
}

function defaultModelForExecutor(executor: Executor): string {
  const found = store.catalog.models.find((m) => m.executor === executor);
  return found?.id ?? '';
}

function minutesWord(n: number): string {
  const abs = Math.abs(n);
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 14) return 'минут';
  const mod10 = abs % 10;
  if (mod10 === 1) return 'минута';
  if (mod10 >= 2 && mod10 <= 4) return 'минуты';
  return 'минут';
}

function timeoutLabel(ms: number | null): string {
  if (ms === null) return 'Без лимита';
  const minutes = Math.round(ms / 60_000);
  return `${minutes} ${minutesWord(minutes)}`;
}

function exportFilename(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[\u0000-\u001F\u007F<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return `${cleaned || 'agent-profile'}.json`;
}

function validateBudgetField(raw: string, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BUDGET_CHARS) {
    return {
      ok: false,
      error: `Поле «${label}» должно быть целым числом от 1 до ${MAX_BUDGET_CHARS.toLocaleString('ru-RU')}.`,
    };
  }
  return { ok: true, value: parsed };
}

function parseStringArray(
  raw: unknown,
  label: string,
  maxItems: number,
  maxItemLen: number,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return { ok: false, error: `Поле «${label}» должно быть списком (не более ${maxItems} элементов).` };
  }
  const items: string[] = [];
  for (const item of raw) {
    if (!isSafeText(item, maxItemLen, true)) {
      return { ok: false, error: `Поле «${label}» содержит некорректное значение.` };
    }
    items.push(item.trim());
  }
  return { ok: true, value: items };
}

function safeIntAttr(value: unknown, fallback: number, min: number, max: number): string {
  const num = typeof value === 'number' ? value : Number(value);
  const rounded = Number.isFinite(num) ? Math.round(num) : fallback;
  const clamped = Math.min(max, Math.max(min, rounded));
  return esc(String(clamped));
}

function parseImportedAdvanced(
  raw: unknown,
  executor: Executor,
): { ok: true; value: AdvancedSettings } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: structuredClone(DEFAULT_ADVANCED) };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: 'Раздел дополнительных настроек должен быть объектом.' };
  }

  const temperature = raw.temperature ?? DEFAULT_ADVANCED.temperature;
  if (typeof temperature !== 'string' || !VALID_TEMPERATURES.has(temperature)) {
    return { ok: false, error: 'Некорректное значение температуры рассуждений.' };
  }

  const retries = raw.retries ?? DEFAULT_ADVANCED.retries;
  if (!isValidInt(retries, 0, 3)) {
    return { ok: false, error: 'Количество автоповторов должно быть целым числом от 0 до 3.' };
  }

  const timeoutMs = raw.timeoutMs === undefined ? DEFAULT_ADVANCED.timeoutMs : raw.timeoutMs;
  if (timeoutMs !== null && !isValidInt(timeoutMs, 1, MAX_TIMEOUT_MS)) {
    return { ok: false, error: 'Некорректное значение тайм-аута шага.' };
  }

  const rawBudget = raw.contextBudget;
  let contextBudget = { ...DEFAULT_ADVANCED.contextBudget };
  if (rawBudget !== undefined) {
    if (!isRecord(rawBudget)) {
      return { ok: false, error: 'Бюджет контекста должен быть объектом.' };
    }
    const maxInputChars = rawBudget.maxInputChars ?? DEFAULT_ADVANCED.contextBudget.maxInputChars;
    const maxOutputChars = rawBudget.maxOutputChars ?? DEFAULT_ADVANCED.contextBudget.maxOutputChars;
    const overflow = rawBudget.overflow ?? DEFAULT_ADVANCED.contextBudget.overflow;
    if (!isValidInt(maxInputChars, 1, MAX_BUDGET_CHARS) || !isValidInt(maxOutputChars, 1, MAX_BUDGET_CHARS)) {
      return { ok: false, error: 'Лимиты бюджета контекста должны быть целыми числами от 1 до 2 000 000.' };
    }
    if (typeof overflow !== 'string' || !VALID_OVERFLOWS.has(overflow)) {
      return { ok: false, error: 'Некорректная стратегия переполнения контекста.' };
    }
    contextBudget = { maxInputChars, maxOutputChars, overflow: overflow as OverflowStrategy };
  }

  const allowedRes = parseStringArray(raw.allowedPaths, 'Разрешённые пути', MAX_PATHS, MAX_PATH_LEN);
  if (!allowedRes.ok) return allowedRes;

  const ignoredRes = parseStringArray(raw.ignoredPaths, 'Игнорируемые пути', MAX_PATHS, MAX_PATH_LEN);
  if (!ignoredRes.ok) return ignoredRes;

  const flagsRes = parseStringArray(raw.cliFlags, 'Флаги командной строки', MAX_FLAGS, 64);
  if (!flagsRes.ok) return flagsRes;

  const allowedFlags = new Set(ALLOWED_CLI_FLAGS[executor] ?? []);
  const invalidFlag = flagsRes.value.find((flag) => !allowedFlags.has(flag));
  if (invalidFlag) {
    return {
      ok: false,
      error: `Флаг «${invalidFlag}» не разрешён для провайдера ${providerLabel(executor)}.`,
    };
  }

  return {
    ok: true,
    value: {
      temperature: temperature as TemperaturePreset,
      contextBudget,
      retries: retries as 0 | 1 | 2 | 3,
      timeoutMs,
      allowedPaths: allowedRes.value,
      ignoredPaths: ignoredRes.value,
      cliFlags: [...new Set(flagsRes.value)],
    },
  };
}

/** Strictly validate and normalize an imported JSON agent profile draft. */
export function parseAgentDraftImport(
  parsed: unknown,
): { ok: true; draft: AgentProfileDraft } | { ok: false; error: string } {
  if (!isRecord(parsed)) {
    return { ok: false, error: 'Ожидается JSON-объект с профилем сотрудника.' };
  }

  if (!isSafeText(parsed.name, MAX_NAME_LEN, true)) {
    return { ok: false, error: 'В файле не указано корректное имя сотрудника.' };
  }

  if (!isRoleId(parsed.role)) {
    return { ok: false, error: 'В файле указана неизвестная роль сотрудника.' };
  }

  if (parsed.roleTitle !== undefined && !isSafeText(parsed.roleTitle, MAX_NAME_LEN)) {
    return { ok: false, error: 'Некорректное название пользовательской роли.' };
  }

  const goal = parsed.goal ?? '';
  const backstory = parsed.backstory ?? '';
  const expectedOutputFormat = parsed.expectedOutputFormat ?? '';
  if (
    !isSafeText(goal, MAX_TEXT_LEN) ||
    !isSafeText(backstory, MAX_TEXT_LEN) ||
    !isSafeText(expectedOutputFormat, MAX_TEXT_LEN)
  ) {
    return { ok: false, error: 'Текстовые поля профиля некорректны или превышают допустимый размер.' };
  }

  if (!isExecutor(parsed.executor)) {
    return { ok: false, error: 'В файле указан неподдерживаемый провайдер.' };
  }

  const model = parsed.model ?? '';
  if (typeof model !== 'string' || (model !== '' && !isCustomModelId(model))) {
    return { ok: false, error: 'В файле указан некорректный идентификатор модели.' };
  }

  let effort: string | undefined;
  if (parsed.effort !== undefined && parsed.effort !== '') {
    if (!isSafeText(parsed.effort, MAX_EFFORT_LEN, true)) {
      return { ok: false, error: 'Некорректный уровень рассуждений.' };
    }
    effort = parsed.effort.trim();
  }

  if (parsed.access !== 'read' && parsed.access !== 'write') {
    return { ok: false, error: 'В файле указан некорректный режим доступа.' };
  }

  const rawAppearance = parsed.appearance;
  let appearance: Appearance = { outfit: DEFAULT_OUTFIT_COLOR, accessory: 'none' };
  if (rawAppearance !== undefined) {
    if (!isRecord(rawAppearance)) {
      return { ok: false, error: 'Настройки внешности должны быть объектом.' };
    }
    if (typeof rawAppearance.outfit !== 'string' || !HEX_COLOR_RE.test(rawAppearance.outfit)) {
      return { ok: false, error: 'Цвет одежды должен быть в формате #RRGGBB.' };
    }
    if (typeof rawAppearance.accessory !== 'string' || !VALID_ACCESSORIES.has(rawAppearance.accessory)) {
      return { ok: false, error: 'В файле указан неизвестный аксессуар.' };
    }
    appearance = {
      outfit: rawAppearance.outfit.toLowerCase(),
      accessory: rawAppearance.accessory as Appearance['accessory'],
    };
  }

  const rawMcp = parsed.mcp ?? [];
  if (!Array.isArray(rawMcp) || !rawMcp.every(isMcpId)) {
    return { ok: false, error: 'Список инструментов MCP содержит неизвестные значения.' };
  }

  const advRes = parseImportedAdvanced(parsed.advanced, parsed.executor);
  if (!advRes.ok) return advRes;

  return {
    ok: true,
    draft: {
      name: parsed.name.trim(),
      role: parsed.role,
      roleTitle: parsed.role === 'custom' && typeof parsed.roleTitle === 'string' ? parsed.roleTitle.trim() : undefined,
      goal,
      backstory,
      expectedOutputFormat,
      executor: parsed.executor,
      model,
      effort,
      access: parsed.access,
      appearance,
      mcp: [...new Set(rawMcp)],
      advanced: advRes.value,
    },
  };
}

function parseImportedDraft(
  rawText: string,
): { ok: true; draft: AgentProfileDraft } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Файл пуст.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'Файл не является корректным JSON.' };
  }

  return parseAgentDraftImport(parsed);
}

function buildAvatarSvg(outfitColor: string, accessory: Appearance['accessory'], executor: Executor): string {
  const safeOutfit = safeHexColor(outfitColor);
  const isFloating = executor === 'antigravity';

  let accSvg = '';
  if (accessory === 'glasses') {
    accSvg =
      '<circle cx="31" cy="27" r="4" fill="none" stroke="#222" stroke-width="1.5"/>' +
      '<circle cx="41" cy="27" r="4" fill="none" stroke="#222" stroke-width="1.5"/>' +
      '<line x1="35" y1="27" x2="37" y2="27" stroke="#222" stroke-width="1.5"/>';
  } else if (accessory === 'headphones') {
    accSvg =
      '<path d="M 23 27 A 13 13 0 0 1 49 27" fill="none" stroke="#222" stroke-width="2.5"/>' +
      '<rect x="21" y="24" width="4" height="8" rx="2" fill="#35508c"/>' +
      '<rect x="47" y="24" width="4" height="8" rx="2" fill="#35508c"/>';
  } else if (accessory === 'scarf') {
    accSvg = '<path d="M 26 38 Q 36 43 46 38" fill="none" stroke="#a36a14" stroke-width="5" stroke-linecap="round"/>';
  } else if (accessory === 'cap') {
    accSvg =
      '<path d="M 25 18 Q 36 12 47 18" fill="#374151"/>' +
      '<rect x="30" y="16" width="18" height="3" rx="1.5" fill="#374151"/>';
  } else if (accessory === 'badge') {
    accSvg =
      '<rect x="39" y="44" width="6" height="8" rx="1" fill="#fff" stroke="#666" stroke-width="0.8"/>' +
      '<rect x="40" y="46" width="4" height="2" fill="#35508c"/>';
  }

  const shadowY = isFloating ? 70 : 66;
  const bodyY = isFloating ? 38 : 42;
  const headY = isFloating ? 24 : 28;
  const glow = isFloating ? '<ellipse cx="36" cy="56" rx="6" ry="2.5" fill="#35508c" opacity="0.35" />' : '';

  return (
    `<svg class="preview-character-canvas" viewBox="0 0 72 80" role="img" aria-label="Предпросмотр сотрудника (${esc(providerLabel(executor))})">` +
    `<ellipse cx="36" cy="${shadowY}" rx="${isFloating ? 10 : 14}" ry="4" fill="#000000" opacity="0.18" />` +
    glow +
    `<rect x="31" y="${bodyY + 12}" width="4" height="10" rx="2" fill="#2f3542" />` +
    `<rect x="37" y="${bodyY + 12}" width="4" height="10" rx="2" fill="#2f3542" />` +
    `<rect x="27" y="${bodyY}" width="18" height="14" rx="4" fill="${esc(safeOutfit)}" />` +
    `<circle cx="36" cy="${headY}" r="11" fill="#f1c27d" />` +
    `<circle cx="32" cy="${headY}" r="1.5" fill="#1f2430" />` +
    `<circle cx="40" cy="${headY}" r="1.5" fill="#1f2430" />` +
    accSvg +
    '</svg>'
  );
}

function setSegmentSelection(container: HTMLElement, name: string, activeValue: string): void {
  container.querySelectorAll<HTMLButtonElement>(`.seg[data-name="${name}"] button`).forEach((btn) => {
    const selected = btn.dataset.value === activeValue;
    btn.classList.toggle('on', selected);
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });
}

/** Open the Agent Constructor modal using a native <dialog>. */
export function openAgentConstructor(options: {
  profile?: AgentProfile;
  send: (msg: ClientMessage) => boolean;
  onSave?: (agent: AgentProfileDraft) => void;
}): void {
  const { profile, send, onSave } = options;
  const isEditing = !!profile;

  let currentExecutor: Executor = profile && isExecutor(profile.executor) ? profile.executor : DEFAULT_EXECUTOR;
  let currentModel: string = profile?.model ?? defaultModelForExecutor(currentExecutor);
  let currentEffort: string = profile?.effort ?? '';
  let currentRole: AgentRoleId = profile?.role ?? 'coder';
  let currentAccess: Access = profile?.access ?? 'write';
  let outfitColor: string = safeHexColor(profile?.appearance?.outfit);
  let currentAccessory: Appearance['accessory'] =
    profile?.appearance?.accessory && VALID_ACCESSORIES.has(profile.appearance.accessory)
      ? profile.appearance.accessory
      : 'glasses';
  const selectedMcp = new Set<McpId>(profile?.mcp ?? MCP_IDS);
  let currentAdvanced: AdvancedSettings = profile?.advanced
    ? {
        ...structuredClone(profile.advanced),
        cliFlags: filterAllowedFlags(profile.advanced.cliFlags, currentExecutor),
      }
    : structuredClone(DEFAULT_ADVANCED);

  const container = document.createElement('div');
  container.className = 'agent-constructor-form';

  container.innerHTML = `
    <div class="chips-row" role="group" aria-label="Шаблоны роли и перенос профиля">
      <span class="note">Шаблоны роли:</span>
      ${(Object.keys(ROLE_TEMPLATES) as AgentRoleId[])
        .map((roleId) => {
          const isOn = roleId === currentRole;
          return `<button type="button" class="role-chip ${isOn ? 'on' : ''}" data-template="${esc(roleId)}" aria-pressed="${isOn ? 'true' : 'false'}">${esc(ROLE_LABEL[roleId])}</button>`;
        })
        .join('')}
      <button type="button" class="btn btn-sm" data-action="import-json">${icon('upload', 14)}<span>Импорт JSON</span></button>
      <button type="button" class="btn btn-sm" data-action="export-json">${icon('download', 14)}<span>Экспорт JSON</span></button>
      <input type="file" data-role="import-file" accept=".json,application/json" hidden />
    </div>

    <div class="constructor-grid">
      <div class="constructor-col">
        <label class="constructor-field">
          <span>Имя сотрудника</span>
          <input type="text" name="name" maxlength="${MAX_NAME_LEN}" value="${esc(profile?.name ?? ROLE_TEMPLATES.coder.name)}" placeholder="Например: Архитектор кода" required />
        </label>

        <label class="constructor-field">
          <span>Роль</span>
          <select name="role">
            ${(Object.keys(ROLE_LABEL) as AgentRoleId[])
              .map(
                (roleId) =>
                  `<option value="${esc(roleId)}" ${roleId === currentRole ? 'selected' : ''}>${esc(ROLE_LABEL[roleId])}</option>`,
              )
              .join('')}
          </select>
        </label>

        <label class="constructor-field" id="role-title-row" ${currentRole === 'custom' ? '' : 'hidden'}>
          <span>Название своей роли</span>
          <input type="text" name="roleTitle" maxlength="${MAX_NAME_LEN}" value="${esc(profile?.roleTitle ?? '')}" placeholder="Например: Специалист по базам данных" />
        </label>

        <label class="constructor-field">
          <span>Цель</span>
          <textarea name="goal" rows="2" maxlength="${MAX_TEXT_LEN}" placeholder="Главная задача сотрудника">${esc(profile?.goal ?? ROLE_TEMPLATES.coder.goal)}</textarea>
        </label>

        <label class="constructor-field">
          <span>Характер и опыт</span>
          <textarea name="backstory" rows="3" maxlength="${MAX_TEXT_LEN}" placeholder="Стиль работы, сильные стороны и специализация">${esc(profile?.backstory ?? ROLE_TEMPLATES.coder.backstory)}</textarea>
        </label>

        <label class="constructor-field">
          <span>Формат результата</span>
          <textarea name="expectedOutputFormat" rows="2" maxlength="${MAX_TEXT_LEN}" placeholder="В каком виде сдавать результат">${esc(profile?.expectedOutputFormat ?? ROLE_TEMPLATES.coder.expectedOutputFormat)}</textarea>
        </label>
      </div>

      <div class="constructor-col">
        <label class="constructor-field">
          <span>Провайдер</span>
          <select name="executor" aria-label="Провайдер">
            ${EXECUTOR_IDS.map(
              (ex) => `<option value="${esc(ex)}" ${ex === currentExecutor ? 'selected' : ''}>${esc(providerLabel(ex))}</option>`,
            ).join('')}
          </select>
        </label>

        <div class="constructor-field">
          <span>Модель и уровень рассуждений</span>
          <div id="constructor-model-select"></div>
        </div>

        <div class="constructor-field">
          <span>Режим доступа</span>
          <div class="seg" data-name="access" role="group" aria-label="Режим доступа">
            <button type="button" data-value="read" class="${currentAccess === 'read' ? 'on' : ''}" aria-pressed="${currentAccess === 'read' ? 'true' : 'false'}">Только чтение</button>
            <button type="button" data-value="write" class="${currentAccess === 'write' ? 'on' : ''}" aria-pressed="${currentAccess === 'write' ? 'true' : 'false'}">Может править</button>
          </div>
        </div>

        <div class="constructor-field">
          <span>Внешность и аксессуар</span>
          <div class="appearance-box">
            <div class="preview-character-box" id="avatar-preview-box"></div>
            <div class="constructor-col">
              <span class="note">Цвет одежды:</span>
              <div class="palette-row" role="group" aria-label="Цвет одежды">
                ${PALETTE.map((p) => {
                  const isOn = p.hex.toLowerCase() === outfitColor.toLowerCase();
                  return `<button type="button" class="swatch-btn palette-swatch ${p.cls} ${isOn ? 'on' : ''}" data-hex="${esc(p.hex)}" aria-pressed="${isOn ? 'true' : 'false'}" aria-label="${esc(p.label)}" title="${esc(p.label)}"></button>`;
                }).join('')}
              </div>
              <span class="note">Аксессуар:</span>
              <div class="accessory-grid" role="group" aria-label="Аксессуар">
                ${ACCESSORIES.map((a) => {
                  const isOn = a.id === currentAccessory;
                  return `<button type="button" class="accessory-btn ${isOn ? 'on' : ''}" data-acc="${esc(a.id)}" aria-pressed="${isOn ? 'true' : 'false'}">${esc(a.label)}</button>`;
                }).join('')}
              </div>
            </div>
          </div>
        </div>

        <div class="constructor-field">
          <span>Подключённые инструменты MCP</span>
          <div class="mcp-checks-grid">
            ${MCP_LIST.map(
              (m) =>
                `<label class="mcp-check-item" title="${esc(m.note)}">
                  <input type="checkbox" data-mcp="${esc(m.id)}" ${selectedMcp.has(m.id) ? 'checked' : ''} />
                  <span>${esc(m.label)}</span>
                </label>`,
            ).join('')}
          </div>
        </div>
      </div>
    </div>

    <details class="advanced-details">
      <summary>${icon('sliders', 14)} <span>Тонкие настройки работы</span></summary>
      <div class="advanced-body">
        <div class="constructor-grid">
          <div class="constructor-col">
            <div class="constructor-field">
              <span>Температура рассуждений</span>
              <div class="seg" data-name="temperature" role="group" aria-label="Температура рассуждений">
                <button type="button" data-value="strict" class="${currentAdvanced.temperature === 'strict' ? 'on' : ''}" aria-pressed="${currentAdvanced.temperature === 'strict' ? 'true' : 'false'}">Строгая (${TEMPERATURE.strict})</button>
                <button type="button" data-value="balanced" class="${currentAdvanced.temperature === 'balanced' ? 'on' : ''}" aria-pressed="${currentAdvanced.temperature === 'balanced' ? 'true' : 'false'}">Сбалансированная (${TEMPERATURE.balanced})</button>
                <button type="button" data-value="creative" class="${currentAdvanced.temperature === 'creative' ? 'on' : ''}" aria-pressed="${currentAdvanced.temperature === 'creative' ? 'true' : 'false'}">Свободная (${TEMPERATURE.creative})</button>
              </div>
            </div>

            <div class="constructor-field">
              <span>Автоповторы при сбоях</span>
              <div class="seg" data-name="retries" role="group" aria-label="Автоповторы при сбоях">
                ${([0, 1, 2, 3] as const)
                  .map((n) => {
                    const isOn = currentAdvanced.retries === n;
                    return `<button type="button" data-value="${n}" class="${isOn ? 'on' : ''}" aria-pressed="${isOn ? 'true' : 'false'}">${n}</button>`;
                  })
                  .join('')}
              </div>
            </div>

            <label class="constructor-field">
              <span>Тайм-аут шага</span>
              <select name="timeout">
                ${TIMEOUT_CHOICES.map((ms) => {
                  const val = ms === null ? 'null' : String(ms);
                  const selected = currentAdvanced.timeoutMs === ms;
                  return `<option value="${val}" ${selected ? 'selected' : ''}>${esc(timeoutLabel(ms))}</option>`;
                }).join('')}
              </select>
            </label>
          </div>

          <div class="constructor-col">
            <div class="constructor-field">
              <span>Бюджет контекста (символов)</span>
              <div class="budget-row">
                <input type="number" name="maxInputChars" min="1" max="${MAX_BUDGET_CHARS}" step="1" value="${safeIntAttr(currentAdvanced.contextBudget.maxInputChars, DEFAULT_ADVANCED.contextBudget.maxInputChars, 1, MAX_BUDGET_CHARS)}" aria-label="Максимум символов на входе" placeholder="Вход" />
                <input type="number" name="maxOutputChars" min="1" max="${MAX_BUDGET_CHARS}" step="1" value="${safeIntAttr(currentAdvanced.contextBudget.maxOutputChars, DEFAULT_ADVANCED.contextBudget.maxOutputChars, 1, MAX_BUDGET_CHARS)}" aria-label="Максимум символов на выходе" placeholder="Выход" />
              </div>
            </div>

            <label class="constructor-field">
              <span>Стратегия переполнения контекста</span>
              <select name="overflow">
                <option value="compact" ${currentAdvanced.contextBudget.overflow === 'compact' ? 'selected' : ''}>Сжатие истории</option>
                <option value="trim" ${currentAdvanced.contextBudget.overflow === 'trim' ? 'selected' : ''}>Обрезка старых записей</option>
                <option value="file" ${currentAdvanced.contextBudget.overflow === 'file' ? 'selected' : ''}>Вынос в файл</option>
              </select>
            </label>

            <label class="constructor-field">
              <span>Разрешённые пути (через запятую)</span>
              <input type="text" name="allowedPaths" value="${esc(currentAdvanced.allowedPaths.join(', '))}" placeholder="src/, docs/" />
            </label>

            <label class="constructor-field">
              <span>Игнорируемые пути (через запятую)</span>
              <input type="text" name="ignoredPaths" value="${esc(currentAdvanced.ignoredPaths.join(', '))}" placeholder=".git/, node_modules/" />
            </label>

            <div class="constructor-field" id="cli-flags-group">
              <span id="cli-flags-label">Флаги командной строки (${esc(providerLabel(currentExecutor))})</span>
              <div id="cli-flags-list" class="chips-row"></div>
            </div>
          </div>
        </div>
      </div>
    </details>
  `;

  const nameInput = container.querySelector<HTMLInputElement>('input[name="name"]')!;
  const roleSelect = container.querySelector<HTMLSelectElement>('select[name="role"]')!;
  const roleTitleRow = container.querySelector<HTMLElement>('#role-title-row')!;
  const roleTitleInput = container.querySelector<HTMLInputElement>('input[name="roleTitle"]')!;
  const goalInput = container.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')!;
  const backstoryInput = container.querySelector<HTMLTextAreaElement>('textarea[name="backstory"]')!;
  const expectedOutputInput = container.querySelector<HTMLTextAreaElement>('textarea[name="expectedOutputFormat"]')!;
  const executorSelect = container.querySelector<HTMLSelectElement>('select[name="executor"]')!;
  const modelSelectMount = container.querySelector<HTMLElement>('#constructor-model-select')!;
  const avatarBox = container.querySelector<HTMLElement>('#avatar-preview-box')!;
  const timeoutSelect = container.querySelector<HTMLSelectElement>('select[name="timeout"]')!;
  const maxInputField = container.querySelector<HTMLInputElement>('input[name="maxInputChars"]')!;
  const maxOutputField = container.querySelector<HTMLInputElement>('input[name="maxOutputChars"]')!;
  const overflowSelect = container.querySelector<HTMLSelectElement>('select[name="overflow"]')!;
  const allowedPathsInput = container.querySelector<HTMLInputElement>('input[name="allowedPaths"]')!;
  const ignoredPathsInput = container.querySelector<HTMLInputElement>('input[name="ignoredPaths"]')!;
  const cliFlagsLabel = container.querySelector<HTMLElement>('#cli-flags-label')!;
  const cliFlagsList = container.querySelector<HTMLElement>('#cli-flags-list')!;
  const importBtn = container.querySelector<HTMLButtonElement>('[data-action="import-json"]')!;
  const exportBtn = container.querySelector<HTMLButtonElement>('[data-action="export-json"]')!;
  const importFileInput = container.querySelector<HTMLInputElement>('[data-role="import-file"]')!;

  function renderAvatarPreview(): void {
    avatarBox.innerHTML = buildAvatarSvg(outfitColor, currentAccessory, currentExecutor);
  }

  function updateSwatches(): void {
    container.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((swatch) => {
      const selected = (swatch.dataset.hex ?? '').toLowerCase() === outfitColor.toLowerCase();
      swatch.classList.toggle('on', selected);
      swatch.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
  }

  function updateAccessories(): void {
    container.querySelectorAll<HTMLButtonElement>('.accessory-btn').forEach((btn) => {
      const selected = btn.dataset.acc === currentAccessory;
      btn.classList.toggle('on', selected);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
  }

  function updateRoleChips(): void {
    container.querySelectorAll<HTMLButtonElement>('.role-chip').forEach((chip) => {
      const selected = chip.dataset.template === currentRole;
      chip.classList.toggle('on', selected);
      chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
  }

  function updateCliFlags(): void {
    cliFlagsLabel.textContent = `Флаги командной строки (${providerLabel(currentExecutor)})`;
    const allowed = ALLOWED_CLI_FLAGS[currentExecutor] ?? [];
    currentAdvanced = {
      ...currentAdvanced,
      cliFlags: filterAllowedFlags(currentAdvanced.cliFlags, currentExecutor),
    };

    if (allowed.length === 0) {
      cliFlagsList.innerHTML = '<span class="note">Для этого провайдера дополнительные флаги не предусмотрены.</span>';
      return;
    }

    cliFlagsList.innerHTML = allowed
      .map((flag) => {
        const isChecked = currentAdvanced.cliFlags.includes(flag);
        return `<label class="chip-flag">
          <input type="checkbox" data-flag="${esc(flag)}" ${isChecked ? 'checked' : ''} />
          <code>${esc(flag)}</code>
        </label>`;
      })
      .join('');

    cliFlagsList.querySelectorAll<HTMLInputElement>('input[data-flag]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const flag = chk.dataset.flag;
        if (!flag) return;
        const nextFlags = chk.checked
          ? [...new Set([...currentAdvanced.cliFlags, flag])]
          : currentAdvanced.cliFlags.filter((item) => item !== flag);
        currentAdvanced = {
          ...currentAdvanced,
          cliFlags: filterAllowedFlags(nextFlags, currentExecutor),
        };
      });
    });
  }

  const modelCtrl = modelSelect({
    container: modelSelectMount,
    send,
    initialExecutor: currentExecutor,
    initialModel: currentModel,
    initialEffort: currentEffort,
    showUnified: true,
    showEffort: true,
    onChange: (val) => {
      currentExecutor = val.executor;
      currentModel = val.model;
      currentEffort = val.effort ?? '';
      if (executorSelect.value !== currentExecutor) {
        executorSelect.value = currentExecutor;
      }
      updateCliFlags();
      renderAvatarPreview();
    },
    onExecutorChange: (ex) => {
      currentExecutor = ex;
      executorSelect.value = ex;
      updateCliFlags();
      renderAvatarPreview();
    },
  });

  function collectDraft(includeId: boolean): { ok: true; draft: AgentProfileDraft } | { ok: false; error: string; focus?: HTMLElement } {
    const name = nameInput.value.trim();
    if (!name) {
      return { ok: false, error: 'Укажите имя сотрудника.', focus: nameInput };
    }
    if (name.length > MAX_NAME_LEN) {
      return { ok: false, error: `Имя сотрудника не должно превышать ${MAX_NAME_LEN} символов.`, focus: nameInput };
    }

    const latestModel = modelCtrl.getValue();
    const executor = isExecutor(latestModel.executor) ? latestModel.executor : currentExecutor;
    const model = latestModel.model.trim();
    if (model !== '' && !isCustomModelId(model)) {
      return {
        ok: false,
        error: 'Некорректный идентификатор модели. Допустимы латиница, цифры и символы . _ - : / @ [ ].',
      };
    }

    const maxInputRes = validateBudgetField(maxInputField.value, 'Вход (макс)');
    if (!maxInputRes.ok) {
      return { ok: false, error: maxInputRes.error, focus: maxInputField };
    }

    const maxOutputRes = validateBudgetField(maxOutputField.value, 'Выход (макс)');
    if (!maxOutputRes.ok) {
      return { ok: false, error: maxOutputRes.error, focus: maxOutputField };
    }

    const allowedPaths = parsePathList(allowedPathsInput.value);
    const ignoredPaths = parsePathList(ignoredPathsInput.value);
    if (allowedPaths.length > MAX_PATHS || ignoredPaths.length > MAX_PATHS) {
      return { ok: false, error: `Количество путей не должно превышать ${MAX_PATHS}.` };
    }
    if (
      allowedPaths.some((p) => p.length > MAX_PATH_LEN) ||
      ignoredPaths.some((p) => p.length > MAX_PATH_LEN)
    ) {
      return { ok: false, error: `Длина пути не должна превышать ${MAX_PATH_LEN} символов.` };
    }

    const timeoutVal = timeoutSelect.value;
    const timeoutMs = timeoutVal === 'null' ? null : Number(timeoutVal);
    if (timeoutMs !== null && !isValidInt(timeoutMs, 1, MAX_TIMEOUT_MS)) {
      return { ok: false, error: 'Выбран некорректный тайм-аут шага.', focus: timeoutSelect };
    }

    const overflowRaw = overflowSelect.value;
    const overflow: OverflowStrategy = VALID_OVERFLOWS.has(overflowRaw)
      ? (overflowRaw as OverflowStrategy)
      : DEFAULT_ADVANCED.contextBudget.overflow;

    const mcp: McpId[] = [];
    container.querySelectorAll<HTMLInputElement>('input[data-mcp]:checked').forEach((chk) => {
      const id = chk.dataset.mcp;
      if (isMcpId(id)) mcp.push(id);
    });

    const nextAdvanced: AdvancedSettings = {
      ...currentAdvanced,
      timeoutMs,
      contextBudget: {
        maxInputChars: maxInputRes.value,
        maxOutputChars: maxOutputRes.value,
        overflow,
      },
      allowedPaths,
      ignoredPaths,
      cliFlags: filterAllowedFlags(currentAdvanced.cliFlags, executor),
    };

    const roleTitle = currentRole === 'custom' ? roleTitleInput.value.trim() : undefined;

    const draft: AgentProfileDraft = {
      ...(includeId && profile?.id ? { id: profile.id } : {}),
      name,
      role: currentRole,
      ...(roleTitle ? { roleTitle } : {}),
      goal: goalInput.value.trim(),
      backstory: backstoryInput.value.trim(),
      expectedOutputFormat: expectedOutputInput.value.trim(),
      executor,
      model,
      ...(latestModel.effort ? { effort: latestModel.effort } : {}),
      access: currentAccess,
      appearance: {
        outfit: safeHexColor(outfitColor),
        accessory: currentAccessory,
      },
      mcp: [...new Set(mcp)],
      advanced: nextAdvanced,
    };

    return { ok: true, draft };
  }

  function applyDraftToForm(draft: AgentProfileDraft): void {
    nameInput.value = draft.name;
    currentRole = draft.role;
    roleSelect.value = draft.role;
    roleTitleRow.hidden = draft.role !== 'custom';
    roleTitleInput.value = draft.roleTitle ?? '';
    goalInput.value = draft.goal;
    backstoryInput.value = draft.backstory;
    expectedOutputInput.value = draft.expectedOutputFormat;

    currentExecutor = draft.executor;
    currentModel = draft.model;
    currentEffort = draft.effort ?? '';
    executorSelect.value = currentExecutor;

    currentAccess = draft.access;
    setSegmentSelection(container, 'access', currentAccess);

    outfitColor = safeHexColor(draft.appearance.outfit);
    currentAccessory = draft.appearance.accessory;
    updateSwatches();
    updateAccessories();

    selectedMcp.clear();
    for (const id of draft.mcp) selectedMcp.add(id);
    container.querySelectorAll<HTMLInputElement>('input[data-mcp]').forEach((chk) => {
      chk.checked = isMcpId(chk.dataset.mcp) && selectedMcp.has(chk.dataset.mcp);
    });

    currentAdvanced = structuredClone(draft.advanced);
    setSegmentSelection(container, 'temperature', currentAdvanced.temperature);
    setSegmentSelection(container, 'retries', String(currentAdvanced.retries));
    timeoutSelect.value = currentAdvanced.timeoutMs === null ? 'null' : String(currentAdvanced.timeoutMs);
    maxInputField.value = String(currentAdvanced.contextBudget.maxInputChars);
    maxOutputField.value = String(currentAdvanced.contextBudget.maxOutputChars);
    overflowSelect.value = currentAdvanced.contextBudget.overflow;
    allowedPathsInput.value = currentAdvanced.allowedPaths.join(', ');
    ignoredPathsInput.value = currentAdvanced.ignoredPaths.join(', ');

    updateRoleChips();
    modelCtrl.setValue(currentExecutor, currentModel, currentEffort);
    updateCliFlags();
    renderAvatarPreview();
  }

  // Initial render
  renderAvatarPreview();
  updateCliFlags();

  // Provider select (all 6 EXECUTOR_IDS always reachable, even before catalog scan)
  executorSelect.addEventListener('change', () => {
    const next = executorSelect.value;
    if (!isExecutor(next) || next === currentExecutor) return;
    currentExecutor = next;
    currentModel = defaultModelForExecutor(next);
    currentEffort = '';
    modelCtrl.setValue(currentExecutor, currentModel, currentEffort);
    updateCliFlags();
    renderAvatarPreview();
  });

  // Palette swatch buttons
  container.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      outfitColor = safeHexColor(swatch.dataset.hex);
      updateSwatches();
      renderAvatarPreview();
    });
  });

  // Accessory buttons
  container.querySelectorAll<HTMLButtonElement>('.accessory-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.acc;
      if (next && VALID_ACCESSORIES.has(next)) {
        currentAccessory = next as Appearance['accessory'];
        updateAccessories();
        renderAvatarPreview();
      }
    });
  });

  // Access segment
  container.querySelectorAll<HTMLButtonElement>('.seg[data-name="access"] button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.value;
      if (val !== 'read' && val !== 'write') return;
      currentAccess = val;
      setSegmentSelection(container, 'access', currentAccess);
    });
  });

  // Role select change
  roleSelect.addEventListener('change', () => {
    if (!isRoleId(roleSelect.value)) return;
    currentRole = roleSelect.value;
    roleTitleRow.hidden = currentRole !== 'custom';
    updateRoleChips();
  });

  // Role template chips
  container.querySelectorAll<HTMLButtonElement>('.role-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const tId = chip.dataset.template;
      if (!isRoleId(tId)) return;
      const t = ROLE_TEMPLATES[tId];
      if (!t) return;

      currentRole = tId;
      roleSelect.value = tId;
      roleTitleRow.hidden = tId !== 'custom';
      nameInput.value = t.name;
      goalInput.value = t.goal;
      backstoryInput.value = t.backstory;
      expectedOutputInput.value = t.expectedOutputFormat;
      updateRoleChips();
    });
  });

  // Advanced temperature segment
  container.querySelectorAll<HTMLButtonElement>('.seg[data-name="temperature"] button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.value;
      if (!val || !VALID_TEMPERATURES.has(val)) return;
      currentAdvanced = { ...currentAdvanced, temperature: val as TemperaturePreset };
      setSegmentSelection(container, 'temperature', val);
    });
  });

  // Advanced retries segment
  container.querySelectorAll<HTMLButtonElement>('.seg[data-name="retries"] button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const parsed = Number(btn.dataset.value);
      if (!isValidInt(parsed, 0, 3)) return;
      currentAdvanced = { ...currentAdvanced, retries: parsed as 0 | 1 | 2 | 3 };
      setSegmentSelection(container, 'retries', String(parsed));
    });
  });

  // JSON Export
  exportBtn.addEventListener('click', () => {
    const result = collectDraft(isEditing);
    if (!result.ok) {
      showToast(result.error, 'warn');
      result.focus?.focus();
      return;
    }
    const filename = exportFilename(result.draft.name);
    downloadBlob(JSON.stringify(result.draft, null, 2), filename, 'application/json;charset=utf-8');
    showToast(`Профиль сохранён в файл «${filename}»`, 'ok');
  });

  // JSON Import
  importBtn.addEventListener('click', () => {
    importFileInput.click();
  });

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      importFileInput.value = '';
      showToast('Файл слишком большой (максимум 256 КБ).', 'bad');
      return;
    }

    void file
      .text()
      .then((text) => {
        const parsed = parseImportedDraft(text);
        if (!parsed.ok) {
          showToast(parsed.error, 'bad');
          return;
        }
        applyDraftToForm(parsed.draft);
        showToast('Профиль загружен из JSON. Проверьте поля и сохраните.', 'ok');
      })
      .catch(() => {
        showToast('Не удалось прочитать выбранный файл.', 'bad');
      })
      .finally(() => {
        importFileInput.value = '';
      });
  });

  // Dialog actions
  const modalActions: ModalAction[] = [];

  if (isEditing) {
    modalActions.push({
      label: 'Удалить',
      kind: 'danger',
      onClick: (m) => {
        showModal({
          title: 'Удалить сотрудника?',
          content: `<p>Профиль «${esc(profile.name)}» будет удалён из списка сотрудников. Это действие нельзя отменить.</p>`,
          stack: true,
          actions: [
            {
              label: 'Отмена',
              onClick: (confirmModal) => confirmModal.close(),
            },
            {
              label: 'Удалить',
              kind: 'danger',
              onClick: (confirmModal) => {
                confirmModal.close();
                const requestId = randomId('agent-del');
                const answer = store.expectAck(requestId);
                if (!send({ type: 'agents.delete', id: profile.id, requestId })) {
                  showToast('Нет связи с демоном. Сотрудник не удалён.', 'bad');
                  return;
                }
                void answer.then((result) => {
                  if (!result.ok) {
                    showToast(result.message ?? 'Не удалось удалить сотрудника.', 'bad');
                    return;
                  }
                  showToast(`Сотрудник «${profile.name}» удалён`, 'info');
                  m.close();
                });
              },
            },
          ],
        });
      },
    });

    modalActions.push({
      label: 'Дублировать',
      kind: 'default',
      onClick: (m) => {
        const requestId = randomId('agent-dup');
        const answer = store.expectAck(requestId);
        if (!send({ type: 'agents.duplicate', id: profile.id, requestId })) {
          showToast('Нет связи с демоном. Не удалось создать дубликат.', 'bad');
          return;
        }
        void answer.then((result) => {
          if (!result.ok) {
            showToast(result.message ?? 'Не удалось дублировать сотрудника.', 'bad');
            return;
          }
          showToast(`Создан дубликат «${profile.name}»`, 'ok');
          m.close();
        });
      },
    });
  }

  modalActions.push({
    label: isEditing ? 'Сохранить изменения' : 'Создать сотрудника',
    kind: 'primary',
    onClick: (m) => {
      const result = collectDraft(true);
      if (!result.ok) {
        showToast(result.error, 'warn');
        result.focus?.focus();
        return;
      }

      const { draft } = result;
      currentAdvanced = structuredClone(draft.advanced);

      const requestId = randomId('agent-save');
      const answer = store.expectAck(requestId);
      if (!send({ type: 'agents.save', agent: draft, requestId })) {
        showToast('Нет связи с демоном. Сотрудник не сохранён.', 'bad');
        return;
      }
      void answer.then((res) => {
        if (!res.ok) {
          showToast(res.message ?? 'Не удалось сохранить сотрудника.', 'bad');
          return;
        }
        showToast(isEditing ? `Сотрудник «${draft.name}» обновлён` : `Сотрудник «${draft.name}» создан`, 'ok');
        onSave?.(draft);
        m.close();
      });
    },
  });

  showModal({
    title: isEditing ? `Редактирование: ${profile.name}` : 'Конструктор сотрудника',
    content: container,
    actions: modalActions,
    onClose: () => {
      modelCtrl.destroy();
    },
    className: 'agent-constructor-modal',
  });
}
