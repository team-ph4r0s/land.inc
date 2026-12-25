import { basename } from 'node:path';
import type { Activity } from '@land/protocol';

type Input = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const file = (v: unknown): string => (str(v) ? basename(str(v)) : '');
export const clip = (s: string, n = 60): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};

/** Read-only shell commands: the agent is browsing the archive, not running jobs. */
const READ_CMD = /^\s*(cat|type|head|tail|less|ls|dir|tree|find|fd|rg|grep|sed\s+-n|wc|git\s+(log|show|diff|status|blame)|Get-Content|Get-ChildItem|Select-String)\b/i;

export function shellActivity(command: string): Activity {
  return READ_CMD.test(command) ? 'read' : 'bash';
}

/** Commands that run a test suite; their outcome sets the agent's mood. */
const TEST_CMD = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bnode\s+(--[\w-]+\s+)*--test\b|\b(vitest|jest|pytest|mocha|playwright\s+test)\b|\b(cargo|go|dotnet|gradlew?|mvn)\s+test\b/i;

export interface ToolInfo {
  activity: Activity;
  detail: string;
  /** The call runs tests, so its result is worth a reaction. */
  test?: boolean;
}

/** Map a tool call (Claude or Codex naming) to an office activity and a short caption. */
export function describeTool(name: string, input: Input = {}): ToolInfo {
  const info = describe(name, input);
  const raw = input.command ?? input.cmd ?? input.code ?? input.CommandLine;
  if (TEST_CMD.test(Array.isArray(raw) ? raw.join(' ') : str(raw))) info.test = true;
  return info;
}

function describe(name: string, input: Input): ToolInfo {
  const n = name;
  switch (true) {
    case /^(read_file|view_file)$/.test(n):
      return { activity: 'read', detail: clip(str(input.toolSummary) || `Читает ${file(input.Path) || file(input.AbsolutePath) || file(input.file_path) || file(input.absolute_path) || 'файл'}`) };
    case /^(write_file|edit_file|write_to_file|replace_file_content|replace)$/.test(n):
      return { activity: 'write', detail: clip(str(input.toolSummary) || `Правит ${file(input.Path) || file(input.TargetFile) || file(input.file_path) || 'файл'}`) };
    case n === 'run_command': {
      const cmd = str(input.CommandLine);
      return { activity: shellActivity(cmd), detail: clip(str(input.toolSummary) || cmd) };
    }
    case n === 'run_shell_command': {
      const cmd = str(input.command);
      return { activity: shellActivity(cmd), detail: clip(str(input.description) || str(input.toolSummary) || cmd) };
    }
    case /^(search_web|read_url_content|google_web_search)$/.test(n):
      return { activity: 'web', detail: clip(str(input.toolSummary) || str(input.query) || str(input.Url) || 'Ищет в интернете') };
    case n === 'manage_task':
      return { activity: 'plan', detail: clip(str(input.toolSummary) || 'Обновляет план') };
    case /^(Read|NotebookRead)$/.test(n):
      return { activity: 'read', detail: `Читает ${file(input.file_path) || 'файл'}` };
    case n === 'list_directory':
      return { activity: 'read', detail: `Смотрит ${file(input.dir_path) || file(input.path) || file(input.Path) || 'папку'}` };
    case /^(Grep|Glob|glob|LS|ToolSearch)$/.test(n): {
      const q = clip(str(input.pattern) || str(input.query), 40);
      return { activity: 'read', detail: q ? `Ищет ${q}` : 'Ищет файлы' };
    }
    case /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(n):
      return { activity: 'write', detail: `Правит ${file(input.file_path) || file(input.notebook_path) || 'файл'}` };
    case n === 'apply_patch':
      return { activity: 'write', detail: 'Применяет патч' };
    case /^(Bash|PowerShell)$/.test(n): {
      const cmd = str(input.command);
      return { activity: shellActivity(cmd), detail: clip(str(input.description) || cmd) };
    }
    case /^(shell|exec_command|local_shell|container\.exec)$/.test(n): {
      const raw = input.command ?? input.cmd;
      const cmd = Array.isArray(raw) ? raw.join(' ') : str(raw);
      const body = cmd.replace(/^(bash|powershell(\.exe)?|pwsh|cmd)\s+(-lc|-c|-Command|\/c)\s+/i, '');
      return { activity: shellActivity(body), detail: clip(body) };
    }
    case n === 'exec' && typeof input.code === 'string':
      return describeCodeMode(input.code as string);
    case /^(wait|sleep)$/.test(n):
      return { activity: 'bash', detail: 'Ждёт завершения команды' };
    case /^(Monitor|BashOutput|KillShell|TaskStop)$/.test(n):
      return { activity: 'bash', detail: 'Следит за процессом' };
    case /^(WebSearch|web_search)$/.test(n):
      return { activity: 'web', detail: `Гуглит «${clip(str(input.query), 40)}»` };
    case /^(WebFetch|web_fetch)$/.test(n): {
      const target = clip(str(input.url) || str(input.prompt), 40);
      return { activity: 'web', detail: target ? `Открывает ${target}` : 'Открывает страницу' };
    }
    case /browser|chrome|playwright|puppeteer/i.test(n):
      return { activity: 'web', detail: 'Работает в браузере' };
    case /^(Agent|Task|spawn_agent|invoke_subagent)$/.test(n):
      return { activity: 'talk', detail: `Ставит задачу: ${clip(str(input.description) || str(input.message) || 'сабагенту', 40)}` };
    case /^(SendMessage|send_input|send_message)$/.test(n):
      return { activity: 'talk', detail: 'Пишет коллеге' };
    case /(TodoWrite|update_plan|ExitPlanMode|EnterPlanMode|Task(Create|Update|List|Get))/.test(n):
      return { activity: 'plan', detail: 'Обновляет план' };
    case /^(AskUserQuestion|request_user_input|ask_question)$/.test(n):
      return { activity: 'wait', detail: 'Задаёт вам вопрос' };
    case n.startsWith('mcp__'): {
      const suffix = n.split('__').pop() || n;
      return { activity: mcpActivity(suffix), detail: `Инструмент ${clip(suffix, 30)}` };
    }
    default:
      return { activity: 'write', detail: clip(n, 40) };
  }
}

/**
 * Whether a Claude Code `Notification` hook means the agent is blocked on the user.
 * The same hook also reports idling ("waiting for your input"), logins and the like.
 */
export function needsUser(h: { notification_type?: unknown; message?: unknown }): boolean {
  if (typeof h.notification_type === 'string') return h.notification_type === 'permission_prompt' || h.notification_type === 'elicitation_dialog';
  return /permission|approv/i.test(str(h.message));
}

/**
 * Codex in code mode sends one `exec` tool whose input is JavaScript calling the
 * real tools (`tools.exec_command({cmd: ...})`, `tools.web__run`, `tools.apply_patch`).
 * The first recognisable call says what the agent is doing.
 */
function describeCodeMode(code: string): ToolInfo {
  if (/tools\.apply_patch\s*\(/.test(code)) return { activity: 'write', detail: 'Применяет патч' };
  const cmd = code.match(/\bcmd\s*:\s*"((?:\\.|[^"\\])*)"/) ?? code.match(/\bcmd\s*:\s*'((?:\\.|[^'\\])*)'/);
  if (cmd) {
    const body = cmd[1].replace(/\\(["'\\])/g, '$1');
    return { activity: shellActivity(body), detail: clip(body) };
  }
  if (/tools\.web__run\s*\(/.test(code)) {
    const q = code.match(/"q"\s*:\s*"((?:\\.|[^"\\])*)"|\bq\s*:\s*"((?:\\.|[^"\\])*)"/);
    const query = q?.[1] ?? q?.[2];
    return { activity: 'web', detail: query ? `Гуглит «${clip(query, 40)}»` : 'Ищет в интернете' };
  }
  if (/tools\.mcp__\w+/.test(code)) return { activity: 'web', detail: 'Работает в приложении' };
  return { activity: 'think', detail: 'Размышляет' };
}

function mcpActivity(suffix: string): Activity {
  const words = new Set(
    suffix
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  if (words.has('web') || words.has('fetch')) return 'web';
  if (words.has('read') || words.has('search') || words.has('list')) return 'read';
  if (words.has('write') || words.has('edit')) return 'write';
  return 'think';
}

const STILL_RUNNING_RE = /\b(?:still running|yield(?:ed)?)\b/i;

// Runner-specific summary patterns avoid matching ordinary prose.
const JEST_VITEST_SUMMARY_RE =
  /^[ \t]*(?:Tests|Test Suites|Test Files)(?::[ \t]+|[ \t]+)\d+[ \t]+(?:passed|failed|skipped|todo|pending|xfailed|xpassed|errors?)(?:$|[ \t]*[,|;)(]|[ \t]+total\b).*$/gim;
const JEST_VITEST_FAIL_RE = /\b[1-9]\d*[ \t]+failed(?:$|[ \t]*[,|;)(]|[ \t]+total\b)/i;
const JEST_VITEST_PASS_RE = /\b[1-9]\d*[ \t]+passed(?:$|[ \t]*[,|;)(]|[ \t]+total\b)/i;

const PYTEST_BANNER_RE = /={2,}[^\n]*\b\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?|subtests?)\b[^\n]*={2,}/gi;
const PYTEST_LINE_RE =
  /^[ \t]*\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?|subtests?)(?:,[ \t]+\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?|subtests?))*[ \t]+in[ \t]+\d+(?:\.\d+)?s\b/gim;
const PYTEST_SECTION_FAIL_RE = /={2,}[ \t]+(?:FAILURES|ERRORS)[ \t]+={2,}/;
const PYTEST_FAIL_COUNT_RE = /\b[1-9]\d*[ \t]+(?:failed|errors?)\b/i;
const PYTEST_PASS_COUNT_RE = /\b[1-9]\d*[ \t]+passed\b/i;

const TEST_FAIL_RES = [
  /ℹ[ \t]+fail[ \t]+[1-9]\d*\b/i,
  /(?:^|\n)[ \t]*#[ \t]+fail[ \t]+[1-9]\d*\b/i,
  /(?:^|\n)[ \t]*not ok[ \t]+\d+\b/,
  PYTEST_SECTION_FAIL_RE,
  /\btest result:[ \t]*FAILED\b/,
  /(?:^|\n)[ \t]*---[ \t]+FAIL:[ \t]+\S+/,
  /(?:^|\n)[ \t]*FAIL[ \t]+\S+(?:[ \t]+\d+\.\d+s|[ \t]+\[(?:build|setup) failed\])/,
  /(?:^|\n)[ \t]*[1-9]\d*[ \t]+failing\b/,
];

const TEST_PASS_RES = [
  /ℹ[ \t]+fail[ \t]+0\b/i,
  /(?:^|\n)[ \t]*#[ \t]+fail[ \t]+0\b/i,
  /\btest result:[ \t]*ok\b/,
  /(?:^|\n)[ \t]*ok[ \t]+\S+(?:[ \t]+\d+\.\d+s|[ \t]+\(cached\))(?:$|\s)/,
  /(?:^|\n)[ \t]*[1-9]\d*[ \t]+passing[ \t]+\(\d+(?:ms|s|m)\)/,
];

function summarizeMatches(
  text: string,
  lineRe: RegExp,
  failRe: RegExp,
  passRe: RegExp,
): boolean | undefined {
  let sawPass = false;
  for (const match of text.matchAll(lineRe)) {
    const segment = match[0];
    if (failRe.test(segment)) return false;
    if (passRe.test(segment)) sawPass = true;
  }
  return sawPass ? true : undefined;
}

/** Did a test run pass, judging by its output? undefined when the output does not say. */
export function testOutcome(text: string): boolean | undefined {
  if (STILL_RUNNING_RE.test(text)) return undefined;
  if (TEST_FAIL_RES.some((re) => re.test(text))) return false;

  const jestVitest = summarizeMatches(text, JEST_VITEST_SUMMARY_RE, JEST_VITEST_FAIL_RE, JEST_VITEST_PASS_RE);
  if (jestVitest === false) return false;

  const pytestBanner = summarizeMatches(text, PYTEST_BANNER_RE, PYTEST_FAIL_COUNT_RE, PYTEST_PASS_COUNT_RE);
  if (pytestBanner === false) return false;

  const pytestLine = summarizeMatches(text, PYTEST_LINE_RE, PYTEST_FAIL_COUNT_RE, PYTEST_PASS_COUNT_RE);
  if (pytestLine === false) return false;

  if (jestVitest === true || pytestBanner === true || pytestLine === true) return true;
  if (TEST_PASS_RES.some((re) => re.test(text))) return true;
  return undefined;
}

const EXIT_CODE_RE = /(?:process\s+)?exit(?:ed with)?\s+code\s*:?\s*(-?\d+)/gi;

/** Only the last explicit exit status counts; arbitrary text saying "error" is not enough. */
export function commandOutcome(text: string): boolean | undefined {
  let last: RegExpExecArray | undefined;
  for (const match of text.matchAll(EXIT_CODE_RE)) last = match;
  return last ? Number(last[1]) === 0 : undefined;
}
