import { maskSecrets } from './mcp.ts';
import { EventEmitter } from 'node:events';
import type { Activity, AgentState, LogEntry, ServerMessage } from '@land/protocol';

const LOG_LIMIT = 40;
/** Turn ended but no new record yet: the agent heads to the kitchen. */
const IDLE_AFTER_MS = 90_000;
/** A tool call without a result for this long is most likely a permission prompt. */
const WAIT_AFTER_MS = 12_000;
const DEFAULT_TOOL_KEY = 'default';
/** Tools that legitimately run for a long time and should not be mistaken for a prompt. */
const LONG_TOOLS = /^(Bash|PowerShell|Monitor|Agent|Task|WebSearch|WebFetch|shell|exec\b|exec_command|local_shell|container\.exec|spawn_agent|invoke_subagent|run_command|run_shell_command|wait|mcp__)/;
const LEAVE_AFTER_MS = 45 * 60_000;
const COMPLETED_LEAVE_AFTER_MS = 5 * 60_000;
const SUBAGENT_LEAVE_AFTER_MS = 2 * 60_000;
/**
 * A running tool or an open prompt keeps the agent in the office past the usual
 * timeout, but not forever: a session killed mid-prompt never writes a result.
 */
export const BUSY_LEAVE_AFTER_MS = 4 * 60 * 60_000;

interface PendingTool {
  name: string;
  at: number;
  test?: boolean;
  activity?: Activity;
  detail?: string;
}

interface Internal {
  state: AgentState;
  log: LogEntry[];
  pendingTools: Map<string, PendingTool>;
  /** Most recently started pending tool, retained for inspection compatibility. */
  readonly pendingTool: PendingTool | undefined;
  /** Set when the transcript says the turn ended (or a hook said so). */
  turnEnded: boolean;
  /** Activity forced by a hook, e.g. a permission prompt; cleared by the next record. */
  hookWait?: string;
}

export type AgentPatch = Partial<Omit<AgentState, 'id' | 'source'>> & { source: AgentState['source'] };

export interface StoreOptions {
  onActivity?: (agentId: string) => void;
}

/** What an agent that went home is remembered by, so it comes back as itself. */
type Identity = Pick<AgentState, 'title' | 'project' | 'cwd' | 'parentId' | 'model' | 'taskId' | 'effort'>;
const DEPARTED_LIMIT = 500;

function latestPendingToolEntry(tools: Map<string, PendingTool>): [string, PendingTool] | undefined {
  let latest: [string, PendingTool] | undefined;
  for (const entry of tools) {
    if (!latest || entry[1].at >= latest[1].at) latest = entry;
  }
  return latest;
}

function latestPendingTool(tools: Map<string, PendingTool>): PendingTool | undefined {
  return latestPendingToolEntry(tools)?.[1];
}

/**
 * Holds every agent the adapters have seen and turns raw transcript facts into
 * office activities. Adapters only report what happened; time-based transitions
 * (idle, waiting, leaving) are applied here on a timer.
 */
export class Store extends EventEmitter<{ message: [ServerMessage]; activity: [string] }> {
  private agents = new Map<string, Internal>();
  private departed = new Map<string, Identity>();
  onActivity?: (agentId: string) => void;

  constructor(options: StoreOptions = {}) {
    super();
    this.onActivity = options.onActivity;
    setInterval(() => this.tick(), 2_000).unref();
  }

  snapshot(): ServerMessage {
    const agents: AgentState[] = [];
    const logs: Record<string, LogEntry[]> = {};
    for (const a of this.agents.values()) {
      agents.push(a.state);
      logs[a.state.id] = a.log;
    }
    return { type: 'snapshot', agents, logs };
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  /** Create or update an agent. `at` is the transcript time of the fact being applied. */
  update(id: string, patch: AgentPatch, at = Date.now()): void {
    let a = this.agents.get(id);
    if (!a) {
      const pendingTools = new Map<string, PendingTool>();
      a = {
        state: {
          id,
          source: patch.source,
          title: 'Агент',
          project: '',
          cwd: '',
          activity: 'think',
          detail: '',
          startedAt: at,
          updatedAt: at,
        },
        log: [],
        pendingTools,
        get pendingTool(): PendingTool | undefined {
          return latestPendingTool(pendingTools);
        },
        turnEnded: false,
      };
      // Whoever brings the agent back (a hook, a transcript record) may know only part
      // of it; start from what it was when it left.
      const known = this.departed.get(id);
      if (known) {
        Object.assign(a.state, known);
        this.departed.delete(id);
      }
      this.agents.set(id, a);
    }
    Object.assign(a.state, patch, {
      ...(typeof patch.title === 'string' ? { title: maskSecrets(patch.title) } : {}),
      ...(typeof patch.detail === 'string' ? { detail: maskSecrets(patch.detail) } : {}),
    });
    a.state.updatedAt = Math.max(a.state.updatedAt, at);
    this.publish(a);
    this.notifyActivity(id);
  }

  /** Agent started a tool call. `test` marks a test run, whose outcome sets the mood. */
  tool(id: string, name: string, activity: Activity, detail: string, at: number, test = false, callId?: string): void {
    const a = this.agents.get(id);
    if (!a) return;
    const key = callId && callId.length > 0 ? callId : DEFAULT_TOOL_KEY;
    a.pendingTools.delete(key);
    a.pendingTools.set(key, { name, at, test, activity, detail });
    a.turnEnded = false;
    a.hookWait = undefined;
    this.setActivity(a, activity, detail, at);
    this.log(id, { at, kind: 'tool', text: detail });
  }

  /** A pending tool returned; `ok` is its success when the transcript tells. */
  toolDone(id: string, at: number, ok?: boolean, callId?: string): void {
    const a = this.agents.get(id);
    if (!a) return;
    const finished = this.takePendingTool(a.pendingTools, callId);
    if (finished?.test && ok !== undefined) {
      a.state.mood = ok ? 'cool' : 'fail';
      a.state.moodAt = at;
    }
    const wasBash = finished ? finished.activity === 'bash' : !callId && a.state.activity === 'bash';
    if (ok === false && wasBash) a.state.fireAt = at;
    a.hookWait = undefined;
    if (a.state.activity === 'wait') {
      const remaining = latestPendingTool(a.pendingTools);
      if (remaining) this.setActivity(a, remaining.activity ?? 'think', remaining.detail ?? 'Продолжает работу', at);
      else this.setActivity(a, 'think', 'Обдумывает результат', at);
    } else {
      this.touch(a, at);
    }
  }

  /**
   * The user sent a new prompt. Anything still pending belongs to an earlier turn
   * that never finished (the session was killed mid-tool), so it is dropped.
   *
   * The same prompt can arrive twice, from the UserPromptSubmit hook and later from
   * the transcript poll. A tool that started after the prompt belongs to this very
   * turn, so a late copy of the prompt must leave it, and the activity, alone.
   */
  newTurn(id: string, detail: string, at: number): void {
    const a = this.agents.get(id);
    if (!a) return;
    const latest = latestPendingTool(a.pendingTools);
    if (latest && latest.at >= at) return this.touch(a, at);
    a.pendingTools.clear();
    this.thinking(id, detail, at);
  }

  /** The model kept reasoning: back to the desk. */
  thinking(id: string, detail: string, at: number): void {
    const a = this.agents.get(id);
    if (!a) return;
    a.turnEnded = false;
    a.hookWait = undefined;
    this.setActivity(a, 'think', detail, at);
  }

  turnEnd(id: string, at: number): void {
    const a = this.agents.get(id);
    if (!a) return;
    a.turnEnded = true;
    a.pendingTools.clear();
    a.hookWait = undefined;
    this.setActivity(a, 'idle', 'Ждёт следующую задачу', at);
  }

  /** Explicit "needs the user" signal (Codex approval request, Claude Notification hook). */
  waiting(id: string, detail: string, at: number): void {
    const a = this.agents.get(id);
    if (!a) return;
    a.hookWait = detail;
    this.setActivity(a, 'wait', detail, at);
  }

  log(id: string, entry: LogEntry): void {
    const a = this.agents.get(id);
    if (!a || typeof entry.text !== 'string' || !entry.text) return;
    entry = { ...entry, text: maskSecrets(entry.text) };
    const limit = entry.kind === 'user' || entry.kind === 'assistant' ? 200_000 : 4_000;
    entry = { ...entry, text: entry.text.length > limit ? entry.text.slice(0, limit) + '\n[Достигнут лимит сообщения]' : entry.text };
    a.log.push(entry);
    if (a.log.length > LOG_LIMIT) a.log.shift();
    this.emit('message', { type: 'log', id, entry });
    this.notifyActivity(id);
  }

  remove(id: string): void {
    const a = this.agents.get(id);
    if (!a) return;
    const { title, project, cwd, parentId, model, taskId, effort } = a.state;
    this.departed.set(id, {
      title,
      project,
      cwd,
      parentId,
      model,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(effort !== undefined ? { effort } : {}),
    });
    if (this.departed.size > DEPARTED_LIMIT) {
      const oldest = this.departed.keys().next().value;
      if (oldest !== undefined) this.departed.delete(oldest);
    }
    this.agents.delete(id);
    this.emit('message', { type: 'remove', id });
  }

  private takePendingTool(tools: Map<string, PendingTool>, callId?: string): PendingTool | undefined {
    if (callId && callId.length > 0) {
      const match = tools.get(callId);
      if (match) tools.delete(callId);
      return match;
    }
    const fallback = tools.get(DEFAULT_TOOL_KEY);
    if (fallback) {
      tools.delete(DEFAULT_TOOL_KEY);
      return fallback;
    }
    const latest = latestPendingToolEntry(tools);
    if (!latest) return undefined;
    tools.delete(latest[0]);
    return latest[1];
  }

  private setActivity(a: Internal, activity: Activity, detail: string, at: number): void {
    a.state.activity = activity;
    a.state.detail = maskSecrets(detail);
    this.touch(a, at);
  }

  private touch(a: Internal, at: number): void {
    a.state.updatedAt = Math.max(a.state.updatedAt, at);
    this.publish(a);
    this.notifyActivity(a.state.id);
  }

  private notifyActivity(id: string): void {
    this.emit('activity', id);
    if (!this.onActivity) return;
    try {
      this.onActivity(id);
    } catch (err) {
      console.error(`[store] onActivity error for ${id}:`, err);
    }
  }

  private publish(a: Internal): void {
    this.emit('message', { type: 'upsert', agent: { ...a.state } });
  }

  private tick(): void {
    const now = Date.now();
    for (const a of [...this.agents.values()]) {
      const quiet = now - a.state.updatedAt;
      const busy = a.pendingTools.size > 0 || !!a.hookWait;
      const leaveAfter = busy ? BUSY_LEAVE_AFTER_MS : a.turnEnded ? COMPLETED_LEAVE_AFTER_MS : a.state.parentId ? SUBAGENT_LEAVE_AFTER_MS : LEAVE_AFTER_MS;
      if (quiet > leaveAfter) {
        this.remove(a.state.id);
        continue;
      }
      let waitingTool: PendingTool | undefined;
      if (!a.hookWait && a.state.activity !== 'wait') {
        for (const tool of a.pendingTools.values()) {
          if (now - tool.at > WAIT_AFTER_MS && !LONG_TOOLS.test(tool.name)) {
            waitingTool = tool;
            break;
          }
        }
      }
      if (waitingTool) {
        a.state.activity = 'wait';
        a.state.detail = `Ждёт разрешения: ${waitingTool.name}`;
        this.publish(a);
      } else if (a.pendingTools.size === 0 && !a.turnEnded && a.state.activity !== 'idle' && a.state.activity !== 'wait' && quiet > IDLE_AFTER_MS) {
        a.state.activity = 'idle';
        a.state.detail = 'Перерыв';
        this.publish(a);
      }
    }
  }
}
