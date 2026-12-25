import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_SETTINGS, MCP_IDS, type LandSettings, type McpId } from '@land/protocol';
import { record } from './json-store.ts';
import { MCP_VERSION } from './mcp-runtime.ts';
import {
  applyMcpPipeline,
  attachmentPath,
  compactContext,
  contextBudget,
  htmlToMarkdown,
  maskSecrets,
} from './mcp.ts';
import { mergeSettings } from './settings.ts';

const execFileAsync = promisify(execFile);

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
] as const;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];

const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
const RPC_INTERNAL_ERROR = -32603;

const MAX_TEXT_LENGTH = 2_000_000;
const MAX_PATH_LENGTH = 4096;
const MAX_CONTEXT_CHARS = 8_000_000;
const DOC_EXTENSIONS = new Set(['.docx', '.pdf', '.epub', '.xlsx']);
const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.html']);

const descriptions: Record<McpId, string> = {
  markitdown: 'Convert a workspace attachment to Markdown.',
  'context-budget': 'Count characters and estimate tokens.',
  'strategic-compact': 'Compact intermediate text while preserving headings, names and code signatures.',
  'agentic-shield': 'Check prompt safety and redact credential patterns.',
};

const fields = {
  text: { type: 'string', maxLength: MAX_TEXT_LENGTH },
  path: { type: 'string', maxLength: MAX_PATH_LENGTH },
  limit: { type: 'integer', minimum: 1, maximum: MAX_TEXT_LENGTH },
};

class InvalidParamsError extends Error {}

export interface McpCliOptions {
  selectedTool?: string;
  cwd: string;
  runtime?: string;
}

export interface ShieldVerdict {
  allowed: boolean;
  risk: 'none' | 'low' | 'medium' | 'high';
  reasons: string[];
  shieldEnabled: boolean;
  prompt: string;
  warnings: string[];
}

function resolveLandHome(): string {
  const envHome = process.env.LAND_HOME?.trim();
  if (envHome && !envHome.includes('\0')) return resolve(envHome);
  return join(homedir(), '.land');
}

function resolveWorkspaceCwd(raw?: string): string {
  const candidate = raw?.trim() || process.env.LAND_WORKSPACE_CWD?.trim() || process.cwd();
  if (candidate.includes('\0')) throw new Error('Некорректный путь рабочей папки');
  return resolve(candidate);
}

export function parseMcpArgs(argv: readonly string[]): McpCliOptions {
  let cwdArg: string | undefined;
  let runtimeArg: string | undefined;
  let selectedTool: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cwd') {
      const next = argv[i + 1];
      if (next === undefined || !next.trim()) throw new Error('Укажите путь после --cwd');
      cwdArg = next;
      i++;
    } else if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (!value.trim()) throw new Error('Укажите путь для --cwd=');
      cwdArg = value;
    } else if (arg === '--runtime') {
      const next = argv[i + 1];
      if (next === undefined || !next.trim()) throw new Error('Укажите путь после --runtime');
      runtimeArg = next;
      i++;
    } else if (arg.startsWith('--runtime=')) {
      const value = arg.slice('--runtime='.length);
      if (!value.trim()) throw new Error('Укажите путь для --runtime=');
      runtimeArg = value;
    } else if (!arg.startsWith('-') && selectedTool === undefined) {
      selectedTool = arg;
    }
  }

  return {
    selectedTool,
    cwd: resolveWorkspaceCwd(cwdArg),
    runtime: runtimeArg ? resolve(runtimeArg) : undefined,
  };
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string') {
    const match = SUPPORTED_PROTOCOL_VERSIONS.find((version) => version === requested);
    if (match) return match;
  }
  return LATEST_PROTOCOL_VERSION;
}

async function loadLiveSettings(): Promise<LandSettings> {
  const settingsFile = join(resolveLandHome(), 'settings.json');
  try {
    const raw = await readFile(settingsFile, 'utf8');
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return mergeSettings(parsed, structuredClone(DEFAULT_SETTINGS));
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

function markitdownPython(runtime: string): string {
  return join(runtime, 'markitdown', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

async function convertDocumentAsync(filePath: string, runtime: string): Promise<string> {
  const ext = extname(filePath).toLowerCase();
  try {
    const { stdout } = await execFileAsync(
      markitdownPython(runtime),
      [
        '-I',
        '-X',
        'utf8',
        '-c',
        'import sys; from markitdown import MarkItDown; print(MarkItDown(enable_plugins=False).convert_local(sys.argv[1]).text_content)',
        filePath,
      ],
      {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return stdout;
  } catch (failure) {
    const code = (failure as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      throw new Error(`Установите MarkItDown в настройках для конвертации ${ext}`);
    }
    throw new Error(`MarkItDown не смог конвертировать ${ext}`);
  }
}

function buildToolList(ids: readonly McpId[]) {
  return ids.map((name) => {
    const required = name === 'markitdown' ? ['path'] : name === 'strategic-compact' ? ['text', 'limit'] : ['text'];
    return {
      name,
      description: descriptions[name],
      inputSchema: {
        type: 'object',
        required,
        properties: Object.fromEntries(required.map((key) => [key, fields[key as keyof typeof fields]])),
        additionalProperties: false,
      },
    };
  });
}

function isValidRequestId(id: unknown): id is string | number {
  return (typeof id === 'number' && Number.isFinite(id)) || typeof id === 'string';
}

function evaluateShield(text: string, cwd: string, settings: LandSettings): ShieldVerdict {
  const shieldEnabled = settings.mcp.enabled['agentic-shield'] && settings.security.shieldEnabled;
  if (!shieldEnabled) {
    return {
      allowed: true,
      risk: 'none',
      reasons: [],
      shieldEnabled: false,
      prompt: text,
      warnings: [],
    };
  }

  try {
    const direct = applyMcpPipeline(text, { cwd, settings });
    const masked = direct.prompt !== text;
    const contextCheck = applyMcpPipeline('', { cwd, settings, history: text });
    const warnings = [...new Set([...direct.warnings, ...contextCheck.warnings])];
    const reasons: string[] = [];
    let risk: ShieldVerdict['risk'] = 'none';

    if (masked) {
      reasons.push('Обнаружены и скрыты секретные данные');
      risk = 'medium';
    }
    for (const warning of warnings) {
      if (!reasons.includes(warning)) reasons.push(warning);
      if (warning.includes('prompt injection')) risk = 'medium';
      else if (risk === 'none') risk = 'low';
    }

    return {
      allowed: true,
      risk,
      reasons,
      shieldEnabled: true,
      prompt: direct.prompt,
      warnings,
    };
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : 'Agentic Shield заблокировал запрос';
    return {
      allowed: false,
      risk: 'high',
      reasons: [message],
      shieldEnabled: true,
      prompt: maskSecrets(text),
      warnings: [message],
    };
  }
}

async function runMarkitdown(rawPath: string, cwd: string, runtime: string, settings: LandSettings): Promise<string> {
  if (!settings.mcp.enabled.markitdown) {
    throw new Error('Для вложений включите MarkItDown в настройках');
  }
  const safePath = attachmentPath(cwd, rawPath);
  const ext = extname(safePath).toLowerCase();

  if (TEXT_EXTENSIONS.has(ext)) {
    const raw = await readFile(safePath, 'utf8');
    const content = ext === '.html' ? htmlToMarkdown(raw) : raw;
    if (content.length > MAX_CONTEXT_CHARS) {
      throw new Error('Превышен предел размера контекста');
    }
    const shieldEnabled = settings.mcp.enabled['agentic-shield'] && settings.security.shieldEnabled;
    const rel = relative(cwd, safePath);
    const label = shieldEnabled ? maskSecrets(rel) : rel;
    const pipeline = applyMcpPipeline('', { cwd, settings, history: content, runtime });
    return `Вложение ${label}\n\n${pipeline.prompt}`;
  }

  if (DOC_EXTENSIONS.has(ext)) {
    const converted = await convertDocumentAsync(safePath, runtime);
    return applyMcpPipeline('', {
      cwd,
      settings,
      attachments: [rawPath],
      runtime,
      convert: () => converted,
    }).prompt;
  }

  throw new Error(`Неподдерживаемый формат вложения ${ext}`);
}

async function executeTool(
  id: McpId,
  args: Record<string, unknown>,
  cwd: string,
  runtime: string,
): Promise<object | string> {
  if (id === 'markitdown') {
    if (typeof args.path !== 'string' || !args.path.trim() || args.path.length > MAX_PATH_LENGTH || args.path.includes('\0')) {
      throw new InvalidParamsError('Specify a workspace attachment path');
    }
    const settings = await loadLiveSettings();
    return runMarkitdown(args.path, cwd, runtime, settings);
  }

  if (typeof args.text !== 'string' || args.text.length > MAX_TEXT_LENGTH) {
    throw new InvalidParamsError('Specify text up to 2,000,000 characters');
  }

  if (id === 'context-budget') {
    return contextBudget(args.text);
  }

  if (id === 'agentic-shield') {
    const settings = await loadLiveSettings();
    return evaluateShield(args.text, cwd, settings);
  }

  if (
    typeof args.limit !== 'number' ||
    !Number.isInteger(args.limit) ||
    args.limit < 1 ||
    args.limit > MAX_TEXT_LENGTH
  ) {
    throw new InvalidParamsError('Specify an integer limit between 1 and 2,000,000');
  }

  return compactContext(args.text, args.limit);
}

export async function serveMcp(runtime: string, options?: Partial<McpCliOptions>): Promise<void> {
  const cli = options?.cwd !== undefined && options.selectedTool !== undefined
    ? { cwd: resolveWorkspaceCwd(options.cwd), selectedTool: options.selectedTool, runtime: options.runtime }
    : parseMcpArgs(process.argv.slice(2));
  const cwd = options?.cwd ? resolveWorkspaceCwd(options.cwd) : cli.cwd;
  const selected = options?.selectedTool !== undefined ? options.selectedTool : cli.selectedTool;
  const resolvedRuntime = options?.runtime ?? cli.runtime ?? runtime;
  const ids = selected === undefined ? MCP_IDS : MCP_IDS.filter((id) => id === selected);
  const tools = buildToolList(ids);

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let stdoutClosed = false;
  let shutdownRequested = false;

  const onStdoutError = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      stdoutClosed = true;
      input.close();
      return;
    }
    stdoutClosed = true;
  };
  process.stdout.on('error', onStdoutError);

  const send = (id: string | number | null, payload: object): void => {
    if (stdoutClosed || process.stdout.destroyed || !process.stdout.writable) return;
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`);
    } catch {
      stdoutClosed = true;
      input.close();
    }
  };
  const sendError = (id: string | number | null, code: number, message: string): void => {
    send(id, { error: { code, message } });
  };

  let firstLine = true;
  try {
    for await (const rawLine of input) {
      if (stdoutClosed) break;
      const line = firstLine ? rawLine.replace(/^\uFEFF/, '') : rawLine;
      firstLine = false;
      if (line.trim().length === 0) continue;

      let request: Record<string, unknown> | undefined;
      try {
        request = record(JSON.parse(line));
      } catch {
        sendError(null, RPC_PARSE_ERROR, 'Invalid JSON');
        continue;
      }

      if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
        const errorId = request && isValidRequestId(request.id) ? request.id : null;
        sendError(errorId, RPC_INVALID_REQUEST, 'Invalid request');
        continue;
      }

      const id = request.id;
      if (id === undefined) {
        if (request.method === 'exit') {
          input.close();
          break;
        }
        continue;
      }

      if (!isValidRequestId(id)) {
        sendError(null, RPC_INVALID_REQUEST, 'Invalid request ID');
        continue;
      }

      if (request.params !== undefined && !record(request.params)) {
        sendError(id, RPC_INVALID_PARAMS, 'Invalid params');
        continue;
      }

      const params = record(request.params);

      if (request.method === 'exit') {
        send(id, { result: null });
        input.close();
        break;
      }

      if (request.method === 'shutdown') {
        shutdownRequested = true;
        send(id, { result: null });
        continue;
      }

      if (shutdownRequested) {
        sendError(id, RPC_INVALID_REQUEST, 'Server is shutting down');
        continue;
      }

      if (request.method === 'initialize') {
        send(id, {
          result: {
            protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: 'land.inc', version: MCP_VERSION },
          },
        });
      } else if (request.method === 'ping') {
        send(id, { result: {} });
      } else if (request.method === 'tools/list') {
        send(id, { result: { tools } });
      } else if (request.method === 'tools/call') {
        const tool = ids.find((name) => name === params?.name);
        const args = record(params?.arguments);
        if (!tool || !args) {
          sendError(id, RPC_INVALID_PARAMS, 'Invalid tool or arguments');
          continue;
        }
        try {
          const result = await executeTool(tool, args, cwd, resolvedRuntime);
          send(id, {
            result: {
              content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
            },
          });
        } catch (failure) {
          if (failure instanceof InvalidParamsError) {
            sendError(id, RPC_INVALID_PARAMS, failure.message);
          } else {
            const message = failure instanceof Error ? failure.message : 'Internal error';
            send(id, {
              result: {
                isError: true,
                content: [{ type: 'text', text: message }],
              },
            });
          }
        }
      } else {
        sendError(id, RPC_METHOD_NOT_FOUND, 'Unknown method');
      }
    }
  } catch {
    sendError(null, RPC_INTERNAL_ERROR, 'Internal error');
  } finally {
    process.stdout.off('error', onStdoutError);
    input.close();
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const cli = parseMcpArgs(process.argv.slice(2));
  const runtime = cli.runtime ?? process.env.LAND_MCP_RUNTIME ?? join(resolveLandHome(), 'mcp-runtime');
  serveMcp(runtime, cli).catch((failure: unknown) => {
    const message = failure instanceof Error ? failure.message : String(failure);
    process.stderr.write(`[land-mcp] ${message}\n`);
    process.exitCode = 1;
  });
}
