import type { Graphics } from 'pixi.js';
import type { Activity, Appearance, ModelInfo, Mood, Source } from '@land/protocol';

/** How a character looks: fixed for the agent's lifetime (the model or profile can still override it). */
export interface Look {
  kind: ModelInfo['kind'];
  shirt: number;
  skin: number;
  hair: number;
  bald?: boolean;
  glasses?: boolean;
  civilian?: boolean;
  /** Optional custom employee accessory override (matches Appearance['accessory']). */
  accessory?: Appearance['accessory'];
  /** Optional provider source accent when a custom outfit color overrides shirt. */
  source?: Source;
}

/** What it is doing this frame. */
export interface Pose {
  t: number;
  activity: Activity;
  walking: boolean;
  seated: boolean;
  mood?: Mood;
  /** Seconds spent in the current activity. */
  busyFor: number;
  expression?: 'grin' | 'tongue' | 'wink' | 'laugh' | 'surprised' | 'dizzy';
  /** Skip default torso arms when the caller renders custom arm poses or held props. */
  hideArms?: boolean;
}

const INK = 0x1f2430;
const HEX_COLOR_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Body scale per model: Haiku and the auto-reviewer are the small ones. */
export const KIND_SCALE: Partial<Record<ModelInfo['kind'], number>> = { haiku: 0.86, reviewer: 0.78 };

/** Strictly parse a CSS hex color (#rgb or #rrggbb) into a 24-bit integer, returning fallback if invalid. */
export function parseHexColor(value: string | undefined, fallback: number): number {
  if (typeof value !== 'string') return fallback;
  const match = value.trim().match(HEX_COLOR_RE);
  if (!match) return fallback;
  const raw = match[1];
  const hex = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw;
  const parsed = Number.parseInt(hex, 16);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Slightly darken or lighten a 24-bit RGB color by a signed factor in [-1, 1]. */
function shiftColor(color: number, amount: number): number {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  if (amount >= 0) {
    return (clamp(r + (255 - r) * amount) << 16) | (clamp(g + (255 - g) * amount) << 8) | clamp(b + (255 - b) * amount);
  }
  const f = 1 + amount;
  return (clamp(r * f) << 16) | (clamp(g * f) << 8) | clamp(b * f);
}

/**
 * Draw an architectural office character with feet at (0, 0). The silhouette and one
 * clean accent distinguish each provider and model; the face and emotes convey activity.
 * Returns the y coordinate of the top of the drawing, used for placing the name plate.
 */
export function drawCharacter(g: Graphics, look: Look, pose: Pose): number {
  const { t, activity: a, walking, seated, mood } = pose;
  const bob = walking ? Math.abs(Math.sin(t * 10)) * 2 : a === 'idle' ? Math.sin(t * 2) * 0.6 : 0;
  const swing = walking ? Math.sin(t * 10) * 3 : 0;
  const sit = seated ? 5 : 0;
  // Antigravity floats: no feet on the floor, a slow hover instead of steps.
  const floating = look.kind === 'antigravity';
  const lift = floating ? (seated ? 3 : 8) + Math.sin(t * 2.4) * 1.8 : 0;
  const bodyBottom = -7 + sit - (floating ? lift : bob);
  const bodyTop = bodyBottom - 13;
  const hy = bodyTop - 9; // head centre
  const R = 12;

  if (floating) g.ellipse(0, 0, 9 - lift * 0.3, 3.5 - lift * 0.1).fill({ color: 0x000000, alpha: 0.12 });
  else g.ellipse(0, 0, 12, 5).fill({ color: 0x000000, alpha: 0.18 });

  // Cape goes behind everything else.
  if (look.kind === 'opus' && !look.civilian) {
    g.poly([-8, bodyTop + 1, 8, bodyTop + 1, 12 + swing * 0.3, bodyBottom + 4, -12 + swing * 0.3, bodyBottom + 4]).fill(0x5b21b6);
  }

  drawLegs(g, floating, seated, bodyBottom, swing, t);
  drawBody(g, look, bodyTop, bodyBottom);

  // Skip default arms when the caller renders custom arm poses or held props (prevents 4-arm artifacts).
  if (!pose.hideArms) {
    drawArms(g, look, pose, bodyTop, hy);
  }

  // Head and face
  g.circle(0, hy, R).fill(look.skin);
  if (!look.bald) drawHair(g, look, hy, R);
  else g.ellipse(-3, hy - 6, 4, 2).fill({ color: 0xffffff, alpha: 0.24 });

  // Unified eyewear check so glasses are drawn at most ONCE (no double frames with read/accessory/shades).
  const hasGlasses = Boolean(look.glasses || look.accessory === 'glasses');
  const wearingShades = mood === 'cool' && !pose.expression;
  drawFace(g, pose, hy, hasGlasses);
  if (hasGlasses && !wearingShades) {
    drawGlasses(g, hy);
  }

  const customCap = look.accessory === 'cap';
  if (customCap) {
    drawStudioCap(g, look, hy, R);
  } else if (!look.civilian) {
    drawHeadwear(g, look, hy, R, t);
  }
  drawAccessory(g, look, hy, R, bodyTop);

  const headPad = headClearance(look, customCap);
  const top = drawEmotes(g, pose, bodyTop, hy, R, hy - R - headPad);
  return top;
}

function drawLegs(g: Graphics, floating: boolean, seated: boolean, bodyBottom: number, swing: number, t: number): void {
  if (floating) {
    g.ellipse(0, bodyBottom + 4, 6, 2.5).fill({ color: 0x8ab4f8, alpha: 0.35 + Math.sin(t * 6) * 0.15 });
    g.roundRect(-5, bodyBottom - 1, 4, 5, 2).fill(0x2f3542);
    g.roundRect(1, bodyBottom - 1, 4, 5, 2).fill(0x2f3542);
  } else if (!seated) {
    g.roundRect(-5 + swing * 0.3, -9, 4, 9, 2).fill(0x2f3542);
    g.roundRect(1 - swing * 0.3, -9, 4, 9, 2).fill(0x2f3542);
  } else {
    g.roundRect(-6, -7, 12, 4, 2).fill(0x2f3542);
  }
}

function drawBody(g: Graphics, look: Look, bodyTop: number, bodyBottom: number): void {
  g.roundRect(-8, bodyTop, 16, 13, 5).fill(look.shirt);
  if (look.civilian) return;

  const trim = shiftColor(look.shirt, 0.32);
  const darkTrim = shiftColor(look.shirt, -0.26);

  switch (look.kind) {
    case 'claude':
      // Architectural drafting collar + slim vertical placket accent
      g.poly([-4.5, bodyTop, 0, bodyTop + 4.5, 4.5, bodyTop]).fill(0xf7efe7);
      g.rect(-0.8, bodyTop + 4.5, 1.6, 6.5).fill(darkTrim);
      g.circle(4, bodyTop + 5, 1.3).fill(0xf7efe7);
      break;
    case 'opus':
      // Gold clasp at throat
      g.circle(0, bodyTop + 2.2, 2).fill(0xfacc15);
      break;
    case 'sonnet':
      // Knit scarf unless custom scarf accessory replaces it
      if (look.accessory !== 'scarf') {
        g.roundRect(-8, bodyTop - 1, 16, 4, 2).fill(0xf59e0b);
      }
      break;
    case 'terra':
      g.roundRect(-6, bodyTop + 4, 12, 10, 2).fill(0x8b5a2b); // apron
      g.rect(-3, bodyTop + 8, 6, 4).fill(0x6b4423); // pocket
      g.rect(2, bodyTop + 4, 1.6, 6).fill(0x9ca3af); // wrench handle
      break;
    case 'sol':
      g.circle(-4, bodyTop + 4, 2).fill(0xfacc15); // sun pin
      break;
    case 'codex':
      // Clean drafting shoulder seam and chest pocket strip
      g.rect(-7, bodyTop + 2, 14, 1.4).fill(trim);
      g.roundRect(2, bodyTop + 5, 4.5, 4, 1).fill(darkTrim);
      g.rect(2.8, bodyTop + 5.8, 2.9, 1).fill(0xe3efe9);
      break;
    case 'antigravity':
      // Sleek vertical seam chevron
      g.poly([0, bodyTop + 2, 3.2, bodyTop + 6, 0, bodyTop + 10, -3.2, bodyTop + 6]).fill({ color: 0xdbeafe, alpha: 0.5 });
      break;
    case 'gemini':
      // Symmetrical twin-facet prism emblem on chest
      g.poly([-5, bodyTop, 0, bodyTop + 3.5, 5, bodyTop]).fill(0xe8eef8);
      g.poly([0, bodyTop + 4.4, 3.2, bodyTop + 7.5, 0, bodyTop + 10.6, -3.2, bodyTop + 7.5]).fill(0xe8eef8);
      g.poly([0, bodyTop + 5.7, 1.8, bodyTop + 7.5, 0, bodyTop + 9.3, -1.8, bodyTop + 7.5]).fill(0x28568f);
      break;
    case 'ollama':
      // Cozy rolled turtleneck collar + ribbed hem strip
      g.roundRect(-7.5, bodyTop - 1.5, 15, 4.2, 2).fill(trim);
      g.roundRect(-7.5, bodyBottom - 2.6, 15, 2.6, 1.2).fill(darkTrim);
      g.rect(-4, bodyTop + 5.5, 8, 1).fill({ color: 0xffffff, alpha: 0.22 });
      break;
    case 'devin':
      // Crisp engineering jacket lapels + teal badge strip
      g.poly([-6, bodyTop, 0, bodyTop + 5, 6, bodyTop]).fill(0x1f3640);
      g.rect(-1, bodyTop + 4.5, 2, 7).fill(0x78c7db);
      g.roundRect(2.5, bodyTop + 5, 4, 2, 0.8).fill(0x78c7db);
      break;
    case 'demo':
      g.poly([-3.5, bodyTop, 0, bodyTop + 3.8, 3.5, bodyTop]).fill({ color: 0xffffff, alpha: 0.45 });
      break;
  }
}

function drawArms(g: Graphics, look: Look, pose: Pose, bodyTop: number, hy: number): void {
  const { t, activity: a, walking, seated } = pose;
  const typing = seated && a === 'write' ? Math.sin(t * 28) * 1.8 : 0;
  if (a === 'wait') {
    g.roundRect(7, hy - 4, 4, 17, 2).fill(look.shirt); // hand up
    g.circle(9, hy - 6, 3).fill(look.skin);
    g.roundRect(-11, bodyTop + 2, 4, 10, 2).fill(look.shirt);
    return;
  }
  g.roundRect(-11, bodyTop + 2 + typing, 4, 10, 2).fill(look.shirt);
  g.roundRect(7, bodyTop + 2 - typing, 4, 10, 2).fill(look.shirt);
  if (a === 'idle' && !walking) {
    g.roundRect(9, bodyTop + 6, 5, 6, 1).fill(0xffffff); // coffee
    g.rect(10, bodyTop + 7, 3, 1.5).fill(0x6f4e37);
  } else if (look.kind === 'reviewer') {
    g.moveTo(11, bodyTop + 10).lineTo(15, bodyTop + 4).stroke({ width: 2, color: 0x6b4423 });
    g.circle(17, bodyTop + 1, 4).fill({ color: 0xbfe3f5, alpha: 0.6 }).stroke({ width: 1.5, color: 0x374151 });
  } else if (look.kind === 'sol' && a !== 'write') {
    g.rect(9, bodyTop + 4, 6, 8).fill(0xffffff).stroke({ width: 0.8, color: 0x9ca3af }); // notebook
  } else if (a === 'plan') {
    g.rect(10, bodyTop - 2, 2, 8).fill(0xef4444); // marker
  }
}

function drawHair(g: Graphics, look: Look, hy: number, R: number): void {
  switch (look.kind) {
    case 'claude':
    case 'codex':
      g.ellipse(0, hy - R + 3, R - 1, 5).fill(look.hair);
      g.ellipse(3, hy - R, 3, 4).fill(look.hair); // architectural side tuft
      break;
    case 'gemini':
      // Sleek symmetrical double-parted crest
      g.ellipse(-4, hy - R + 3, R * 0.58, 4.6).fill(look.hair);
      g.ellipse(4, hy - R + 3, R * 0.58, 4.6).fill(look.hair);
      break;
    case 'ollama':
      // Soft rounded wool-like fringe under beanie
      g.ellipse(-5, hy - R + 4.5, 5, 3.6).fill(look.hair);
      g.ellipse(0, hy - R + 4, 6, 4).fill(look.hair);
      g.ellipse(5, hy - R + 4.5, 5, 3.6).fill(look.hair);
      break;
    case 'devin':
      // Clean swept-back engineering fringe
      g.ellipse(0, hy - R + 3.2, R - 0.5, 4.8).fill(look.hair);
      g.ellipse(-4, hy - R + 1, 3.5, 3).fill(look.hair);
      break;
    case 'haiku':
    case 'reviewer':
      g.ellipse(0, hy - R + 4, R - 3, 4).fill(look.hair);
      break;
    default:
      g.ellipse(0, hy - R + 4, R - 1, 5).fill(look.hair);
  }
}

function drawGlasses(g: Graphics, hy: number): void {
  g.roundRect(-9, hy - 2, 8, 7, 2).fill({ color: 0xbfe3f5, alpha: 0.22 }).stroke({ width: 1.5, color: INK });
  g.roundRect(1, hy - 2, 8, 7, 2).fill({ color: 0xbfe3f5, alpha: 0.22 }).stroke({ width: 1.5, color: INK });
  g.moveTo(-1, hy).lineTo(1, hy).stroke({ width: 1.5, color: INK });
}

function drawFace(g: Graphics, pose: Pose, hy: number, hasGlasses: boolean): void {
  const { activity: a, mood, t } = pose;
  if (pose.expression) {
    drawExpressionFace(g, pose.expression, hy, t);
    return;
  }
  const ex = 4.5;
  const ey = hy + 1;
  const blink = Math.sin(t * 1.7) > 0.985;
  const cool = mood === 'cool';

  // Cheeks
  g.ellipse(-7, hy + 4, 2.2, 1.3).fill({ color: 0xf472b6, alpha: 0.35 });
  g.ellipse(7, hy + 4, 2.2, 1.3).fill({ color: 0xf472b6, alpha: 0.35 });

  if (cool) {
    // Pixel shades after green tests
    g.rect(-9, ey - 3, 18, 2).fill(INK);
    g.rect(-8, ey - 1, 6, 3).fill(INK);
    g.rect(2, ey - 1, 6, 3).fill(INK);
    g.rect(-7, ey - 1, 2, 1).fill(0xffffff);
    g.rect(3, ey - 1, 2, 1).fill(0xffffff);
  } else if (a === 'idle') {
    for (const x of [-ex, ex]) g.moveTo(x - 2, ey + 0.5).quadraticCurveTo(x, ey - 2, x + 2, ey + 0.5).stroke({ width: 1.3, color: INK });
  } else if (a === 'bash' || a === 'web') {
    for (const x of [-ex, ex]) {
      g.circle(x, ey, 2.8).fill(0xffffff).stroke({ width: 0.8, color: INK });
      g.circle(x + (a === 'web' ? Math.sin(t * 2) : 0), ey + 0.5, 1.4).fill(INK);
    }
  } else if (blink) {
    for (const x of [-ex, ex]) g.rect(x - 1.8, ey, 3.6, 1).fill(INK);
  } else {
    const lookY = a === 'think' ? -1.5 : a === 'read' ? 1 : 0;
    for (const x of [-ex, ex]) {
      g.circle(x, ey + lookY, 1.9).fill(INK);
      g.circle(x + 0.6, ey + lookY - 0.7, 0.6).fill(0xffffff);
    }
  }

  // Brows
  if (a === 'write' && !cool) {
    g.moveTo(-7, ey - 5).lineTo(-2, ey - 3).stroke({ width: 1.4, color: INK });
    g.moveTo(7, ey - 5).lineTo(2, ey - 3).stroke({ width: 1.4, color: INK });
  } else if (a === 'wait' || mood === 'fail') {
    g.moveTo(-7, ey - 3).lineTo(-2, ey - 5).stroke({ width: 1.2, color: INK });
    g.moveTo(7, ey - 3).lineTo(2, ey - 5).stroke({ width: 1.2, color: INK });
  }

  // Reading glasses only when character is not already wearing shades or preset/accessory glasses
  if (a === 'read' && !cool && !hasGlasses) {
    g.circle(-ex, ey + 1, 3.4).stroke({ width: 1, color: 0x374151 });
    g.circle(ex, ey + 1, 3.4).stroke({ width: 1, color: 0x374151 });
    g.moveTo(-1.1, ey + 1).lineTo(1.1, ey + 1).stroke({ width: 1, color: 0x374151 });
  }

  // Mouth
  const my = hy + 6;
  if (a === 'talk') {
    g.ellipse(0, my, 2.4, 1 + Math.abs(Math.sin(t * 12)) * 1.8).fill(0x7f1d1d);
  } else if (a === 'wait') {
    g.circle(0, my, 1.6).fill(0x7f1d1d);
  } else if (a === 'write' && !cool) {
    g.roundRect(-3, my - 1, 6, 2.6, 1).fill(0xffffff).stroke({ width: 0.8, color: INK }); // focused teeth
    g.moveTo(-3, my + 0.3).lineTo(3, my + 0.3).stroke({ width: 0.5, color: INK });
  } else if (mood === 'fail') {
    g.moveTo(-3, my + 1.5).quadraticCurveTo(0, my - 1.5, 3, my + 1.5).stroke({ width: 1.2, color: INK });
  } else if (cool) {
    g.moveTo(-1, my + 0.5).quadraticCurveTo(2, my + 2, 4, my - 0.5).stroke({ width: 1.2, color: INK }); // smirk
  } else {
    g.moveTo(-2.5, my - 0.5).quadraticCurveTo(0, my + 2, 2.5, my - 0.5).stroke({ width: 1.2, color: INK });
  }
}

function drawExpressionFace(g: Graphics, expression: NonNullable<Pose['expression']>, hy: number, t: number): void {
  for (const x of [-4.5, 4.5]) {
    if (expression === 'laugh' || (expression === 'wink' && x > 0)) {
      g.moveTo(x - 2.5, hy + 1).quadraticCurveTo(x, hy - 2, x + 2.5, hy + 1).stroke({ width: 1.5, color: INK });
    } else if (expression === 'dizzy') {
      g.moveTo(x - 2, hy - 1).lineTo(x + 2, hy + 3).moveTo(x + 2, hy - 1).lineTo(x - 2, hy + 3).stroke({ width: 1.4, color: INK });
    } else {
      g.circle(x, hy + 1, expression === 'surprised' ? 3 : 2).fill(0xffffff);
      g.circle(x + (expression === 'tongue' ? (x < 0 ? 1 : -1) : 0), hy + 1, 1.4).fill(INK);
    }
  }
  if (expression === 'surprised') {
    g.ellipse(0, hy + 7, 2.6, 3.5).fill(0x7f1d1d);
    return;
  }
  g.ellipse(0, hy + 7, expression === 'laugh' ? 5 : 4, expression === 'laugh' ? 3 + Math.abs(Math.sin(t * 9)) : 2.5).fill(0x7f1d1d);
  if (expression === 'tongue') g.roundRect(0, hy + 7, 4, 5, 2).fill(0xf0879a);
  else g.rect(-3, hy + 5, 6, 1.5).fill(0xffffff);
}

function drawHeadwear(g: Graphics, look: Look, hy: number, R: number, t: number): void {
  const top = hy - R;
  switch (look.kind) {
    case 'claude': // drafting stylus behind the ear + warm brass clip
      g.rect(R - 4, hy - 8, 2.4, 9.5).fill(0xd97757);
      g.rect(R - 4, hy - 9.5, 2.4, 1.5).fill(0xf7efe7);
      g.roundRect(-8, top + 2.5, 5, 2, 1).fill(0xf7efe7);
      break;
    case 'opus': // crown
      g.poly([-7, top + 3, -7, top - 4, -3.5, top, 0, top - 6, 3.5, top, 7, top - 4, 7, top + 3]).fill(0xfacc15);
      g.circle(0, top - 1, 1.3).fill(0xef4444);
      break;
    case 'sonnet': // beret
      g.ellipse(-2, top + 1, 11, 4.5).fill(0x9f1239);
      g.rect(-2.5, top - 5, 1.6, 3).fill(0x9f1239);
      break;
    case 'haiku': // sprout
      g.moveTo(0, top + 2).lineTo(0, top - 6).stroke({ width: 1.4, color: 0x15803d });
      g.ellipse(-3, top - 6, 3, 1.6).fill(0x22c55e);
      g.ellipse(3, top - 7 + Math.sin(t * 3) * 0.6, 3, 1.6).fill(0x4ade80);
      break;
    case 'fable': // storyteller's pointed hat
      g.poly([-10, top + 3, 10, top + 3, 2, top - 16]).fill(0x1e3a8a);
      g.circle(0, top - 4, 1.6).fill(0xfde047);
      break;
    case 'sol': // pencil behind the ear
      g.rect(R - 4, hy - 8, 2.5, 9).fill(0xfacc15);
      g.rect(R - 4, hy - 9, 2.5, 1.5).fill(0xf9a8d4);
      break;
    case 'terra': // work bandana
      g.roundRect(-R, top + 3, R * 2, 3.5, 1.5).fill(0x15803d);
      break;
    case 'luna': // nightcap with a moon
      g.poly([-10, top + 3, 10, top + 3, 13, top - 9]).fill(0x312e81);
      g.circle(13, top - 9, 2.5).fill(0xffffff);
      g.circle(-3, top - 1, 2.2).fill(0xfde68a);
      g.circle(-2, top - 1.6, 2.2).fill(0x312e81);
      break;
    case 'astra': // antenna with a star
      g.moveTo(0, top + 1).lineTo(0, top - 9).stroke({ width: 1.2, color: 0x6b7280 });
      star(g, 0, top - 11, 3.5, 0xfacc15);
      break;
    case 'reviewer': // inspector cap
      g.roundRect(-9, top, 18, 4, 2).fill(0x1f2937);
      g.rect(-2, top + 0.5, 4, 3).fill(0xfacc15);
      break;
    case 'antigravity': {
      g.ellipse(0, hy - 2, R + 5, 4.5).stroke({ width: 1.2, color: 0x8ab4f8, alpha: 0.9 });
      const a = t * 1.6;
      const px = Math.cos(a) * (R + 5);
      const py = hy - 2 + Math.sin(a) * 4.5;
      g.circle(px, py, 2).fill(0xfbbc04);
      break;
    }
    case 'codex': // architectural visor
      g.roundRect(-R + 1, hy - 6, R * 2 - 2, 3, 1.5).fill(0x0f766e);
      break;
    case 'gemini': // crisp faceted prism headset pin above forehead
      g.poly([-4.8, top - 2, -2.4, top - 8, 2.4, top - 8, 4.8, top - 2, 0, top + 0.5]).fill(0x3b7dd8);
      g.poly([-2.4, top - 8, 2.4, top - 8, 0, top - 2.2]).fill(0x7fb0f0);
      g.poly([-2.2, top - 2.8, 0, top - 5.2, 2.2, top - 2.8, 0, top - 0.8]).fill(0xe8eef8);
      break;
    case 'ollama': // cozy folded-cuff knit beanie with small stubby ear tabs
      g.roundRect(-7.5, top - 5.5, 4.2, 6, 2).fill(0x2d6a53);
      g.roundRect(3.3, top - 5.5, 4.2, 6, 2).fill(0x2d6a53);
      g.ellipse(0, top + 1.5, R - 1, 4.5).fill(0x3d8b6c);
      g.roundRect(-R + 0.5, top + 1.2, R * 2 - 1, 3.6, 1.6).fill(0x2b453a);
      break;
    case 'devin': // crisp engineering visor band
      g.roundRect(-R + 0.5, top + 2, R * 2 - 1, 3.2, 1.4).fill(0x2a5c6b);
      g.roundRect(-7.5, top + 2.8, 15, 2, 0.9).fill({ color: 0x78c7db, alpha: 0.9 });
      break;
    case 'demo': // party hat
      g.poly([-6, top + 3, 6, top + 3, 0, top - 10]).fill(0xf472b6);
      g.circle(0, top - 10, 1.8).fill(0xfde047);
      break;
  }
}

function drawStudioCap(g: Graphics, look: Look, hy: number, R: number): void {
  const top = hy - R;
  const capMain = shiftColor(look.shirt, -0.22);
  const capBrim = shiftColor(look.shirt, -0.4);
  g.ellipse(0, top + 2.5, R - 0.5, 5.2).fill(capMain);
  g.roundRect(-R + 0.5, top + 1.5, R * 2 + 2.5, 3, 1.5).fill(capBrim);
  g.circle(0, top - 2.2, 1.2).fill(capBrim);
}

function drawAccessory(g: Graphics, look: Look, hy: number, R: number, bodyTop: number): void {
  switch (look.accessory) {
    case 'headphones': {
      const bandTop = hy - R - 2;
      g.moveTo(-R - 0.5, hy).quadraticCurveTo(0, bandTop - 4, R + 0.5, hy).stroke({ width: 2.2, color: 0x2f3542 });
      g.roundRect(-R - 2.6, hy - 3.5, 4, 8, 2).fill(0x2f3542);
      g.roundRect(R - 1.4, hy - 3.5, 4, 8, 2).fill(0x2f3542);
      g.rect(-R - 1.6, hy - 1.5, 1.5, 4).fill(shiftColor(look.shirt, 0.25));
      g.rect(R + 0.1, hy - 1.5, 1.5, 4).fill(shiftColor(look.shirt, 0.25));
      break;
    }
    case 'scarf': {
      const scarfColor = shiftColor(look.shirt, 0.35);
      const scarfDark = shiftColor(look.shirt, -0.15);
      g.roundRect(-8, bodyTop - 1, 16, 4, 2).fill(scarfColor);
      g.roundRect(-6.5, bodyTop + 2.5, 3.8, 7.5, 1.2).fill(scarfDark);
      break;
    }
    case 'badge':
      // Lanyard + crisp architectural ID card on chest
      g.moveTo(-4, bodyTop).lineTo(0, bodyTop + 5.5).lineTo(4, bodyTop).stroke({ width: 1, color: 0xe5e7eb });
      g.roundRect(-2.4, bodyTop + 5.5, 4.8, 5.8, 0.8).fill(0xffffff).stroke({ width: 0.7, color: 0x4b5563 });
      g.rect(-1.6, bodyTop + 6.4, 3.2, 1.3).fill(shiftColor(look.shirt, 0.1));
      break;
    default:
      break;
  }
}

function headClearance(look: Look, customCap: boolean): number {
  if (customCap) return 7;
  if (look.accessory === 'headphones') return 8;
  if (look.civilian) return 4;
  switch (look.kind) {
    case 'fable':
      return 17;
    case 'luna':
    case 'astra':
      return 15;
    case 'gemini':
      return 12;
    case 'demo':
      return 11;
    case 'ollama':
      return 9;
    case 'devin':
      return 6;
    case 'opus':
    case 'haiku':
    case 'sonnet':
    case 'antigravity':
      return 8;
    default:
      return 4;
  }
}

function drawEmotes(g: Graphics, pose: Pose, bodyTop: number, hy: number, R: number, initialTop: number): number {
  const { t, activity: a, walking, seated, mood, busyFor } = pose;
  let top = initialTop;
  if (a === 'wait') {
    const pulse = 1 + Math.sin(t * 7) * 0.12;
    g.circle(0, top - 10, 7 * pulse).fill(0xf59e0b);
    g.roundRect(-1.2, top - 14, 2.4, 6, 1).fill(0xffffff);
    g.circle(0, top - 6.5, 1.3).fill(0xffffff);
    top -= 18;
    // Sweat drop sliding down the temple
    const drop = (t * 0.8) % 1;
    g.circle(-R + 1, hy - 4 + drop * 8, 2.2).fill({ color: 0x7dd3fc, alpha: 1 - drop * 0.6 });
  }
  if (a === 'bash' && busyFor > 20) {
    const on = Math.sin(t * 8) > 0;
    g.circle(R - 1, top - 4, 4).fill(on ? 0xfde047 : 0x78716c);
    g.rect(R - 2.5, top, 3, 3).fill(0x57534e);
  }
  if (a === 'idle' && busyFor > 120 && !walking) {
    const z = (t * 0.6) % 1;
    for (let i = 0; i < 3; i++) {
      const k = (z + i / 3) % 1;
      g.rect(6 + k * 10, top - k * 16, 4 + i, 1.2).fill({ color: INK, alpha: 1 - k });
    }
  }
  if (a === 'write' && seated) {
    for (let i = 0; i < 3; i++) {
      g.rect(-18 - (i % 2) * 3, bodyTop + 2 + i * 4, 5, 1).fill({ color: INK, alpha: 0.35 + 0.3 * Math.abs(Math.sin(t * 20 + i)) });
    }
  }
  if (mood === 'fail') {
    g.circle(-4.5, hy + 5 + ((t * 2) % 1) * 4, 1.4).fill(0x60a5fa);
    g.circle(4.5, hy + 5 + ((t * 2 + 0.5) % 1) * 4, 1.4).fill(0x60a5fa);
  }
  return top;
}

function star(g: Graphics, x: number, y: number, r: number, color: number): void {
  const pts: number[] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 ? r * 0.45 : r;
    pts.push(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  g.poly(pts).fill(color);
}
