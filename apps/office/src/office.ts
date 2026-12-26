import { Container, Graphics, Text } from 'pixi.js';
import type { AgentState, Collaboration, TeamRun, UpdateState } from '@land/protocol';
import { AgentSprite, type Detail } from './agent';
import { iso } from './iso';
import { DESKS, DOOR, HOME, H, W, SPOTS, ZONE_OF, type Desk, type Tile } from './layout';
import { drawBoard, type Scene } from './scene';
import { box, depth } from './iso';
import { OfficeResidents } from './residents';

const SCREEN = { off: 0x1b2330, think: 0x3b82f6, write: 0x22c55e, wait: 0xf59e0b };
const HANDOFF_COLOR = { light: 0x1d6346, dark: 0x52c492 };
const SUBAGENT_COLOR = { light: 0xc98a22, dark: 0xffc56b };
const PARCEL_LABEL_COLOR = { light: 0x244a35, dark: 0x9be2be };
const MEETING_MS = 20_000;

interface Themeable {
  setTheme?: (dark: boolean, force?: boolean) => void;
}

interface ScreenState {
  tint: number;
  alpha: number;
}

interface Point2D {
  x: number;
  y: number;
}

function bezierPoint(s: Point2D, c: Point2D, e: Point2D, u: number): Point2D {
  const inv = 1 - u;
  return {
    x: inv * inv * s.x + 2 * inv * u * c.x + u * u * e.x,
    y: inv * inv * s.y + 2 * inv * u * c.y + u * u * e.y,
  };
}

function drawCurvedArc(
  g: Graphics,
  from: Point2D,
  to: Point2D,
  color: number,
  progress: number,
  pulsePhase: number,
  animated: boolean,
): void {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 1) return;
  const lift = Math.min(64, Math.max(24, dist * 0.28));
  const mid: Point2D = { x: (from.x + to.x) * 0.5, y: (from.y + to.y) * 0.5 - lift };
  const clamped = Math.min(1, Math.max(0, progress));

  // Subtle dashed base curve batched into two stroke calls (reached vs unreached)
  const segments = Math.max(8, Math.floor(dist / 14));
  let hasReached = false;
  for (let i = 0; i < segments; i++) {
    const u0 = i / segments;
    if (u0 > clamped) continue;
    const u1 = Math.min(1, (i + 0.55) / segments);
    const p0 = bezierPoint(from, mid, to, u0);
    const p1 = bezierPoint(from, mid, to, u1);
    g.moveTo(p0.x, p0.y).lineTo(p1.x, p1.y);
    hasReached = true;
  }
  if (hasReached) {
    g.stroke({ width: 2.2, color, alpha: 0.78 });
  }

  let hasUnreached = false;
  for (let i = 0; i < segments; i++) {
    const u0 = i / segments;
    if (u0 <= clamped) continue;
    const u1 = Math.min(1, (i + 0.55) / segments);
    const p0 = bezierPoint(from, mid, to, u0);
    const p1 = bezierPoint(from, mid, to, u1);
    g.moveTo(p0.x, p0.y).lineTo(p1.x, p1.y);
    hasUnreached = true;
  }
  if (hasUnreached) {
    g.stroke({ width: 1.6, color, alpha: 0.28 });
  }

  // Progress pulse indicator dot along the arc
  const dotU = animated ? ((pulsePhase % 1) + 1) % 1 : clamped;
  const dot = bezierPoint(from, mid, to, dotU);
  g.circle(dot.x, dot.y, animated ? 7 : 5).fill({ color, alpha: 0.24 });
  g.circle(dot.x, dot.y, 3.6).fill({ color, alpha: 0.96 });
}

function safeDestroy(node: Container | undefined): void {
  if (!node) return;
  try {
    node.removeFromParent();
    if (!node.destroyed) node.destroy({ children: true, texture: true, context: true, style: true });
  } catch {
    // Ignore already-destroyed Pixi display objects or contexts during teardown.
  }
}

/**
 * Keeps agent sprites in sync with daemon state: assigns desks (one project
 * sits together), sends each agent to the zone of its current activity and
 * lights monitors and server racks accordingly.
 */
export class Office {
  readonly agents = new Map<string, AgentSprite>();
  private agentTapHandlers = new Map<AgentSprite, () => void>();
  private deskOwner = new Map<Desk, string>();
  private spotOwner = new Map<string, string>();
  private links = new Graphics();
  private handoffsGfx = new Graphics();
  private handoffs: { from: Tile; to: Tile; t: number; duration: number }[] = [];
  private teamRuns = new Map<string, TeamRun>();
  private fires = new Map<Desk, Graphics>();
  private fireHandlers = new Map<Desk, () => void>();
  private fireKeys = new Map<Desk, string>();
  private litFires = new Set<Desk>();
  private extinguished = new Map<string, number>();
  private screenCache = new Map<Desk, ScreenState>();
  private rackAlphaCache: number[] = [];
  private t = 0;
  private world: Container;
  private scene: Scene;
  private campus?: Themeable;
  private dark = false;
  private destroyed = false;
  private linksDirty = true;
  private hasLinksContent = false;
  private hasHandoffsContent = false;
  private handoffsKey = '';
  private platesDirty = true;
  private lastReduced = false;
  onSelect?: (id: string) => void;
  onBoard?: () => void;
  onUpdate?: () => void;
  private parcel = new Container();
  private parcelY = 0;
  private reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private onReducedChange = () => {
    const calm = this.reducedMotion.matches;
    this.lastReduced = calm;
    for (const a of this.agents.values()) a.setCalm?.(calm);
    this.handoffsKey = '';
    this.linksDirty = true;
    this.paint(false);
  };
  private onBoardTap = () => this.onBoard?.();
  private onParcelTap = () => this.onUpdate?.();
  private running = -1;
  readonly residents: OfficeResidents;

  constructor(world: Container, scene: Scene, campus?: Themeable) {
    this.world = world;
    this.scene = scene;
    this.campus = campus;
    this.lastReduced = this.reducedMotion.matches;
    this.residents = new OfficeResidents(world);
    this.links.zIndex = 99999;
    this.handoffsGfx.zIndex = 99998;
    world.addChild(this.links);
    world.addChild(this.handoffsGfx);
    for (const { desk } of scene.desks) {
      const fire = new Graphics();
      fire.zIndex = 90000;
      fire.eventMode = 'static';
      fire.cursor = 'pointer';
      const handler = () => {
        const id = this.deskOwner.get(desk);
        const at = id && this.agents.get(id)?.state.fireAt;
        if (id && at) this.extinguished.set(id, at);
      };
      fire.on('pointertap', handler);
      this.fireHandlers.set(desk, handler);
      this.fires.set(desk, fire);
      world.addChild(fire);
    }
    scene.board.on('pointertap', this.onBoardTap);
    const parcel = new Graphics();
    box(parcel, 0, 0, 0.9, 0.9, 24, 0xd3a266);
    box(parcel, 0.38, 0, 0.14, 0.9, 25, 0x7f9f72);
    box(parcel, 0, 0.38, 0.9, 0.14, 25, 0x7f9f72);
    this.parcel.addChild(parcel);
    this.parcel.position.copyFrom(iso(DOOR.x - 2, DOOR.y - 1));
    this.parcelY = this.parcel.y;
    this.parcel.zIndex = depth(DOOR.x - 2, DOOR.y - 1) + 1;
    this.parcel.visible = false;
    this.parcel.eventMode = 'static';
    this.parcel.cursor = 'pointer';
    this.parcel.on('pointertap', this.onParcelTap);
    this.world.addChild(this.parcel);
    this.reducedMotion.addEventListener?.('change', this.onReducedChange);
  }

  /** Switch light/dark theme across scene, campus, residents, and all active agents. */
  setTheme(dark: boolean, force = false): void {
    if (this.destroyed) return;
    this.dark = dark;
    (this.scene as Themeable).setTheme?.(dark, force);
    this.campus?.setTheme?.(dark, force);
    this.residents.setTheme(dark, force);
    for (const a of this.agents.values()) (a as Themeable).setTheme?.(dark, force);
    const label = this.parcel.getChildByLabel('version');
    if (label instanceof Text) label.style.fill = dark ? PARCEL_LABEL_COLOR.dark : PARCEL_LABEL_COLOR.light;
    this.linksDirty = true;
    this.paint(false);
  }

  /** Invalidate cached render keys and force a full repaint (e.g. after WebGL context restore). */
  forceRedraw(): void {
    if (this.destroyed) return;
    this.fireKeys.clear();
    this.screenCache.clear();
    this.rackAlphaCache = [];
    this.handoffsKey = '';
    this.linksDirty = true;
    this.platesDirty = true;
    this.setTheme(this.dark, true);
    const activePositions: Tile[] = [];
    for (const a of this.agents.values()) {
      if (!a.leaving) activePositions.push(a.pos);
    }
    this.residents.update(0, activePositions);
    this.paintHandoffs(0, this.reducedMotion.matches);
  }

  setUpdate(state: UpdateState): void {
    if (this.destroyed) return;
    this.parcel.visible = !!state.available;
    const old = this.parcel.getChildByLabel('version');
    if (old) {
      this.parcel.removeChild(old);
      safeDestroy(old);
    }
    if (state.available) {
      const label = new Text({
        text: `Обновление ${state.available.version}`,
        style: {
          fontFamily: 'system-ui',
          fontSize: 13,
          fontWeight: '700',
          fill: this.dark ? PARCEL_LABEL_COLOR.dark : PARCEL_LABEL_COLOR.light,
        },
      });
      label.label = 'version';
      label.anchor.set(0.5);
      label.position.set(0, -35);
      this.parcel.addChild(label);
    }
  }

  upsert(state: AgentState): void {
    if (this.destroyed) return;
    let a = this.agents.get(state.id);
    if (!a || a.leaving) {
      if (a) this.drop(a);
      const parent = state.parentId ? this.agents.get(state.parentId) : undefined;
      // Subagents appear next to the parent, everyone else comes in through the door.
      const spawn = parent ? { ...parent.pos } : { x: DOOR.x + 0.5, y: DOOR.y + 0.5 };
      a = new AgentSprite(state, spawn);
      a.setDetail(this.detail);
      a.setCalm?.(this.reducedMotion.matches);
      (a as Themeable).setTheme?.(this.dark);
      const onTap = () => this.onSelect?.(state.id);
      a.view.on('pointertap', onTap);
      this.agentTapHandlers.set(a, onTap);
      this.agents.set(state.id, a);
      this.world.addChild(a.view);
      this.assignDesk(a);
    } else {
      a.apply(state);
    }
    this.platesDirty = true;
    this.linksDirty = true;
    this.route(a);
  }

  remove(id: string): void {
    if (this.destroyed) return;
    const a = this.agents.get(id);
    if (!a || a.leaving) return;
    a.leaving = true;
    a.say('Ушёл домой', 3000);
    this.release(a);
    a.walkTo(HOME);
    this.platesDirty = true;
    this.linksDirty = true;
  }

  /** Server snapshot: add/update everyone listed and let the rest leave. */
  reset(states: AgentState[]): void {
    if (this.destroyed) return;
    const ids = new Set(states.map((s) => s.id));
    for (const id of this.agents.keys()) if (!ids.has(id)) this.remove(id);
    // Parents first so subagents can spawn next to them.
    for (const s of [...states].sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId))) {
      const fresh = !this.agents.has(s.id);
      this.upsert(s);
      // People already at work when the office opens are at their places, not queueing at the door.
      if (fresh) this.agents.get(s.id)?.teleport();
    }
    this.platesDirty = true;
    this.linksDirty = true;
  }

  private detail: Detail = 'full';
  private nextLayout = 0;

  /** Far away plates show only icons, closer the title, close up the model too. */
  setZoom(zoom: number): void {
    if (this.destroyed) return;
    this.residents.setZoom(zoom);
    this.detail = zoom < 0.6 ? 'icon' : zoom < 1.05 ? 'name' : 'full';
    for (const a of this.agents.values()) a.setDetail(this.detail);
    this.platesDirty = true;
  }

  /**
   * Plates that would cover each other: the agent nearer the viewer keeps its plate,
   * the one behind shrinks to its icon. The agent in focus always wins.
   */
  private layoutPlates(): void {
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const hits = (r: (typeof placed)[number]) => placed.some((p) => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h);
    const order = [...this.agents.values()]
      .filter((a) => !a.leaving)
      .sort((p, q) => Number(q.focused) - Number(p.focused) || q.view.zIndex - p.view.zIndex);
    for (const a of order) {
      const r = a.plateRect();
      const crowded = !a.focused && hits(r);
      a.setCrowded(crowded);
      if (!crowded) placed.push(r);
    }
  }

  /** Collaborations by id, for the lines between the agents of consecutive turns. */
  private collabs = new Map<string, Collaboration>();
  /** Agents that just handed their turn over meet in the meeting room until this time. */
  private meetings = new Map<string, number>();

  setCollabs(list: Collaboration[]): void {
    if (this.destroyed) return;
    this.collabs = new Map(list.map((c) => [c.id, c]));
    this.linksDirty = true;
  }

  triggerArtifactHandoff(from: Tile, to: Tile): void {
    if (this.destroyed) return;
    this.handoffs.push({ from: { ...from }, to: { ...to }, t: 0, duration: 1.5 });
  }

  private findAgentForStep(step: TeamRun['steps'][number]): AgentSprite | undefined {
    if (step.agentId) {
      const direct = this.agents.get(step.agentId);
      if (direct && !direct.leaving) return direct;
    }
    if (step.taskId) {
      const byTask = [...this.agents.values()].find((a) => !a.leaving && a.state.taskId === step.taskId);
      if (byTask) return byTask;
    }
    return [...this.agents.values()].find((a) => !a.leaving && a.state.source === step.executor);
  }

  private emitStepHandoffs(run: TeamRun, prev: TeamRun | undefined): void {
    if (!prev) return;
    for (let i = 0; i < run.steps.length; i++) {
      if (run.steps[i].status !== 'done' || prev.steps[i]?.status === 'done') continue;
      const fromAgent = this.findAgentForStep(run.steps[i]);
      const nextStep = run.steps[i + 1];
      const toAgent = nextStep ? this.findAgentForStep(nextStep) : undefined;
      const fromSeat = fromAgent ? fromAgent.pos : { x: 19 + (i % 3) + 0.5, y: 8.5 };
      const toSeat = toAgent ? toAgent.pos : { x: 19 + ((i + 1) % 3) + 0.5, y: 11.5 };
      this.triggerArtifactHandoff(fromSeat, toSeat);
    }
  }

  setTeamRuns(runs: TeamRun[]): void {
    if (this.destroyed) return;
    const prevRuns = this.teamRuns;
    this.teamRuns = new Map(runs.map((r) => [r.id, r]));
    for (const r of runs) this.emitStepHandoffs(r, prevRuns.get(r.id));
    this.syncTeamStageBubbles();
    this.linksDirty = true;
  }

  teamRun(run: TeamRun): void {
    if (this.destroyed) return;
    const prev = this.teamRuns.get(run.id);
    this.teamRuns.set(run.id, run);
    this.emitStepHandoffs(run, prev);
    this.syncTeamStageBubbles();
    this.linksDirty = true;
  }

  private syncTeamStageBubbles(): void {
    for (const a of this.agents.values()) a.setTeamStage(undefined);

    for (const r of this.teamRuns.values()) {
      if (r.status !== 'running') continue;
      const curIdx = r.steps.findIndex((s) => s.status === 'running');
      if (curIdx < 0) continue;
      const step = r.steps[curIdx];

      let stageText = 'Выполняет этап…';
      if (step.kind === 'worker') {
        if (step.produces === 'ChapterDraft' || step.produces === 'ChapterOutline') stageText = 'Пишет главу…';
        else if (step.produces === 'ArchitectureSpec') stageText = 'Проектирует архитектуру…';
        else if (step.produces === 'ImplementationDiff') stageText = 'Пишет код…';
        else stageText = 'Выполняет работу…';
      } else if (step.kind === 'critic') {
        stageText = 'Проверяет логику…';
      } else if (step.kind === 'fixer') {
        stageText = 'Вносит правки…';
      } else if (step.kind === 'synthesizer') {
        stageText = 'Синтезирует решение…';
      } else if (step.kind === 'manager') {
        stageText = 'Координирует команду…';
      }

      const doneCount = r.steps.filter((s) => s.status === 'done').length;
      const progress = Math.min(0.98, Math.max(0.08, (doneCount + 0.5) / Math.max(1, r.steps.length)));
      const targetSprite = this.findAgentForStep(step) ?? [...this.agents.values()].find((a) => !a.leaving);
      if (targetSprite) targetSprite.setTeamStage(stageText, progress);
    }
  }

  /** A collaboration changed: whoever just handed a turn over walks to the meeting room and says what. */
  collab(c: Collaboration): void {
    if (this.destroyed) return;
    const before = this.collabs.get(c.id);
    this.collabs.set(c.id, c);
    this.linksDirty = true;
    c.turns.forEach((turn, i) => {
      const was = before?.turns[i];
      const next = c.turns[i + 1];
      if (turn.status !== 'done' || was?.status === 'done' || !turn.handoff || !next || next.status !== 'running') return;
      const a = turn.agentId ? this.agents.get(turn.agentId) : undefined;
      if (!a || a.leaving) return;
      this.meetings.set(a.state.id, performance.now() + MEETING_MS);
      a.say(`Передаю коллеге: ${turn.handoff.length > 90 ? turn.handoff.slice(0, 89) + '…' : turn.handoff}`, MEETING_MS);
      this.route(a, true);
      const b = next.agentId ? this.agents.get(next.agentId) : undefined;
      this.triggerArtifactHandoff(a.pos, b && !b.leaving ? b.pos : { x: 21.5, y: 11.5 });
      this.platesDirty = true;
    });
  }

  /** Sticky notes on the cork board follow the number of running tasks. */
  setTasks(running: number): void {
    if (this.destroyed || running === this.running) return;
    this.running = running;
    drawBoard(this.scene.board, running);
  }

  select(id: string | undefined): void {
    if (this.destroyed) return;
    for (const a of this.agents.values()) a.setSelected(a.state.id === id);
    this.platesDirty = true;
  }

  update(dt: number): void {
    if (this.destroyed) return;
    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;
    this.t += safeDt;
    const calm = this.reducedMotion.matches;
    if (calm !== this.lastReduced) {
      this.lastReduced = calm;
      for (const a of this.agents.values()) a.setCalm?.(calm);
      this.handoffsKey = '';
      this.linksDirty = true;
    }

    const activePositions: Tile[] = [];
    let anyMoving = false;
    for (const a of [...this.agents.values()]) {
      if (a.walking || a.leaving) anyMoving = true;
      a.update(safeDt);
      if (a.gone) {
        this.drop(a);
        this.platesDirty = true;
        this.linksDirty = true;
        continue;
      }
      if (!a.leaving) activePositions.push(a.pos);
    }

    this.residents.update(safeDt, activePositions);
    if (this.parcel.visible) {
      const nextY = this.parcelY - (calm ? 0 : Math.sin(this.t * 2) * 3);
      if (this.parcel.y !== nextY) this.parcel.y = nextY;
    }

    const now = performance.now();
    for (const [id, until] of this.meetings) {
      if (now < until) continue;
      this.meetings.delete(id);
      const a = this.agents.get(id);
      if (a) {
        this.route(a, true); // back to what it is actually doing
        this.platesDirty = true;
        this.linksDirty = true;
      }
    }

    this.wander();
    this.paint(anyMoving);
    this.paintHandoffs(safeDt, calm);

    // Plates move with their agents; re-check overlaps a few times a second, not every frame.
    if (now >= this.nextLayout && (this.platesDirty || anyMoving)) {
      this.nextLayout = now + 250;
      this.platesDirty = false;
      this.layoutPlates();
    }
  }

  private paintHandoffs(dt: number, calm: boolean): void {
    if (!this.handoffs.length) {
      if (this.hasHandoffsContent) {
        this.handoffsGfx.clear();
        this.hasHandoffsContent = false;
        this.handoffsKey = '';
      }
      return;
    }
    let expired = false;
    for (let i = this.handoffs.length - 1; i >= 0; i--) {
      const h = this.handoffs[i];
      h.t += dt / h.duration;
      if (h.t >= 1) {
        this.handoffs.splice(i, 1);
        expired = true;
      }
    }
    if (!this.handoffs.length) {
      if (this.hasHandoffsContent) {
        this.handoffsGfx.clear();
        this.hasHandoffsContent = false;
        this.handoffsKey = '';
      }
      return;
    }
    const color = this.dark ? HANDOFF_COLOR.dark : HANDOFF_COLOR.light;
    if (calm) {
      // Under calm mode, render static endpoint arcs once until the active set or theme changes.
      const key = `calm|${color}|${this.handoffs.map((h) => `${h.from.x},${h.from.y}->${h.to.x},${h.to.y}`).join(';')}`;
      if (!expired && key === this.handoffsKey && this.hasHandoffsContent) return;
      this.handoffsKey = key;
    } else {
      this.handoffsKey = '';
    }
    this.hasHandoffsContent = true;
    const g = this.handoffsGfx;
    g.clear();
    for (const h of this.handoffs) {
      const s = iso(h.from.x, h.from.y);
      const e = iso(h.to.x, h.to.y);
      drawCurvedArc(
        g,
        { x: s.x, y: s.y - 22 },
        { x: e.x, y: e.y - 22 },
        color,
        calm ? 1 : h.t,
        calm ? 1 : h.t,
        !calm,
      );
    }
  }

  private disposeAgent(a: AgentSprite): void {
    const handler = this.agentTapHandlers.get(a);
    if (handler) {
      this.agentTapHandlers.delete(a);
      try {
        a.view.off('pointertap', handler);
      } catch {
        // Ignore listener teardown errors on already-destroyed nodes.
      }
    }
    a.destroy();
  }

  private drop(a: AgentSprite): void {
    this.release(a);
    this.disposeAgent(a);
    if (this.agents.get(a.state.id) === a) {
      this.agents.delete(a.state.id);
      this.extinguished.delete(a.state.id);
    }
  }

  private deskOf(a: AgentSprite): Desk | undefined {
    for (const [d, id] of this.deskOwner) if (id === a.state.id) return d;
    return undefined;
  }

  private assignDesk(a: AgentSprite): void {
    const free = DESKS.filter((d) => !this.deskOwner.has(d));
    if (!free.length) return;
    const row = (d: Desk) => d.y;
    const mates = [...this.deskOwner].filter(([, id]) => {
      const o = this.agents.get(id)?.state;
      return o && (o.project === a.state.project || o.id === a.state.parentId);
    });
    const parentDesk = a.state.parentId ? [...this.deskOwner].find(([, id]) => id === a.state.parentId)?.[0] : undefined;
    const occupiedRows = new Set([...this.deskOwner.keys()].map(row));
    const score = (d: Desk) => {
      if (parentDesk) return Math.abs(d.x - parentDesk.x) + Math.abs(d.y - parentDesk.y) * 3;
      if (mates.length) return Math.min(...mates.map(([m]) => Math.abs(d.x - m.x) + Math.abs(d.y - m.y) * 3));
      // A new project takes an empty row when there is one.
      return (occupiedRows.has(d.y) ? 100 : 0) + d.x + d.y;
    };
    const best = [...free].sort((p, q) => score(p) - score(q))[0];
    this.deskOwner.set(best, a.state.id);
  }

  private release(a: AgentSprite): void {
    for (const [d, id] of this.deskOwner) if (id === a.state.id) this.deskOwner.delete(d);
    for (const [k, id] of this.spotOwner) if (id === a.state.id) this.spotOwner.delete(k);
  }

  /** Send the agent to where its current activity happens. */
  private route(a: AgentSprite, force = false): void {
    if (a.leaving) return;
    const zone = this.meetings.has(a.state.id) ? 'meeting' : ZONE_OF[a.state.activity];
    // Already there (e.g. Read → Grep): stay put instead of hopping between spots.
    if (zone === a.zone && a.target && !force) return;
    a.zone = zone;
    for (const [k, id] of this.spotOwner) if (id === a.state.id) this.spotOwner.delete(k);
    if (zone === 'desk') {
      const desk = this.deskOf(a);
      if (desk) return a.walkTo(desk.seat);
      return a.walkTo(this.claim(a, SPOTS.meeting));
    }
    // A break can happen in the cafe or garden; work activities keep their real zones.
    const spots = zone === 'kitchen' && Math.random() < 0.35
      ? SPOTS.kitchen.filter((t) => t.y >= H || t.x >= W)
      : SPOTS[zone];
    a.walkTo(this.claim(a, spots));
  }

  private claim(a: AgentSprite, spots: Tile[]): Tile {
    const k = (t: Tile) => `${t.x},${t.y}`;
    const free = spots.filter((t) => !this.spotOwner.has(k(t)));
    const pool = free.length ? free : spots;
    const near = (t: Tile) => Math.hypot(t.x - a.pos.x, t.y - a.pos.y) + Math.random() * 2;
    const spot = [...pool].sort((p, q) => near(p) - near(q))[0];
    this.spotOwner.set(k(spot), a.state.id);
    return spot;
  }

  /** People at the kitchen shuffle around now and then so the office feels alive. */
  private wander(): void {
    if (Math.random() > 0.004) return;
    const idle = [...this.agents.values()].filter((a) => a.state.activity === 'idle' && !a.walking && !a.leaving);
    const a = idle[Math.floor(Math.random() * idle.length)];
    if (a) {
      this.route(a, true);
      this.linksDirty = true;
    }
  }

  private hasActiveLinks(): { active: boolean; animated: boolean } {
    let active = false;
    let animated = false;
    for (const a of this.agents.values()) {
      if (a.state.parentId && !a.leaving && this.agents.has(a.state.parentId)) {
        active = true;
        break;
      }
    }
    for (const c of this.collabs.values()) {
      if (c.status === 'running' || c.status === 'stopping') {
        active = true;
        animated = true;
        break;
      }
    }
    if (!animated) {
      for (const r of this.teamRuns.values()) {
        if (r.status === 'running') {
          active = true;
          animated = true;
          break;
        }
      }
    }
    return { active, animated };
  }

  private paint(anyMoving: boolean): void {
    const calm = this.reducedMotion.matches;
    const nowMs = Date.now();
    for (const { desk, screen } of this.scene.desks) {
      const a = this.agents.get(this.deskOwner.get(desk) ?? '');
      const fire = this.fires.get(desk)!;
      const at = a?.state.fireAt;
      const onFire = !!(a && at && nowMs - at < 45_000 && this.extinguished.get(a.state.id) !== at);
      if (onFire) {
        this.litFires.add(desk);
        const flickerBucket = calm ? 0 : Math.floor(this.t * 20);
        const fireKey = `${desk.x},${desk.y}|${calm ? 1 : 0}|${flickerBucket}`;
        if (this.fireKeys.get(desk) !== fireKey) {
          this.fireKeys.set(desk, fireKey);
          fire.clear();
          const p = iso(desk.x + 0.5, desk.y + 0.5);
          const flicker = calm ? 0 : Math.sin(this.t * 12) * 3;
          fire.ellipse(p.x, p.y - 30, 19, 9).fill({ color: 0xdb702f, alpha: 0.18 });
          fire.poly([p.x - 12, p.y - 30, p.x - 8, p.y - 48, p.x - 2, p.y - 40, p.x + 3, p.y - 60 - flicker, p.x + 12, p.y - 37, p.x + 9, p.y - 28]).fill(0xd95532);
          fire.poly([p.x - 7, p.y - 30, p.x - 3, p.y - 43 - flicker, p.x + 2, p.y - 36, p.x + 6, p.y - 47, p.x + 8, p.y - 30]).fill(0xf7b45a);
        }
      } else if (this.litFires.has(desk)) {
        fire.clear();
        this.litFires.delete(desk);
        this.fireKeys.delete(desk);
      }

      let color = SCREEN.off;
      let alpha = 1;
      if (a && a.seated) {
        const act = a.state.activity;
        color = act === 'write' ? SCREEN.write : act === 'wait' ? SCREEN.wait : SCREEN.think;
        if (!calm) {
          alpha = act === 'write' ? 0.8 + Math.sin(this.t * 18) * 0.2 : act === 'wait' ? 0.6 + Math.sin(this.t * 6) * 0.4 : 1;
        } else {
          alpha = act === 'wait' ? 0.85 : 1;
        }
      } else if (a) {
        color = 0x2c3a52; // owner away: screensaver
      }
      const prev = this.screenCache.get(desk);
      if (!prev || prev.tint !== color || Math.abs(prev.alpha - alpha) > 0.01) {
        screen.tint = color;
        screen.alpha = alpha;
        this.screenCache.set(desk, { tint: color, alpha });
      }
    }

    const busy = [...this.agents.values()].some((a) => a.state.activity === 'bash' && !a.walking);
    this.scene.racks.forEach((r, i) => {
      const nextAlpha = busy ? (calm ? 0.92 : 0.85 + Math.sin(this.t * 12 + i) * 0.15) : 1;
      if (this.rackAlphaCache[i] === undefined || Math.abs(this.rackAlphaCache[i] - nextAlpha) > 0.01) {
        r.alpha = nextAlpha;
        this.rackAlphaCache[i] = nextAlpha;
      }
    });

    const linkState = this.hasActiveLinks();
    if (!linkState.active) {
      if (this.hasLinksContent) {
        this.links.clear();
        this.hasLinksContent = false;
      }
      this.linksDirty = false;
      return;
    }
    if (!this.linksDirty && !anyMoving && (calm || !linkState.animated)) return;
    this.linksDirty = false;
    this.hasLinksContent = true;

    const g = this.links;
    g.clear();
    const arcColor = this.dark ? HANDOFF_COLOR.dark : HANDOFF_COLOR.light;
    const subColor = this.dark ? SUBAGENT_COLOR.dark : SUBAGENT_COLOR.light;

    // Dotted line from each subagent to its parent.
    for (const a of this.agents.values()) {
      const p = a.state.parentId && this.agents.get(a.state.parentId);
      if (!p || a.leaving) continue;
      const s = iso(a.pos.x, a.pos.y);
      const e = iso(p.pos.x, p.pos.y);
      const n = Math.max(1, Math.floor(Math.hypot(e.x - s.x, e.y - s.y) / 10));
      for (let i = 0; i <= n; i++) {
        const f = i / n;
        g.circle(s.x + (e.x - s.x) * f, s.y - 20 + (e.y - s.y) * f, 1.6);
      }
      g.fill({ color: subColor, alpha: 0.72 });
    }

    // Curved handoff arcs between agents of consecutive turns while their collaboration works.
    for (const c of this.collabs.values()) {
      if (c.status !== 'running' && c.status !== 'stopping') continue;
      for (let i = 0; i + 1 < c.turns.length; i++) {
        const a = c.turns[i].agentId && this.agents.get(c.turns[i].agentId!);
        const b = c.turns[i + 1].agentId && this.agents.get(c.turns[i + 1].agentId!);
        if (!a || !b || a === b || a.leaving || b.leaving) continue;
        const s = iso(a.pos.x, a.pos.y);
        const e = iso(b.pos.x, b.pos.y);
        const progress = c.turns[i].status === 'done' ? 1 : 0.45;
        drawCurvedArc(g, { x: s.x, y: s.y - 24 }, { x: e.x, y: e.y - 24 }, arcColor, progress, this.t * 0.45 + i * 0.2, !calm);
      }
    }

    // Curved handoff arcs between consecutive agents in active team runs.
    for (const run of this.teamRuns.values()) {
      if (run.status !== 'running') continue;
      for (let i = 0; i + 1 < run.steps.length; i++) {
        const a = this.findAgentForStep(run.steps[i]);
        const b = this.findAgentForStep(run.steps[i + 1]);
        if (!a || !b || a === b || a.leaving || b.leaving) continue;
        const s = iso(a.pos.x, a.pos.y);
        const e = iso(b.pos.x, b.pos.y);
        const stepDone = run.steps[i].status === 'done';
        const stepRunning = run.steps[i].status === 'running' || run.steps[i + 1].status === 'running';
        const progress = stepDone ? 1 : stepRunning ? 0.55 : 0.2;
        drawCurvedArc(
          g,
          { x: s.x, y: s.y - 26 },
          { x: e.x, y: e.y - 26 },
          arcColor,
          progress,
          this.t * 0.5 + i * 0.25,
          !calm && (stepRunning || stepDone),
        );
      }
    }
  }

  /** Dispose all listeners, residents, agent sprites, and GPU resources safely. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.reducedMotion.removeEventListener?.('change', this.onReducedChange);
    try {
      this.scene.board.off('pointertap', this.onBoardTap);
    } catch {
      // Board may already be destroyed.
    }
    try {
      this.parcel.off('pointertap', this.onParcelTap);
    } catch {
      // Parcel may already be destroyed.
    }
    for (const [desk, handler] of this.fireHandlers) {
      const fire = this.fires.get(desk);
      try {
        fire?.off('pointertap', handler);
      } catch {
        // Ignore already-destroyed fire graphics.
      }
    }
    this.residents.destroy();
    for (const a of this.agents.values()) this.disposeAgent(a);
    this.agents.clear();
    this.agentTapHandlers.clear();
    this.deskOwner.clear();
    this.spotOwner.clear();
    this.fires.clear();
    this.fireHandlers.clear();
    this.fireKeys.clear();
    this.litFires.clear();
    this.extinguished.clear();
    this.screenCache.clear();
    this.rackAlphaCache = [];
    this.collabs.clear();
    this.teamRuns.clear();
    this.meetings.clear();
    this.handoffs.length = 0;
    this.handoffsKey = '';
    this.onSelect = undefined;
    this.onBoard = undefined;
    this.onUpdate = undefined;
    safeDestroy(this.world);
  }
}
