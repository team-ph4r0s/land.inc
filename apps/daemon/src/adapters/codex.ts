import { readdirSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, win32 } from 'node:path';
import type { RateLimitWindow } from '@land/protocol';
import type { Store } from '../store.ts';
import { JsonlTail } from '../tail.ts';
import { clip, commandOutcome, describeTool, testOutcome } from '../activity.ts';

const RECENT_MS = 45 * 60_000;
const EVICT_AFTER_MS = 6 * 60 * 60_000;
const POLL_MS = 1_500;
const DISCOVER_MS = 5_000;

interface KnownRollout {
  path: string;
  title?: string;
}

interface Tracked {
  tail: JsonlTail;
  path: string;
  id: string;
  title?: string;
  titled: boolean;
  metadata?: Parameters<Store['update']>[1];
  /** Nothing has been read from the file yet. */
  fresh: boolean;
  /** Imported history, hidden until the thread gets new activity. */
  muted?: Rec;
  lastSeen: number;
}

type Rec = Record<string, unknown>;

function canonicalPath(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function projectName(path: string): string {
  return (path.includes('\\') ? win32.basename(path) : basename(path)) || path;
}

/**
 * Codex (CLI and desktop app) writes each thread as a "rollout" JSONL under
 * ~/.codex/sessions/YYYY/MM/DD/ and indexes threads in ~/.codex/state_*.sqlite.
 * We find rollouts from both places and tail them.
 */
export interface CodexAdapterOptions {
  onQuota?: (windows: RateLimitWindow[]) => void;
}

export class CodexAdapter {
  private home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  private files = new Map<string, Tracked>();
  private known = new Map<string, KnownRollout>();
  private lastDiscover = 0;
  private polling = false;
  private watching = false;
  private timer?: ReturnType<typeof setInterval>;
  private lastQuotaAt = -Infinity;

  private store: Store;
  private onQuota?: (windows: RateLimitWindow[]) => void;

  constructor(store: Store, options: CodexAdapterOptions = {}) {
    this.store = store;
    this.onQuota = options.onQuota;
  }

  start(): void {
    if (this.timer) return;
    if (!existsSync(this.home)) {
      console.log(`[codex] ${this.home} пока не найден, буду проверять автоматически`);
    } else {
      this.watching = true;
      console.log(`[codex] слежу за ${this.home}`);
    }
    void this.poll();
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = Date.now();
      if (!this.watching && existsSync(this.home)) {
        this.watching = true;
        console.log(`[codex] найден ${this.home}, начинаю следить`);
      }
      if (now - this.lastDiscover > DISCOVER_MS) {
        this.lastDiscover = now;
        await this.discover(now);
      }
      const quotaBatch: { latest?: { at: number; windows: RateLimitWindow[] } } = {};
      const captureQuota = (at: number, windows: RateLimitWindow[]) => {
        if (at < this.lastQuotaAt) return;
        if (!quotaBatch.latest || at >= quotaBatch.latest.at) {
          quotaBatch.latest = { at, windows };
        }
      };
      for (const t of this.files.values()) {
        const recs = t.tail.read() as Rec[];
        if (!recs.length) continue;
        t.lastSeen = now;
        if (t.fresh) {
          t.fresh = false;
          if (looksImported(recs)) {
            t.muted = recs[0];
            continue;
          }
        }
        if (t.muted) {
          // The user picked up an imported thread in Codex: it is a real agent now.
          this.apply(t, { ...t.muted, timestamp: recs[0].timestamp }, captureQuota);
          t.muted = undefined;
        }
        for (const rec of recs) this.apply(t, rec, captureQuota);
      }
      if (quotaBatch.latest) {
        this.lastQuotaAt = quotaBatch.latest.at;
        this.onQuota?.(quotaBatch.latest.windows);
      }
    } catch (err) {
      console.error('[codex] poll error:', err);
    } finally {
      this.polling = false;
    }
  }

  private async discover(now: number): Promise<void> {
    for (const [key, info] of await this.fromDatabase(now)) this.known.set(key, info);
    for (const path of walkRollouts(join(this.home, 'sessions'))) {
      const key = canonicalPath(path);
      if (!this.known.has(key)) this.known.set(key, { path });
    }

    for (const [key, info] of this.known) {
      if (this.files.has(key)) continue;
      let mtime: number;
      try {
        mtime = statSync(info.path).mtimeMs;
      } catch {
        this.known.delete(key);
        continue;
      }
      if (now - mtime > EVICT_AFTER_MS) {
        this.known.delete(key);
        continue;
      }
      if (now - mtime > RECENT_MS) continue;
      const id = 'codex:' + (basename(info.path, '.jsonl').match(/[0-9a-f-]{36}$/i)?.[0] ?? basename(info.path));
      this.files.set(key, {
        tail: new JsonlTail(info.path),
        path: info.path,
        id,
        title: info.title,
        titled: !!info.title,
        fresh: true,
        lastSeen: mtime,
      });
    }

    this.evict(now);
  }

  private evict(now: number): void {
    for (const [key, tracked] of this.files) {
      let mtime: number;
      try {
        mtime = statSync(tracked.path).mtimeMs;
      } catch {
        this.files.delete(key);
        this.known.delete(key);
        continue;
      }
      if (now - tracked.lastSeen > EVICT_AFTER_MS && now - mtime > EVICT_AFTER_MS) {
        this.files.delete(key);
        this.known.delete(key);
      }
    }
  }

  /** Recently updated threads from the Codex state database, if node:sqlite is available. */
  private async fromDatabase(now: number): Promise<Map<string, KnownRollout>> {
    const out = new Map<string, KnownRollout>();
    let files: string[];
    try {
      files = readdirSync(this.home).filter((f) => /^state_\d+\.sqlite$/.test(f));
    } catch {
      return out;
    }
    let sqlite: typeof import('node:sqlite');
    try {
      sqlite = await import('node:sqlite');
    } catch {
      return out;
    }
    for (const f of files) {
      try {
        const db = new sqlite.DatabaseSync(join(this.home, f), { readOnly: true });
        try {
          db.exec('PRAGMA busy_timeout = 1000');
          const rows = db.prepare('SELECT rollout_path, title, updated_at FROM threads WHERE archived = 0').all() as Rec[];
          for (const r of rows) {
            const rawUpdated = Number(r.updated_at);
            const updated = rawUpdated < 1e12 ? rawUpdated * 1000 : rawUpdated;
            if (Number.isFinite(updated) && now - updated < RECENT_MS && r.rollout_path) {
              const rawPath = String(r.rollout_path);
              const fullPath = isAbsolute(rawPath) ? rawPath : resolve(this.home, rawPath);
              out.set(canonicalPath(fullPath), { path: fullPath, title: typeof r.title === 'string' ? r.title : undefined });
            }
          }
        } finally {
          db.close();
        }
      } catch {
        // Schema changed or the database is locked; the sessions folder scan still works.
      }
    }
    return out;
  }

  private apply(t: Tracked, rec: Rec, onQuotaCandidate?: (at: number, windows: RateLimitWindow[]) => void): void {
    const at = Date.parse(typeof rec.timestamp === 'string' ? rec.timestamp : '') || Date.now();
    const p: Rec = asRecord(rec.payload);
    const id = t.id;

    // The agent went home after a quiet spell. Only real work brings it back, with the
    // metadata it had; bookkeeping (token counts, turn context) just updates what we know.
    if (rec.type === 'event_msg' && p.type === 'token_count') {
      const windows = parseCodexRateLimits(p.rate_limits);
      if (windows.length > 0) {
        if (onQuotaCandidate) {
          onQuotaCandidate(at, windows);
        } else if (at >= this.lastQuotaAt) {
          this.lastQuotaAt = at;
          this.onQuota?.(windows);
        }
      }
      return;
    }
    const missing = rec.type !== 'session_meta' && !this.store.has(id);
    if (missing && !wakesAgent(rec)) {
      if (rec.type === 'turn_context') t.metadata = { ...t.metadata, ...contextPatch(p) };
      return;
    }
    if (missing) this.store.update(id, t.metadata ?? { source: 'codex', title: t.title ? clip(t.title, 48) : 'Codex' }, at);

    switch (rec.type) {
      case 'session_meta':
      case 'turn_context': {
        const patch = contextPatch(p);
        if (rec.type === 'session_meta') {
          patch.startedAt = at;
          patch.title = t.title ? clip(t.title, 48) : 'Codex';
        }
        t.metadata = { ...t.metadata, ...patch };
        this.store.update(id, patch, at);
        return;
      }
      case 'response_item':
        return this.responseItem(t, p, at);
      case 'event_msg':
        switch (p.type) {
          case 'task_started':
            return this.store.newTurn(id, 'Взялся за задачу', at);
          case 'task_complete':
          case 'turn_aborted':
            return this.store.turnEnd(id, at);
          case 'exec_approval_request':
          case 'apply_patch_approval_request':
            return this.store.waiting(id, 'Ждёт вашего разрешения', at);
          case 'request_user_input':
            return this.store.waiting(id, 'Задаёт вам вопрос', at);
        }
    }
  }

  private responseItem(t: Tracked, p: Rec, at: number): void {
    const id = t.id;
    switch (p.type) {
      case 'message': {
        const text = messageText(p);
        if (!text) return;
        if (p.role === 'user') {
          if (!t.titled) {
            this.store.update(id, { source: 'codex', title: clip(text, 48) }, at);
            t.metadata = { ...t.metadata, source: 'codex', title: clip(text, 48) };
            t.titled = true;
          }
          this.store.log(id, { at, kind: 'user', text });
          this.store.newTurn(id, 'Читает задачу', at);
        } else if (p.role === 'assistant') {
          this.store.log(id, { at, kind: 'assistant', text });
        }
        return;
      }
      case 'reasoning':
        return this.store.thinking(id, 'Размышляет', at);
      case 'function_call':
      case 'custom_tool_call': {
        let input: Rec = {};
        try {
          if (typeof p.arguments === 'string') input = JSON.parse(p.arguments);
          else if (typeof p.input === 'string') input = { code: p.input }; // code-mode `exec` and apply_patch send raw text
          else if (p.input && typeof p.input === 'object' && !Array.isArray(p.input)) input = p.input as Rec;
        } catch {
          // not JSON: leave the input empty
        }
        const name = typeof p.name === 'string' ? p.name : 'tool';
        const callId = typeof p.call_id === 'string' ? p.call_id : undefined;
        const { activity, detail, test } = describeTool(name, input);
        return this.store.tool(id, name, activity, detail, at, test, callId);
      }
      case 'local_shell_call': {
        const action = asRecord(p.action);
        const callId = typeof p.call_id === 'string' ? p.call_id : undefined;
        const { activity, detail } = describeTool('local_shell', { command: action.command });
        return this.store.tool(id, 'local_shell', activity, detail, at, false, callId);
      }
      case 'web_search_call': {
        const query = asRecord(p.action).query;
        const callId = typeof p.call_id === 'string' ? p.call_id : undefined;
        return this.store.tool(id, 'web_search', 'web', `Гуглит «${clip(typeof query === 'string' ? query : '', 40)}»`, at, false, callId);
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const callId = typeof p.call_id === 'string' ? p.call_id : undefined;
        return this.store.toolDone(id, at, commandOutcome(outputText(p.output)) ?? testOutcome(outputText(p.output)), callId);
      }
    }
  }
}

function contextPatch(p: Rec): Parameters<Store['update']>[1] {
  const patch: Parameters<Store['update']>[1] = { source: 'codex' };
  if (typeof p.cwd === 'string') {
    patch.cwd = p.cwd;
    patch.project = projectName(p.cwd);
  }
  // The model can change between turns, so every turn_context updates it.
  if (typeof p.model === 'string') {
    patch.model = p.model;
    patch.role = p.model === 'codex-auto-review' ? 'reviewer' : 'worker';
  }
  if (typeof p.effort === 'string') patch.effort = p.effort;
  return patch;
}

/** Tool output is a string or a list of content parts, depending on the tool. */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map((c) => { const record = asRecord(c); return typeof record.text === 'string' ? record.text : ''; }).join('\n');
  return '';
}

/** Text of a message item, or '' for empty messages and injected context (AGENTS.md, environment). */
function messageText(p: Rec): string {
  const text = (Array.isArray(p.content) ? p.content : [])
    .map((c) => asRecord(c).text)
    .filter((s: unknown) => typeof s === 'string')
    .join('\n');
  if (!text.trim() || /^\s*<(environment_context|user_instructions|permissions)/.test(text) || text.startsWith('# AGENTS.md')) return '';
  return text;
}

const WAKING_ITEMS = new Set(['reasoning', 'function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call']);
const WAKING_EVENTS = new Set(['task_started', 'exec_approval_request', 'apply_patch_approval_request', 'request_user_input']);

/** Records that mean the agent is working (or needs the user) again. */
function wakesAgent(rec: Rec): boolean {
  const p: Rec = asRecord(rec.payload);
  if (rec.type === 'event_msg') return typeof p.type === 'string' && WAKING_EVENTS.has(p.type);
  if (rec.type !== 'response_item') return false;
  return (typeof p.type === 'string' && WAKING_ITEMS.has(p.type)) || (p.type === 'message' && !!messageText(p));
}

/**
 * Codex Desktop can import other agents' history (e.g. Claude Code sessions):
 * such a rollout is marked as imported or packs multiple whole turns inside
 * a few milliseconds, while a single fast real turn should still appear.
 */
function looksImported(recs: Rec[]): boolean {
  if (recs[0]?.type !== 'session_meta') return false;
  if (asRecord(recs[0].payload).source === 'import') return true;
  const start = Date.parse(typeof recs[0].timestamp === 'string' ? recs[0].timestamp : '');
  const last = recs[recs.length - 1];
  const end = Date.parse(typeof last.timestamp === 'string' ? last.timestamp : '');
  let completedTurns = 0;
  for (const r of recs) {
    if (r.type === 'event_msg' && asRecord(r.payload).type === 'task_complete') completedTurns++;
  }
  return completedTurns >= 2 && Number.isFinite(start) && Number.isFinite(end) && end - start >= 0 && end - start < 200;
}

function parseCodexRateLimits(raw: unknown): RateLimitWindow[] {
  const rl = asRecord(raw);
  const windows: RateLimitWindow[] = [];
  for (const [slot, id, label] of [['primary', 'codex-5h', 'Окно 5 ч'], ['secondary', 'codex-7d', 'Неделя']] as const) {
    const bucket = asRecord(rl[slot]);
    const pct = bucket.used_percent;
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0) continue;
    const rawReset = bucket.resets_at;
    const resetsAt = typeof rawReset === 'number' && Number.isFinite(rawReset)
      ? (rawReset < 1e12 ? rawReset * 1000 : rawReset)
      : undefined;
    windows.push({
      id,
      label,
      usedPercent: Math.min(100, Math.round(pct)),
      unit: 'percent',
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      source: 'cli-live',
    });
  }
  return windows;
}

function asRecord(value: unknown): Rec { return value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : {}; }

function walkRollouts(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => /rollout-.*\.jsonl$/.test(f))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}
