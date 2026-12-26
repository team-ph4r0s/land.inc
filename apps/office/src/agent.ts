import { Container, Graphics, Rectangle, Text } from 'pixi.js';
import { describeModel, type Activity, type Appearance, type AgentState, type Mood } from '@land/protocol';
import { drawCharacter, KIND_SCALE, parseHexColor, type Look } from './character';
import { depth, iso } from './iso';
import { findPath, type Tile } from './layout';

const SPEED = 2.6; // tiles per second
const SKIN = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac];
const HAIR = [0x2b1d14, 0x5a3825, 0xb5651d, 0x1c1c1c, 0xd4a017, 0x8e44ad, 0x7f8c8d];

export const SOURCE_COLOR: Record<AgentState['source'], number> = {
  claude: 0xd97757,
  codex: 0x10a37f,
  antigravity: 0x4285f4,
  gemini: 0x3b7dd8,
  ollama: 0x3d8b6c,
  devin: 0x2a5c6b,
  demo: 0x7c6ff0,
};

/** Type-compatible ASCII fallback map; canvas badges are drawn as crisp vector shapes. */
export const ICON: Record<Activity, string> = {
  think: '...',
  write: '/>',
  read: '[]',
  bash: '>_',
  web: 'o',
  plan: '==',
  talk: '""',
  wait: '!',
  idle: '-',
};

const VALID_ACCESSORIES = new Set<Appearance['accessory']>([
  'none',
  'glasses',
  'headphones',
  'scarf',
  'cap',
  'badge',
]);

interface AgentTheme {
  plateBg: number;
  plateBorder: number;
  plateBorderFocus: number;
  plateInk: number;
  plateMuted: number;
  bubbleBg: number;
  bubbleBorder: number;
  bubbleInk: number;
  progressTrack: number;
  progressFill: number;
  ring: number;
  ringHalo: number;
  badgeWarn: number;
  badgeAccent: number;
  badgeInfo: number;
}

const LIGHT_THEME: AgentTheme = {
  plateBg: 0xffffff,
  plateBorder: 0xcfd7d2,
  plateBorderFocus: 0x1d6346,
  plateInk: 0x141917,
  plateMuted: 0x4d5a54,
  bubbleBg: 0xffffff,
  bubbleBorder: 0xcfd7d2,
  bubbleInk: 0x141917,
  progressTrack: 0xdde4df,
  progressFill: 0x1d6346,
  ring: 0x1d6346,
  ringHalo: 0xffffff,
  badgeWarn: 0xb45309,
  badgeAccent: 0x1d6346,
  badgeInfo: 0x1d5478,
};

const DARK_THEME: AgentTheme = {
  plateBg: 0x1f2522,
  plateBorder: 0x39443e,
  plateBorderFocus: 0x52c492,
  plateInk: 0xeef1ef,
  plateMuted: 0xa2b0aa,
  bubbleBg: 0x1f2522,
  bubbleBorder: 0x435049,
  bubbleInk: 0xeef1ef,
  progressTrack: 0x2c3631,
  progressFill: 0x52c492,
  ring: 0x52c492,
  ringHalo: 0x0c1411,
  badgeWarn: 0xeab354,
  badgeAccent: 0x52c492,
  badgeInfo: 0x69b7e8,
};

const MAX_TITLE_CHARS = 28;
const MAX_SAY_CHARS = 240;
const MAX_TITLE_PX = 188;
const MAX_MODEL_PX = 188;
const BUBBLE_WRAP_PX = 184;
const BUBBLE_MAX_PX = 212;
const GLYPH_SIZE = 12;
const GLYPH_GAP = 5;
const PIN_W = 10;
const PLATE_PAD_X = 8;
const PLATE_PAD_Y = 4;

/** Mood from a test run shows for this long after the run finished. */
const MOOD_MS = 90_000;

/** icon: just the activity icon; name: icon and title; full: and the model with its effort. */
export type Detail = 'icon' | 'name' | 'full';

type AgentStateWithAppearance = AgentState & { appearance?: Partial<Appearance> };

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function detectDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const pinned = document.documentElement?.dataset.theme;
  if (pinned === 'dark') return true;
  if (pinned === 'light') return false;
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

function detectReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function extractAppearance(raw: unknown): Partial<Appearance> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Appearance> = {};
  if (typeof obj.outfit === 'string' && obj.outfit.trim().length > 0) out.outfit = obj.outfit.trim();
  if (typeof obj.accessory === 'string' && VALID_ACCESSORIES.has(obj.accessory as Appearance['accessory'])) {
    out.accessory = obj.accessory as Appearance['accessory'];
  }
  return out.outfit || out.accessory ? out : undefined;
}

function truncateText(label: Text, raw: string, maxChars: number, maxPx: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) {
    label.text = '';
    return '';
  }
  const base = clean.length > maxChars ? clean.slice(0, maxChars - 1) : clean;
  const capped = clean.length > maxChars ? `${base}…` : clean;
  label.text = capped;
  if (label.width <= maxPx || base.length <= 1) return capped;

  let lo = 1;
  let hi = base.length;
  let best = `${base.slice(0, 1)}…`;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const trial = `${base.slice(0, mid)}…`;
    label.text = trial;
    if (label.width <= maxPx) {
      best = trial;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  label.text = best;
  return best;
}

/** Crisp 12x12 vector activity badge drawn with Pixi Graphics (zero emojis). */
function drawActivityGlyph(g: Graphics, activity: Activity, cx: number, cy: number, theme: AgentTheme): void {
  const ink = theme.plateInk;
  const muted = theme.plateMuted;
  switch (activity) {
    case 'think':
      // Three ascending thought dots
      g.circle(cx - 3.5, cy + 1.5, 1.3).fill(theme.badgeInfo);
      g.circle(cx, cy, 1.5).fill(theme.badgeInfo);
      g.circle(cx + 3.6, cy - 1.5, 1.7).fill(theme.badgeInfo);
      break;
    case 'write':
      // Angled stylus nib + baseline
      g.moveTo(cx - 4, cy + 3.8).lineTo(cx + 4, cy + 3.8).stroke({ width: 1.2, color: muted });
      g.moveTo(cx - 2.5, cy + 2).lineTo(cx + 2.8, cy - 3.3).stroke({ width: 1.8, color: theme.badgeAccent });
      g.circle(cx - 2.8, cy + 2.3, 0.9).fill(ink);
      break;
    case 'read':
      // Small open book
      g.poly([cx, cy - 2.5, cx - 4.5, cy - 3.5, cx - 4.5, cy + 2.5, cx, cy + 3.5]).stroke({ width: 1.2, color: theme.badgeInfo });
      g.poly([cx, cy - 2.5, cx + 4.5, cy - 3.5, cx + 4.5, cy + 2.5, cx, cy + 3.5]).stroke({ width: 1.2, color: theme.badgeInfo });
      break;
    case 'bash':
      // Terminal prompt >_
      g.moveTo(cx - 4, cy - 2.6).lineTo(cx - 0.8, cy).lineTo(cx - 4, cy + 2.6).stroke({ width: 1.4, color: theme.badgeAccent });
      g.moveTo(cx + 0.5, cy + 2.6).lineTo(cx + 4.4, cy + 2.6).stroke({ width: 1.4, color: ink });
      break;
    case 'web':
      // Minimal globe reticle
      g.circle(cx, cy, 4.2).stroke({ width: 1.2, color: theme.badgeInfo });
      g.ellipse(cx, cy, 1.8, 4.2).stroke({ width: 1, color: theme.badgeInfo });
      g.moveTo(cx - 4.2, cy).lineTo(cx + 4.2, cy).stroke({ width: 1, color: theme.badgeInfo });
      break;
    case 'plan':
      // Checklist bars
      g.rect(cx - 4, cy - 3.2, 1.8, 1.8).fill(theme.badgeWarn);
      g.moveTo(cx - 0.8, cy - 2.3).lineTo(cx + 4, cy - 2.3).stroke({ width: 1.2, color: ink });
      g.rect(cx - 4, cy - 0.7, 1.8, 1.8).fill(theme.badgeAccent);
      g.moveTo(cx - 0.8, cy + 0.2).lineTo(cx + 3.2, cy + 0.2).stroke({ width: 1.2, color: ink });
      g.rect(cx - 4, cy + 1.8, 1.8, 1.8).fill(muted);
      g.moveTo(cx - 0.8, cy + 2.7).lineTo(cx + 4, cy + 2.7).stroke({ width: 1.2, color: muted });
      break;
    case 'talk':
      // Crisp mini speech bubble
      g.roundRect(cx - 4.5, cy - 3.6, 9, 6.2, 2).stroke({ width: 1.2, color: theme.badgeAccent });
      g.poly([cx - 2, cy + 2.6, cx - 2.5, cy + 4.4, cx + 0.2, cy + 2.6]).fill(theme.badgeAccent);
      break;
    case 'wait':
      // High-visibility warning badge with exclamation
      g.circle(cx, cy, 4.8).fill(theme.badgeWarn);
      g.roundRect(cx - 0.8, cy - 2.9, 1.6, 3.6, 0.8).fill(theme.plateBg);
      g.circle(cx, cy + 2.4, 0.9).fill(theme.plateBg);
      break;
    case 'idle':
      // Minimal coffee mug silhouette
      g.roundRect(cx - 3.6, cy - 1.2, 5.8, 5, 1).stroke({ width: 1.2, color: muted });
      g.arc(cx + 2.2, cy + 1.2, 1.6, -Math.PI / 2, Math.PI / 2).stroke({ width: 1.1, color: muted });
      g.moveTo(cx - 2, cy - 2.8).lineTo(cx - 2, cy - 4.2).moveTo(cx + 0.4, cy - 2.8).lineTo(cx + 0.4, cy - 4.2).stroke({ width: 1, color: muted });
      break;
  }
}

/** Crisp tiny board-task pin indicator (replaces pin emoji). */
function drawPinGlyph(g: Graphics, cx: number, cy: number, color: number): void {
  g.poly([cx, cy - 3.6, cx + 2.6, cy, cx, cy + 3.6, cx - 2.6, cy]).fill(color);
}

/** One agent in the office: walks tile to tile and acts out its current activity. */
export class AgentSprite {
  readonly view = new Container();
  state: AgentState;
  /** Fractional tile position of the feet. */
  pos: Tile;
  target?: Tile;
  /** Office zone the agent was last sent to. */
  zone?: string;
  leaving = false;
  gone = false;
  selected = false;

  private hover = false;
  private dark: boolean;
  private calm: boolean;
  private destroyed = false;
  private readonly onOver: () => void;
  private readonly onOut: () => void;
  /** How much the name plate says at the current zoom; see Office.setZoom. */
  private detail: Detail = 'full';
  /** Another plate is in the way: shrink to the icon unless this agent is the one in focus. */
  private crowded = false;
  /** Size of the plate when shown in full, kept so overlap checks need not re-render it. */
  private fullBox = { x: 0, y: 0, width: 0, height: 0 };
  private plateW = 28;
  private plateH = 20;
  private showPin = false;

  private path: Tile[] = [];
  private body = new Graphics();
  private ring = new Graphics();
  private name: Text;
  private modelText: Text;
  private namePlate = new Graphics();
  private top = -54;
  /** When the current activity started (performance.now). */
  private since = performance.now();
  private bubble = new Container();
  private bubbleBg = new Graphics();
  private bubbleText: Text;
  private progressBar = new Graphics();
  private bubbleUntil = 0;
  private sayText = '';
  private teamStage?: string;
  private teamProgress = 0;
  private paintedBubbleKey = '';
  private t = Math.random() * 10;
  private skin: number;
  private hair: number;
  private small: boolean;
  private appearance?: Partial<Appearance>;

  // Dirty-flag caches so idle agents do not clear/redraw Graphics every frame
  private lastPoseKey = '';
  private lastLookKey = '';
  private lastDetail: Detail | '' = '';
  private lastDrawDark: boolean | null = null;
  private lastRingKey = '';
  private lastProgressKey = '';
  private lastLayoutKey = '';
  private lastHitKey = '';
  private bodyDirty = true;

  constructor(state: AgentState, spawn: Tile) {
    this.state = state;
    this.pos = { ...spawn };
    this.dark = detectDarkTheme();
    this.calm = detectReducedMotion();
    const h = hash(state.id);
    this.skin = SKIN[h % SKIN.length];
    this.hair = HAIR[(h >>> 8) % HAIR.length];
    this.small = Boolean(state.parentId);
    this.appearance = extractAppearance((state as AgentStateWithAppearance).appearance);

    const theme = this.theme();
    this.name = new Text({
      text: '',
      style: {
        fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
        fontSize: 11,
        fontWeight: '600',
        fill: theme.plateInk,
      },
    });
    this.name.anchor.set(0, 1);

    this.modelText = new Text({
      text: '',
      style: {
        fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
        fontSize: 9,
        fontWeight: '600',
        fill: theme.plateMuted,
      },
    });
    this.modelText.anchor.set(0.5, 1);

    this.bubbleText = new Text({
      text: '',
      style: {
        fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
        fontSize: 11,
        fill: theme.bubbleInk,
        wordWrap: true,
        wordWrapWidth: BUBBLE_WRAP_PX,
        breakWords: true,
      },
    });
    this.bubbleText.anchor.set(0.5, 1);

    this.bubble.addChild(this.bubbleBg, this.bubbleText, this.progressBar);
    this.bubble.visible = false;
    this.view.addChild(this.ring, this.body, this.namePlate, this.name, this.modelText, this.bubble);
    this.view.eventMode = 'static';
    this.view.cursor = 'pointer';
    this.onOver = () => this.setHover(true);
    this.onOut = () => this.setHover(false);
    this.view.on('pointerover', this.onOver);
    this.view.on('pointerout', this.onOut);

    this.relabel();
    this.updateHitArea();
    this.draw();
  }

  private theme(): AgentTheme {
    return this.dark ? DARK_THEME : LIGHT_THEME;
  }

  /** Freeze ambient/work redraw animations and indeterminate progress bars under reduced motion. */
  setCalm(calm: boolean): void {
    const next = Boolean(calm);
    if (next === this.calm) return;
    this.calm = next;
    this.bodyDirty = true;
    this.lastProgressKey = '';
  }

  /** Switch canvas typography, plates, bubbles, badges, and selection ring between light and dark themes. */
  setTheme(dark: boolean, force = false): void {
    const next = Boolean(dark);
    if (!force && next === this.dark) return;
    this.dark = next;
    const theme = this.theme();
    this.name.style.fill = theme.plateInk;
    this.modelText.style.fill = theme.plateMuted;
    this.bubbleText.style.fill = theme.bubbleInk;
    this.bodyDirty = true;
    this.lastPoseKey = '';
    this.lastLookKey = '';
    this.lastRingKey = '';
    this.lastProgressKey = '';
    this.lastLayoutKey = '';
    this.paintedBubbleKey = '';
    this.relabel();
    this.syncBubble();
    this.draw();
  }

  /** Override custom employee outfit color and/or accessory on the sprite. */
  setAppearance(appearance?: Appearance): void {
    const next = extractAppearance(appearance);
    const prevKey = `${this.appearance?.outfit ?? ''}|${this.appearance?.accessory ?? ''}`;
    const nextKey = `${next?.outfit ?? ''}|${next?.accessory ?? ''}`;
    if (prevKey === nextKey) return;
    this.appearance = next;
    this.bodyDirty = true;
  }

  apply(state: AgentState): void {
    const changed = state.activity !== this.state.activity || state.detail !== this.state.detail;
    const stateAppearance = extractAppearance((state as AgentStateWithAppearance).appearance);
    if (stateAppearance) {
      this.appearance = stateAppearance;
    }
    if (state.activity !== this.state.activity) {
      this.since = performance.now();
      this.bodyDirty = true;
    }
    this.state = state;
    this.small = Boolean(state.parentId);
    this.relabel();
    if (changed) {
      const nextDetail = (state.detail ?? '').trim();
      if (nextDetail) this.say(nextDetail);
    }
  }

  setSelected(on: boolean): void {
    if (this.selected === on) return;
    this.selected = on;
    this.lastRingKey = '';
    this.relabel();
  }

  private setHover(on: boolean): void {
    if (this.hover === on) return;
    this.hover = on;
    this.lastRingKey = '';
    this.relabel();
  }

  /** Agents on a break show just an icon so the kitchen does not drown in name plates. */
  setDetail(detail: Detail): void {
    if (detail === this.detail) return;
    this.detail = detail;
    this.bodyDirty = true;
    this.relabel();
  }

  setCrowded(on: boolean): void {
    if (on === this.crowded) return;
    this.crowded = on;
    this.relabel();
  }

  /** In focus: selected or under the pointer. Such a plate is always shown in full. */
  get focused(): boolean {
    return this.selected || this.hover;
  }

  /** Where the plate would be, shown in full, in world coordinates: for overlap checks. */
  plateRect(): { x: number; y: number; w: number; h: number } {
    const b = this.fullBox;
    return { x: this.view.x + b.x, y: this.view.y + this.namePlate.y + b.y, w: b.width, h: b.height };
  }

  private relabel(): void {
    const state = this.state;
    const theme = this.theme();
    const compact = !this.focused && (state.activity === 'idle' || this.detail === 'icon' || this.crowded);
    const showPin = !compact && Boolean(state.taskId);
    this.showPin = showPin;

    if (compact) {
      this.name.text = '';
      this.modelText.text = '';
    } else {
      truncateText(this.name, state.title, MAX_TITLE_CHARS, MAX_TITLE_PX);
      const model = describeModel(state.source, state.model).label;
      const showModel = this.focused || this.detail === 'full';
      const rawModel = showModel ? (state.effort ? `${model} · ${state.effort}` : model) : '';
      truncateText(this.modelText, rawModel, 40, MAX_MODEL_PX);
    }

    const row1W = compact ? GLYPH_SIZE : GLYPH_SIZE + GLYPH_GAP + (showPin ? PIN_W : 0) + this.name.width;
    const row2W = this.modelText.text ? this.modelText.width : 0;
    const contentW = Math.max(row1W, row2W);
    const row1H = compact ? GLYPH_SIZE : Math.max(GLYPH_SIZE + 1, this.name.height);
    const row2H = this.modelText.text ? this.modelText.height + 1 : 0;

    const plateW = Math.ceil(contentW + PLATE_PAD_X * 2);
    const plateH = Math.ceil(row1H + row2H + PLATE_PAD_Y * 2);
    this.plateW = plateW;
    this.plateH = plateH;

    const borderColor = this.focused ? theme.plateBorderFocus : theme.plateBorder;
    this.namePlate.clear();
    this.namePlate
      .roundRect(-plateW / 2, -plateH, plateW, plateH, compact ? 7 : 6)
      .fill({ color: theme.plateBg, alpha: 0.94 })
      .stroke({ width: this.focused ? 1.5 : 1, color: borderColor, alpha: 0.95 });

    const row1CenterY = -plateH + PLATE_PAD_Y + row1H / 2;
    const row1StartX = -row1W / 2;
    drawActivityGlyph(this.namePlate, state.activity, row1StartX + GLYPH_SIZE / 2, row1CenterY, theme);
    if (showPin) {
      drawPinGlyph(this.namePlate, row1StartX + GLYPH_SIZE + GLYPH_GAP + 3, row1CenterY, theme.badgeAccent);
    }
    this.name.position.set(
      Math.round(row1StartX + GLYPH_SIZE + GLYPH_GAP + (showPin ? PIN_W : 0)),
      Math.round(this.top - 4 - PLATE_PAD_Y - row2H),
    );
    this.modelText.position.set(0, Math.round(this.top - 4 - PLATE_PAD_Y));

    if (!this.crowded || this.focused) {
      this.fullBox = { x: -plateW / 2, y: -plateH, width: plateW, height: plateH };
    }
    this.lastLayoutKey = '';
    this.updateHitArea();
  }

  private paintBubble(text: string, hasBar: boolean): void {
    const theme = this.theme();
    this.bubbleText.text = text;
    const w = Math.max(46, Math.min(BUBBLE_MAX_PX, Math.ceil(this.bubbleText.width) + 20));
    const hgt = Math.max(22, Math.ceil(this.bubbleText.height) + (hasBar ? 20 : 12));
    this.bubbleBg.clear();
    this.bubbleBg
      .roundRect(-w / 2, -hgt - 5, w, hgt, 7)
      .fill({ color: theme.bubbleBg, alpha: 0.97 })
      .stroke({ width: 1, color: theme.bubbleBorder, alpha: 0.95 });
    this.bubbleBg
      .poly([-5, -5, 5, -5, 0, 2])
      .fill({ color: theme.bubbleBg, alpha: 0.97 });
    this.bubbleBg
      .moveTo(-5, -5).lineTo(0, 2).lineTo(5, -5)
      .stroke({ width: 1, color: theme.bubbleBorder, alpha: 0.95 });
    this.bubbleText.position.set(0, hasBar ? -16 : -10);
    this.lastProgressKey = '';
  }

  private resolveBubble(): { text: string; hasBar: boolean } | null {
    const now = performance.now();
    const hasSay = this.sayText.length > 0;
    const sayTimed = hasSay && now < this.bubbleUntil;
    if (this.teamStage) {
      if (sayTimed) return { text: this.sayText, hasBar: false };
      return { text: this.teamStage, hasBar: true };
    }
    const sayWanted = hasSay && (sayTimed || this.state.activity === 'wait' || this.selected);
    return sayWanted ? { text: this.sayText, hasBar: false } : null;
  }

  private syncBubble(): { hasBar: boolean; visible: boolean } {
    const active = this.resolveBubble();
    if (!active) {
      if (this.paintedBubbleKey !== '') {
        this.bubbleText.text = '';
        this.bubbleBg.clear();
        this.progressBar.clear();
        this.lastProgressKey = '';
        this.paintedBubbleKey = '';
      }
      this.bubble.visible = false;
      return { hasBar: false, visible: false };
    }
    const key = `${active.hasBar ? 1 : 0}|${this.dark ? 1 : 0}|${active.text}`;
    if (key !== this.paintedBubbleKey) {
      this.paintBubble(active.text, active.hasBar);
      this.paintedBubbleKey = key;
    }
    this.bubble.visible = true;
    return { hasBar: active.hasBar, visible: true };
  }

  say(text: string, ms = 6000): void {
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw) {
      this.sayText = '';
      this.bubbleUntil = 0;
      this.syncBubble();
      return;
    }
    this.sayText = raw.length > MAX_SAY_CHARS ? `${raw.slice(0, MAX_SAY_CHARS - 1)}…` : raw;
    this.bubbleUntil = performance.now() + ms;
    this.syncBubble();
  }

  setTeamStage(stageText?: string, progress?: number): void {
    const raw = typeof stageText === 'string' ? stageText.trim() : '';
    this.teamStage = raw ? (raw.length > MAX_SAY_CHARS ? `${raw.slice(0, MAX_SAY_CHARS - 1)}…` : raw) : undefined;
    this.teamProgress = progress ?? 0.5;
    this.lastProgressKey = '';
    this.syncBubble();
  }

  walkTo(tile: Tile): void {
    if (this.target && this.target.x === tile.x && this.target.y === tile.y) return;
    this.target = tile;
    const from = { x: Math.round(this.pos.x - 0.5), y: Math.round(this.pos.y - 0.5) };
    const route = findPath(from, tile);
    this.path = route.map((p) => ({ x: p.x + 0.5, y: p.y + 0.5 }));
    this.bodyDirty = true;
  }

  /** Skip the walk and appear at the destination right away. */
  teleport(): void {
    const last = this.path[this.path.length - 1];
    if (last) this.pos = { ...last };
    this.path = [];
    this.bodyDirty = true;
  }

  get walking(): boolean {
    return this.path.length > 0;
  }

  /** Arrived at its desk and working there. */
  get seated(): boolean {
    return !this.walking && (this.state.activity === 'think' || this.state.activity === 'write' || this.state.activity === 'wait');
  }

  update(dt: number): void {
    if (this.destroyed) return;
    this.t += dt;
    let step = SPEED * dt;
    while (step > 0 && this.path.length) {
      const next = this.path[0];
      const dx = next.x - this.pos.x;
      const dy = next.y - this.pos.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= step) {
        this.pos = { ...next };
        this.path.shift();
        step -= dist;
      } else {
        this.pos = { x: this.pos.x + (dx / dist) * step, y: this.pos.y + (dy / dist) * step };
        step = 0;
      }
    }
    if (this.leaving && !this.walking) {
      this.view.alpha -= dt * 1.5;
      if (this.view.alpha <= 0) this.gone = true;
    }

    const s = iso(this.pos.x, this.pos.y);
    this.view.position.set(s.x, s.y);
    this.view.zIndex = depth(this.pos.x, this.pos.y) + 2;
    this.draw();

    const bubbleState = this.syncBubble();

    if (bubbleState.hasBar && bubbleState.visible) {
      const w = Math.max(46, Math.min(BUBBLE_MAX_PX, Math.ceil(this.bubbleText.width) + 20));
      const barW = Math.max(24, w - 20);
      const progress = this.teamProgress > 0
        ? this.teamProgress
        : (this.calm ? 0.5 : (Math.sin(this.t * 3) + 1) / 2);
      const clamped = Math.min(1, Math.max(0.05, progress));
      const pKey = `${barW}|${Math.round(clamped * 40)}|${this.dark ? 1 : 0}`;
      if (pKey !== this.lastProgressKey) {
        const theme = this.theme();
        this.progressBar.clear();
        this.progressBar.roundRect(-barW / 2, -10, barW, 4, 2).fill(theme.progressTrack);
        this.progressBar.roundRect(-barW / 2, -10, barW * clamped, 4, 2).fill(theme.progressFill);
        this.lastProgressKey = pKey;
      }
    } else if (this.lastProgressKey !== 'empty') {
      this.progressBar.clear();
      this.lastProgressKey = 'empty';
    }

    const layoutKey = `${Math.round(this.top)}|${this.plateW}|${this.plateH}|${this.showPin ? 1 : 0}|${this.modelText.text ? 1 : 0}`;
    if (layoutKey !== this.lastLayoutKey) {
      const plateBottom = Math.round(this.top - 4);
      const row2H = this.modelText.text ? this.modelText.height + 1 : 0;
      const row1W = this.name.text || this.showPin
        ? GLYPH_SIZE + GLYPH_GAP + (this.showPin ? PIN_W : 0) + this.name.width
        : GLYPH_SIZE;
      const textX = Math.round(-row1W / 2 + GLYPH_SIZE + GLYPH_GAP + (this.showPin ? PIN_W : 0));
      this.namePlate.position.set(0, plateBottom);
      this.modelText.position.set(0, plateBottom - PLATE_PAD_Y);
      this.name.position.set(textX, plateBottom - PLATE_PAD_Y - row2H);
      this.bubble.position.set(0, plateBottom - this.plateH - 8);
      this.lastLayoutKey = layoutKey;
      this.updateHitArea();
    }
  }

  private animationBucket(kind: ReturnType<typeof describeModel>['kind'], mood: Mood | undefined, busyFor: number): number {
    if (this.calm) return 0;
    const a = this.state.activity;
    if (this.walking) return Math.floor(this.t * 20);
    if (this.seated && a === 'write') return Math.floor(this.t * 16);
    if (a === 'wait') return Math.floor(this.t * 12);
    if (a === 'talk') return Math.floor(this.t * 10);
    if (kind === 'antigravity') return Math.floor(this.t * 10);
    if (mood === 'fail') return Math.floor(this.t * 6);
    if (a === 'web') return Math.floor(this.t * 4);
    if (a === 'bash' && busyFor > 20) return Math.floor(this.t * 2);
    if (a === 'idle' && busyFor > 120) return Math.floor(this.t * 2);
    // Static settled poses (idle, think, read, plan) skip per-frame redraws completely.
    return 0;
  }

  private updateHitArea(): void {
    const plateBottom = this.top - 4;
    const plateTop = plateBottom - this.plateH;
    const halfW = Math.max(20, Math.ceil(this.plateW / 2));
    const minY = Math.min(-46, Math.floor(plateTop));
    const maxY = 8;
    const hitKey = `${halfW}|${minY}|${maxY}`;
    if (hitKey === this.lastHitKey) return;
    this.view.hitArea = new Rectangle(-halfW, minY, halfW * 2, maxY - minY);
    this.lastHitKey = hitKey;
  }

  private draw(): void {
    const info = describeModel(this.state.source, this.state.model);
    const baseColor = SOURCE_COLOR[this.state.source];
    const shirt = parseHexColor(this.appearance?.outfit, baseColor);
    const accessory = this.appearance?.accessory;
    const sc = (this.small ? 0.78 : 1) * (KIND_SCALE[info.kind] ?? 1);
    const mood = this.state.mood && Date.now() - (this.state.moodAt ?? 0) < MOOD_MS ? this.state.mood : undefined;
    const busyFor = (performance.now() - this.since) / 1000;
    const animBucket = this.animationBucket(info.kind, mood, busyFor);
    const busyFlag = `${this.state.activity === 'bash' && busyFor > 20 ? 'b' : ''}${this.state.activity === 'idle' && busyFor > 120 ? 'z' : ''}`;

    const poseKey = `${this.state.activity}|${this.walking ? 1 : 0}|${this.seated ? 1 : 0}|${mood ?? ''}|${busyFlag}|${animBucket}`;
    const lookKey = `${info.kind}|${this.state.source}|${shirt}|${this.skin}|${this.hair}|${accessory ?? ''}|${sc}`;

    if (
      this.bodyDirty ||
      poseKey !== this.lastPoseKey ||
      lookKey !== this.lastLookKey ||
      this.detail !== this.lastDetail ||
      this.dark !== this.lastDrawDark
    ) {
      const look: Look = {
        kind: info.kind,
        shirt,
        skin: this.skin,
        hair: this.hair,
        accessory,
        source: this.state.source,
      };
      const g = this.body;
      g.clear();
      g.scale.set(sc);
      const top = drawCharacter(g, look, {
        t: animBucket === 0 ? 0 : this.t,
        activity: this.state.activity,
        walking: this.walking,
        seated: this.seated,
        mood,
        busyFor,
      });
      this.top = top * sc;
      this.bodyDirty = false;
      this.lastPoseKey = poseKey;
      this.lastLookKey = lookKey;
      this.lastDetail = this.detail;
      this.lastDrawDark = this.dark;
    }

    const ringKey = `${this.selected ? 1 : 0}|${this.hover ? 1 : 0}|${this.dark ? 1 : 0}`;
    if (ringKey !== this.lastRingKey) {
      const theme = this.theme();
      this.ring.clear();
      if (this.selected) {
        this.ring.ellipse(0, 0, 17, 8.5).stroke({ width: 3.5, color: theme.ringHalo, alpha: 0.65 });
        this.ring.ellipse(0, 0, 17, 8.5).stroke({ width: 2, color: theme.ring });
      } else if (this.hover) {
        this.ring.ellipse(0, 0, 16, 8).stroke({ width: 1.5, color: theme.ring, alpha: 0.55 });
      }
      this.lastRingKey = ringKey;
    }
  }

  /** Detach pointer listeners and dispose all child graphics/text resources idempotently. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      this.view.off('pointerover', this.onOver);
      this.view.off('pointerout', this.onOut);
    } catch {
      // Ignore listener teardown errors on already-destroyed display objects.
    }
    try {
      this.view.removeFromParent();
      if (!this.view.destroyed) this.view.destroy({ children: true, texture: true, context: true, style: true });
    } catch {
      // Ignore already-destroyed Pixi nodes during teardown.
    }
  }
}
