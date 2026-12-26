import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from '../store.ts';
import { stripAnsi } from '../ansi.ts';
import { JsonlTail } from '../tail.ts';
import { clip, commandOutcome, describeTool, testOutcome } from '../activity.ts';

const RECENT_MS = 45 * 60_000;
const EVICT_AFTER_MS = 6 * 60 * 60_000;
const METADATA_TTL_MS = 5_000;

let sqliteModule: typeof import('node:sqlite') | null = null;
try {
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

type Metadata = { cwd?: string; project?: string; parentId?: string };

interface TrackedSession {
  tail: JsonlTail;
  sessionId: string;
  lastSeen: number;
}

function workspacePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const uri = new URL(value);
    if (uri.protocol !== 'file:') return undefined;
    return fileURLToPath(uri);
  } catch { return undefined; }
}

function projectName(path: string): string {
  return (path.includes('\\') ? win32.basename(path) : basename(path)) || path;
}

function decodeArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    if (typeof v !== 'string') return [key, v];
    v = stripAnsi(v);
    if (typeof v !== 'string' || !v.startsWith('"')) return [key, v];
    try { const decoded = JSON.parse(v); return [key, typeof decoded === 'string' ? decoded : v]; } catch { return [key, v]; }
  }));
}

// Antigravity's generated transcript is an implementation detail, not a public API.
// Only sessions with a recently updated transcript enter the office.
export class AntigravityAdapter {
  private readonly root: string;
  private readonly files = new Map<string, TrackedSession>();
  private readonly store: Store;
  private readonly dbPath: string;
  private readonly metadata = new Map<string, { at: number; value: Metadata }>();
  private polling = false;
  private timer?: ReturnType<typeof setInterval>;
  constructor(store: Store, root = join(homedir(), '.gemini', 'antigravity', 'brain')) {
    this.store = store;
    this.root = root;
    this.dbPath = join(dirname(root), 'conversation_summaries.db');
  }
  start(): void {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), 1000);
    this.timer.unref();
  }
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  poll(): void {
    if (this.polling) return;
    this.polling = true;
    try {
      let dirs;
      try { dirs = readdirSync(this.root, { withFileTypes: true }); } catch {
        this.evict(Date.now(), new Set());
        return;
      }
      const now = Date.now();
      const activePaths = new Set<string>();
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const path = join(this.root, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
        let tracked = this.files.get(path);
        if (!tracked) {
          let mtime: number;
          try {
            mtime = statSync(path).mtimeMs;
            if (now - mtime > RECENT_MS) continue;
          } catch { continue; }
          tracked = { tail: new JsonlTail(path), sessionId: dir.name, lastSeen: mtime };
          this.files.set(path, tracked);
        }
        activePaths.add(path);
        try {
          const records = tracked.tail.read();
          if (records.length) {
            tracked.lastSeen = now;
            const meta = this.readMetadata(dir.name);
            for (const record of records) this.apply(`antigravity:${dir.name}`, record, meta);
          }
        } catch { /* A transcript can disappear or be replaced during a poll. */ }
      }
      this.evict(now, activePaths);
    } finally {
      this.polling = false;
    }
  }
  private evict(now: number, activePaths: Set<string>): void {
    for (const [path, tracked] of this.files) {
      if (!activePaths.has(path)) {
        this.files.delete(path);
        this.metadata.delete(tracked.sessionId);
        continue;
      }
      if (now - tracked.lastSeen <= EVICT_AFTER_MS) continue;
      let mtime: number;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        this.files.delete(path);
        this.metadata.delete(tracked.sessionId);
        continue;
      }
      if (now - mtime > EVICT_AFTER_MS) {
        this.files.delete(path);
        this.metadata.delete(tracked.sessionId);
      }
    }
    for (const [id, entry] of this.metadata) {
      if (now - entry.at > EVICT_AFTER_MS) this.metadata.delete(id);
    }
  }
  private readMetadata(id: string): Metadata {
    const cached = this.metadata.get(id);
    if (cached && Date.now() - cached.at < METADATA_TTL_MS) return cached.value;
    let value: Metadata = {};
    if (sqliteModule && existsSync(this.dbPath)) {
      try {
        const db = new sqliteModule.DatabaseSync(this.dbPath, { readOnly: true });
        try {
          db.exec('PRAGMA busy_timeout = 1000');
          const row = db.prepare('SELECT workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(id);
          if (row) {
            const uris: unknown = JSON.parse(String(row.workspace_uris));
            const cwd = Array.isArray(uris) ? uris.map(workspacePath).find(Boolean) : undefined;
            const parent = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '';
            value = { ...(cwd ? { cwd, project: projectName(cwd) } : {}), ...(parent && parent !== id ? { parentId: `antigravity:${parent}` } : {}) };
          }
        } finally { db.close(); }
      } catch { value = cached?.value ?? {}; }
    } else {
      value = cached?.value ?? {};
    }
    this.metadata.set(id, { at: Date.now(), value });
    return value;
  }
  private apply(id: string, value: unknown, metadata: Metadata): void {
    if (!value || typeof value !== 'object') return;
    const r = { ...value } as Record<string, unknown>;
    if (typeof r.content === 'string') r.content = stripAnsi(r.content);
    const type = r.type;
    if (typeof type !== 'string' || !['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC'].includes(type)) return;
    const at = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    if (!Number.isFinite(at)) return;
    const contextCwd = type === 'USER_INPUT' && typeof r.content === 'string' ? r.content.match(/^Command Working Directory:\s*(.+)$/im)?.[1]?.trim() : undefined;
    const cwd = metadata.cwd ?? contextCwd;
    this.store.update(id, { source: 'antigravity', ...metadata, ...(cwd ? { cwd, project: projectName(cwd) } : {}) }, at);
    if (type === 'USER_INPUT' && typeof r.content === 'string' && r.content.trim()) {
      const content = r.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)?.[1]?.trim() || r.content.trim();
      this.store.update(id, { source: 'antigravity', title: clip(content, 48) }, at);
      this.store.log(id, { at, kind: 'user', text: content });
      this.store.newTurn(id, 'Читает задачу', at);
    } else if (type === 'PLANNER_RESPONSE') {
      this.store.thinking(id, 'Размышляет', at);
      const calls = Array.isArray(r.tool_calls) ? r.tool_calls : [];
      if (typeof r.content === 'string' && r.content.trim()) this.store.log(id, { at, kind: 'assistant', text: r.content.trim() });
      for (const call of calls) {
        if (!call || typeof call !== 'object' || Array.isArray(call)) continue;
        const callRecord = call as Record<string, unknown>;
        if (typeof callRecord.name !== 'string') continue;
        const { activity, detail, test } = describeTool(callRecord.name, decodeArgs(callRecord.args));
        const callId = typeof callRecord.id === 'string' && callRecord.id ? callRecord.id : undefined;
        this.store.tool(id, callRecord.name, activity, detail, at, test, callId);
      }
      // A response without tool calls is treated as a completed turn, heuristically.
      if (!calls.length && typeof r.content === 'string' && r.content.trim()) this.store.turnEnd(id, at);
    } else if (type === 'GENERIC' && r.status !== 'RUNNING') {
      const content = typeof r.content === 'string' ? r.content : '';
      const callId = typeof r.tool_call_id === 'string' && r.tool_call_id
        ? r.tool_call_id
        : typeof r.call_id === 'string' && r.call_id
          ? r.call_id
          : undefined;
      this.store.toolDone(id, at, commandOutcome(content) ?? testOutcome(content) ?? (r.status === 'ERROR' ? false : undefined), callId);
    }
  }
}
