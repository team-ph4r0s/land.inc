import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, win32 } from 'node:path';
import type { Store } from '../store.ts';
import { JsonlTail } from '../tail.ts';
import { clip, describeTool } from '../activity.ts';

/** Sessions untouched for longer than this are not brought into the office. */
const RECENT_MS = 45 * 60_000;
const EVICT_AFTER_MS = 6 * 60 * 60_000;
const POLL_MS = 1_000;

interface Tracked {
  tail: JsonlTail;
  id: string;
  parentId?: string;
  /** Last known title, to bring back an agent that left after a quiet spell. */
  title?: string;
  titled: boolean;
  sidechainTitled?: boolean;
  lastSeen: number;
}

type Rec = Record<string, unknown>;

/**
 * Claude Code (CLI, IDE, and the Code tab of Claude Desktop) appends every
 * session to ~/.claude/projects/<project>/<session>.jsonl as it runs, and
 * subagents to <session>/subagents/agent-*.jsonl. We tail those files.
 */
export class ClaudeAdapter {
  private root: string;
  private files = new Map<string, Tracked>();
  private watching = false;
  private timer?: ReturnType<typeof setInterval>;

  private store: Store;

  constructor(store: Store) {
    this.store = store;
    const base = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    this.root = join(base, 'projects');
  }

  start(): void {
    if (this.timer) return;
    if (!existsSync(this.root)) {
      console.log(`[claude] ${this.root} пока не найден, буду проверять автоматически`);
    } else {
      this.watching = true;
      console.log(`[claude] слежу за ${this.root}`);
    }
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private poll(): void {
    const now = Date.now();
    if (!this.watching && existsSync(this.root)) {
      this.watching = true;
      console.log(`[claude] найден ${this.root}, начинаю следить`);
    }
    const discovered = new Set<string>();
    for (const path of this.discover()) {
      discovered.add(path);
      let tracked = this.files.get(path);
      if (!tracked) {
        let mtime: number;
        try {
          mtime = statSync(path).mtimeMs;
        } catch {
          continue;
        }
        if (now - mtime > RECENT_MS) continue;
        tracked = this.track(path, mtime);
      }
      const recs = tracked.tail.read() as Rec[];
      if (recs.length) tracked.lastSeen = now;
      for (const rec of recs) this.apply(tracked, rec);
    }
    this.evict(now, discovered);
  }

  private evict(now: number, discovered: Set<string>): void {
    for (const [path, tracked] of this.files) {
      if (!discovered.has(path)) {
        this.files.delete(path);
        continue;
      }
      if (now - tracked.lastSeen <= EVICT_AFTER_MS) continue;
      let mtime: number;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        this.files.delete(path);
        continue;
      }
      if (now - mtime > EVICT_AFTER_MS) this.files.delete(path);
    }
  }

  private *discover(): Generator<string> {
    for (const project of safeDir(this.root)) {
      if (!project.isDirectory()) continue;
      const dir = join(this.root, project.name);
      for (const entry of safeDir(dir)) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) yield join(dir, entry.name);
        else if (entry.isDirectory()) {
          const sub = join(dir, entry.name, 'subagents');
          for (const f of safeDir(sub)) if (f.isFile() && f.name.endsWith('.jsonl')) yield join(sub, f.name);
        }
      }
    }
  }

  private track(path: string, mtime = Date.now()): Tracked {
    const name = basename(path, '.jsonl');
    const isSub = basename(join(path, '..')) === 'subagents';
    let tracked: Tracked;
    if (isSub) {
      const sessionId = basename(join(path, '..', '..'));
      tracked = { tail: new JsonlTail(path), id: `${sessionId}:${name}`, parentId: sessionId, titled: false, lastSeen: mtime };
      const meta = readMeta(path.replace(/\.jsonl$/, '.meta.json'));
      if (meta) {
        this.store.update(tracked.id, { source: 'claude', parentId: sessionId, title: meta }, mtime);
        tracked.title = meta;
        tracked.titled = true;
      }
    } else {
      tracked = { tail: new JsonlTail(path), id: name, titled: false, lastSeen: mtime };
    }
    this.files.set(path, tracked);
    return tracked;
  }

  private apply(t: Tracked, rec: Rec): void {
    const at = Date.parse(typeof rec.timestamp === 'string' ? rec.timestamp : '') || Date.now();
    // Older Claude Code versions inline subagent turns into the parent transcript.
    let id = t.id;
    let parentId = t.parentId;
    if (rec.isSidechain && !t.parentId) {
      parentId = t.id;
      id = `${t.id}:sidechain`;
    }
    const isMain = id === t.id;

    if (rec.type === 'custom-title' || rec.type === 'agent-name' || rec.type === 'summary') {
      const title = rec.customTitle ?? rec.agentName ?? rec.summary;
      if (typeof title === 'string' && !t.parentId && isMain) {
        t.title = clip(title, 48);
        this.store.update(id, { source: 'claude', title: t.title }, at);
        t.titled = true;
      }
      return;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') return;

    const patch: Parameters<Store['update']>[1] = { source: 'claude', ...(parentId ? { parentId } : {}) };
    if (typeof rec.cwd === 'string') {
      patch.cwd = rec.cwd;
      patch.project = projectName(rec.cwd);
    }
    const message = asRec(rec.message);
    if (typeof message.model === 'string' && !message.model.startsWith('<')) patch.model = message.model;
    if (typeof rec.effort === 'string') patch.effort = rec.effort;
    if (!this.store.has(id)) {
      patch.startedAt = at;
      if (isMain && t.title) patch.title = t.title;
    }
    this.store.update(id, patch, at);

    const content = message.content;
    const blocks: Rec[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content.map(asRec) : [];

    if (rec.type === 'user') {
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
          this.store.toolDone(id, at, b.is_error !== true, callId);
        } else if (b.type === 'text' && !rec.isMeta && isHumanText(b.text)) {
          if (b.text.startsWith('[Request interrupted')) {
            this.store.turnEnd(id, at);
            continue;
          }
          const isPrompt = !rec.toolUseResult;
          if (isPrompt && isMain && !t.titled) {
            t.title = clip(b.text, 48);
            this.store.update(id, { source: 'claude', title: t.title }, at);
            t.titled = true;
          } else if (isPrompt && !isMain && !t.sidechainTitled) {
            this.store.update(id, { source: 'claude', title: clip(b.text, 48) }, at);
            t.sidechainTitled = true;
          }
          this.store.log(id, { at, kind: 'user', text: b.text });
          if (isPrompt) this.store.newTurn(id, 'Читает задачу', at);
          else this.store.thinking(id, 'Читает задачу', at);
        }
      }
      return;
    }

    for (const b of blocks) {
      if (b.type === 'tool_use' && typeof b.name === 'string') {
        const { activity, detail, test } = describeTool(b.name, asRec(b.input));
        const callId = typeof b.id === 'string' ? b.id : undefined;
        this.store.tool(id, b.name, activity, detail, at, test, callId);
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        this.store.log(id, { at, kind: 'assistant', text: b.text });
      } else if (b.type === 'thinking') {
        this.store.thinking(id, 'Размышляет', at);
      }
    }
    if (message.stop_reason === 'end_turn') this.store.turnEnd(id, at);
  }
}

function projectName(path: string): string {
  return (path.includes('\\') ? win32.basename(path) : basename(path)) || path;
}

function isHumanText(text: unknown): text is string {
  if (typeof text !== 'string' || !text.trim()) return false;
  // Slash-command wrappers, system reminders, hook output and similar plumbing.
  return !/^\s*<[a-z-]+[ >]/i.test(text) && !text.startsWith('Caveat:');
}

function asRec(value: unknown): Rec { return value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : {}; }

function readMeta(path: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8'));
    const label = meta.description ?? meta.agentType ?? meta.name;
    return typeof label === 'string' ? clip(label, 48) : undefined;
  } catch {
    return undefined;
  }
}

function safeDir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
