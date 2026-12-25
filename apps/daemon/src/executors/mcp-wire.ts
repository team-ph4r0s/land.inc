import { randomBytes } from 'node:crypto';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MCP_IDS, type Executor, type LandSettings, type McpId } from '@land/protocol';
import { mcpEntry } from '../mcp-runtime.ts';
import type { McpLaunchConfig } from './types.ts';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MCP_ID_SET = new Set<string>(MCP_IDS);
const TEMP_FILE_RANDOM_BYTES = 12;

/**
 * Per-agent MCP override accepted by `buildMcpLaunchConfig`.
 * Matches `AgentProfile.mcp` (`McpId[]`), a boolean toggle, or an explicit object override.
 */
export type AgentMcpOverride =
  | readonly McpId[]
  | boolean
  | { readonly enabled?: boolean; readonly ids?: readonly McpId[] };

interface McpServerDefinition {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

interface TempConfigFile {
  readonly filePath: string;
  readonly cleanup: () => void;
}

/** Escapes a string for safe inclusion inside a TOML v1.0.0 basic string (`"..."`). */
export function escapeTomlString(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (code <= 0x1f || code === 0x7f) {
      out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function quoteTomlString(value: string): string {
  return `"${escapeTomlString(value)}"`;
}

function isValidPathString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !CONTROL_CHAR_PATTERN.test(trimmed);
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveServerEntry(runtimeDir: string): string | undefined {
  if (!isValidPathString(runtimeDir)) return undefined;
  const entryPath = resolve(mcpEntry(runtimeDir.trim()));
  if (CONTROL_CHAR_PATTERN.test(entryPath) || !isExistingFile(entryPath)) return undefined;
  return entryPath;
}

function isMcpEnabledInSettings(settings: LandSettings, id: McpId): boolean {
  if (settings?.mcp?.enabled?.[id] !== true) return false;
  if (id === 'agentic-shield' && settings?.security?.shieldEnabled === false) return false;
  return true;
}

function normalizeRequestedIds(raw: readonly McpId[]): McpId[] {
  const seen = new Set<McpId>();
  const ids: McpId[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !MCP_ID_SET.has(item)) continue;
    const id = item as McpId;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function resolveEnabledMcpIds(settings: LandSettings, agentMcp?: AgentMcpOverride): McpId[] {
  if (agentMcp === false) return [];
  if (Array.isArray(agentMcp)) {
    return normalizeRequestedIds(agentMcp).filter((id) => isMcpEnabledInSettings(settings, id));
  }
  let requested: readonly McpId[] = MCP_IDS;
  if (typeof agentMcp === 'object' && agentMcp !== null) {
    const override = agentMcp as { readonly enabled?: boolean; readonly ids?: readonly McpId[] };
    if (override.enabled === false) return [];
    if (Array.isArray(override.ids)) {
      requested = normalizeRequestedIds(override.ids);
    }
  }
  return requested.filter((id) => isMcpEnabledInSettings(settings, id));
}

function buildServerEnv(cwd: string): Record<string, string> {
  const env: Record<string, string> = { LAND_WORKSPACE_CWD: cwd };
  const landHome = process.env.LAND_HOME?.trim();
  if (landHome && !CONTROL_CHAR_PATTERN.test(landHome)) {
    env.LAND_HOME = landHome;
  }
  return env;
}

function buildServerDefinition(entryPath: string, cwd: string, enabledIds: readonly McpId[]): McpServerDefinition {
  // mcp-stdio.ts reads process.argv[2] as an optional single McpId filter and uses process.cwd().
  // Passing `--cwd` would filter MCP_IDS down to an empty list until mcp-stdio.ts supports it.
  const args = enabledIds.length === 1 ? [entryPath, enabledIds[0]] : [entryPath];
  return {
    command: process.execPath,
    args,
    env: buildServerEnv(cwd),
  };
}

function safeRemove(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    /* Cleanup must remain idempotent and non-fatal during run teardown. */
  }
}

function writeTempMcpConfig(prefix: string, payload: unknown): TempConfigFile | undefined {
  const token = randomBytes(TEMP_FILE_RANDOM_BYTES).toString('hex');
  const filePath = join(tmpdir(), `land-mcp-${prefix}-${token}.json`);
  try {
    writeFileSync(filePath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    safeRemove(filePath);
    return undefined;
  }
  let cleaned = false;
  return {
    filePath,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      safeRemove(filePath);
    },
  };
}

function buildClaudeConfig(server: McpServerDefinition): McpLaunchConfig {
  return {
    args: ['--mcp-config', JSON.stringify({ mcpServers: { land: server } })],
  };
}

function buildCodexConfig(server: McpServerDefinition): McpLaunchConfig {
  const serializedArgs = `[${server.args.map(quoteTomlString).join(', ')}]`;
  const args = [
    '-c', `mcp_servers.land.command=${quoteTomlString(server.command)}`,
    '-c', `mcp_servers.land.args=${serializedArgs}`,
  ];
  for (const [key, value] of Object.entries(server.env)) {
    args.push('-c', `mcp_servers.land.env.${key}=${quoteTomlString(value)}`);
  }
  return { args };
}

function buildGeminiConfig(server: McpServerDefinition): McpLaunchConfig | undefined {
  const temp = writeTempMcpConfig('gemini', { mcpServers: { land: server } });
  if (!temp) return undefined;
  return {
    env: {
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: temp.filePath,
      LAND_MCP_CONFIG_PATH: temp.filePath,
      ...server.env,
    },
    cleanup: temp.cleanup,
  };
}

function buildAntigravityConfig(server: McpServerDefinition): McpLaunchConfig | undefined {
  const temp = writeTempMcpConfig('antigravity', { mcpServers: { land: server } });
  if (!temp) return undefined;
  return {
    env: {
      LAND_MCP_CONFIG_PATH: temp.filePath,
      ...server.env,
    },
    cleanup: temp.cleanup,
  };
}

/**
 * Builds provider-specific MCP launch arguments, minimal environment variables, and cleanup hooks.
 * Returns `undefined` when MCP is disabled, unconfigured, missing on disk, or unsupported (Ollama).
 */
export function buildMcpLaunchConfig(
  executor: Executor,
  cwd: string,
  runtimeDir: string,
  settings: LandSettings,
  agentMcp?: AgentMcpOverride,
): McpLaunchConfig | undefined {
  if (executor === 'ollama') return undefined;
  if (!isValidPathString(cwd)) return undefined;

  const enabledIds = resolveEnabledMcpIds(settings, agentMcp);
  if (enabledIds.length === 0) return undefined;

  const entryPath = resolveServerEntry(runtimeDir);
  if (!entryPath) return undefined;

  const server = buildServerDefinition(entryPath, cwd.trim(), enabledIds);

  switch (executor) {
    case 'claude':
      return buildClaudeConfig(server);
    case 'codex':
      return buildCodexConfig(server);
    case 'gemini':
      return buildGeminiConfig(server);
    case 'antigravity':
      return buildAntigravityConfig(server);
    default:
      return undefined;
  }
}
