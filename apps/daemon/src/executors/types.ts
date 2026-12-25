import type {
  AdvancedSettings,
  Executor as ExecutorId,
  ModelOption,
  ProviderAuthMode,
  ProviderAuthState,
  RateLimitWindow,
  Task,
  TaskUsage,
} from '@land/protocol';

/** What to start: the CLI itself, or e.g. `node fake-cli.mjs` in tests. */
export interface Command {
  command: string;
  /** Put before the executor's own arguments. */
  args: string[];
}

export interface ExecutorStatus {
  available: boolean;
  models: ModelOption[];
  /** Why it is unavailable, or what to do about it. */
  note?: string;
}

export interface AuthCheckResult {
  state: ProviderAuthState;
  authMode?: ProviderAuthMode;
  detail?: string;
}

/** How a finished run went, judged from its exit code and output. */
export interface RunResult {
  ok: boolean;
  text?: string;
  /** The CLI lost its sign-in: the board drops its cached status. */
  signedOut?: boolean;
  /** The provider rejected the run with a rate-limit or quota error (429). */
  rateLimited?: boolean;
  /** Suggested cooldown duration extracted from CLI error text, in milliseconds. */
  retryAfterMs?: number;
  /** Passive token/cost usage emitted by the official CLI during this run. */
  usage?: TaskUsage;
  /** Passive rate-limit windows emitted by the official CLI during this run. */
  rateLimitWindows?: RateLimitWindow[];
}

/** Reads one run's output as it streams in. */
export interface OutputParser {
  onStdout(chunk: string): void;
  /** Emits parsed human-readable text deltas for live streaming instead of raw JSONL wire dumps. */
  onStreamDelta?: (delta: string) => void;
  /** Optional hook so the task board can subscribe to parsed text deltas cleanly. */
  bindStreamDelta?: (emit: (delta: string) => void) => void;
  /** The latest agent message so far, kept for a cancelled run. */
  last(): string | undefined;
  finish(code: number | null, stdout: string, stderr: string): RunResult;
}

/** Temporary CLI arguments and environment prepared for MCP helpers during one run. */
export interface McpLaunchConfig {
  args?: string[];
  env?: Record<string, string>;
  cleanup?: () => void;
}

/** Native streaming handle for HTTP providers that do not spawn a child process. */
export interface HttpRunHandle {
  start(onDelta: (delta: string) => void, onDone: (result: RunResult) => void, signal: AbortSignal): void;
}

export interface PrepareExtras {
  advanced?: AdvancedSettings;
  mcpConfig?: McpLaunchConfig;
}

export interface PreparedRun {
  args: string[];
  /** Serialized input when the CLI expects a protocol rather than plain text. */
  stdin?: string;
  /** Extra environment variables merged into the process environment for this run. */
  env?: Record<string, string>;
  /** Known before the start when the CLI accepts a session id (Claude). */
  agentId?: string;
  output: OutputParser;
  /** Releases temporary launch resources once the run finishes or fails to start. */
  cleanup?: () => void;
  /** HTTP streaming runner used when the provider does not spawn a CLI child process. */
  httpRun?: HttpRunHandle;
}

/**
 * One coding agent the board can hand tasks to. It knows where its CLI lives (or how to reach its HTTP API),
 * which models it offers, how to prepare a run, and how to read the result.
 * Everything that reaches the command line comes from a validated task.
 */
export interface Executor {
  readonly id: ExecutorId;
  status(catalogModels?: ModelOption[]): ExecutorStatus;
  statusAsync?(catalogModels?: ModelOption[]): Promise<ExecutorStatus>;
  checkAuthAsync?(): Promise<AuthCheckResult>;
  streamMode?: 'parsed' | 'raw';
  capabilities?(): string[];
  command(): Command | undefined;
  /** Forget CLI discovery after the user installs or updates an agent. */
  refresh?(): void;
  /**
   * `onAgent` reports an agent id learned from the output (Codex prints its thread id).
   * With `resume`, the run continues that agent session instead of starting a new one.
   */
  prepare(
    task: Task,
    onAgent: (agentId: string) => void,
    resume?: string,
    captureLimit?: number,
    extras?: PrepareExtras,
  ): PreparedRun;
  /** The CLI's own session id for an office agent id, if this executor can resume it. */
  sessionOf?(agentId: string): string | undefined;
  /** Folders this agent worked in recently, with the time of last use. */
  projects?(): [string, number][];
}
