import { Container, Graphics, Text } from 'pixi.js';
import { box, depth, diamond, iso } from './iso';
import type { Tile } from './layout';

/** The campus is part of the same world as the office, including camera fitting. */
export const CAMPUS_BOUNDS = { minX: 0, minY: 0, maxX: 32, maxY: 30 };

const SLAB_H = 9;
const TREES: Tile[] = [
  { x: 1, y: 19 }, { x: 8, y: 20 }, { x: 15, y: 20 }, { x: 23, y: 20 },
  { x: 30, y: 2 }, { x: 30, y: 12 }, { x: 26, y: 16 }, { x: 30, y: 21 },
];
const BENCHES: Tile[] = [{ x: 16, y: 22 }, { x: 21, y: 22 }, { x: 26, y: 12 }];
const TABLES: Tile[] = [{ x: 3, y: 20 }, { x: 6, y: 22 }];
const LAMPS: Tile[] = [{ x: 2, y: 24 }, { x: 23, y: 24 }];
const BIKE_RACK: Tile[] = [{ x: 18, y: 24 }, { x: 19, y: 24 }, { x: 20, y: 24 }];
const RIPPLES: readonly { x: number; y: number; rx: number; ry: number; phase: number }[] = [
  { x: 27, y: 7, rx: 12, ry: 4.8, phase: 0 },
  { x: 28.5, y: 8.4, rx: 13, ry: 5, phase: 0.34 },
  { x: 26.9, y: 8.6, rx: 10.5, ry: 4.2, phase: 0.68 },
];

const area = (x: number, y: number, w: number, h: number): Tile[] =>
  Array.from({ length: w * h }, (_, i) => ({ x: x + i % w, y: y + Math.floor(i / w) }));

/** Footprints shared with navigation; the central entrance and crossing stay clear. */
export const CAMPUS_OBSTACLES: Tile[] = [
  ...TREES, ...BENCHES.flatMap((t) => area(t.x, t.y, 2, 1)),
  ...TABLES.flatMap((t) => area(t.x, t.y, 2, 2)), ...BIKE_RACK,
  ...area(26, 6, 4, 4), ...LAMPS,
];

interface Palette {
  readonly slab: number;
  readonly slabGrassLip: number;
  readonly groundShadow: number;
  readonly groundShadowAlpha: number;
  readonly stone: number;
  readonly stoneAlt: number;
  readonly grass: number;
  readonly darkGrass: number;
  readonly pathMain: number;
  readonly pathCross: number;
  readonly entryPath: number;
  readonly entryEdge: number;
  readonly deck: number;
  readonly deckLine: number;
  readonly deckLineAlpha: number;
  readonly road: number;
  readonly curbTop: number;
  readonly curbBot: number;
  readonly dash: number;
  readonly crosswalk: number;
  readonly tactile: number;
  readonly timber: number;
  readonly metal: number;
  readonly cream: number;
  readonly planter: number;
  readonly trunk: number;
  readonly leafDark: number;
  readonly leafMid: number;
  readonly leafTop: number;
  readonly leafHi: number;
  readonly leafHiAlpha: number;
  readonly shadow: number;
  readonly shadowAlpha: number;
  readonly chair: number;
  readonly umbrellaL: number;
  readonly umbrellaR: number;
  readonly umbrellaRib: number;
  readonly lampBulb: number;
  readonly bikeStand: number;
  readonly bikeFrame: number;
  readonly pondRim: number;
  readonly pondWater: number;
  readonly pondRipple: number;
  readonly pondRippleAlpha: number;
  readonly pondPad: number;
  readonly signText: number;
  readonly courtyardText: number;
  readonly courtyardTextAlpha: number;
  readonly carShadow: number;
  readonly carShadowAlpha: number;
  readonly carBody: number;
  readonly carRoof: number;
  readonly carGlass: number;
  readonly tire: number;
  readonly hub: number;
}

const LIGHT_PALETTE: Palette = {
  slab: 0xb5bcae, slabGrassLip: 0x839673, groundShadow: 0x34463c, groundShadowAlpha: 0.11,
  stone: 0xd8d6c8, stoneAlt: 0xe1dfd2, grass: 0x9eaf8c, darkGrass: 0x8fa47e,
  pathMain: 0xd8d4bf, pathCross: 0xe5dfcb, entryPath: 0xeee9db, entryEdge: 0xb8b49d,
  deck: 0xc19a76, deckLine: 0x997957, deckLineAlpha: 0.45,
  road: 0x65736e, curbTop: 0xf0e9d8, curbBot: 0xe4decd, dash: 0xe1dcc6, crosswalk: 0xf3eddc, tactile: 0xd0af67,
  timber: 0xb98661, metal: 0x394e49, cream: 0xf0e6d2,
  planter: 0xadae94, trunk: 0x7e6750,
  leafDark: 0x62845e, leafMid: 0x779568, leafTop: 0x88a675, leafHi: 0xb4c68c, leafHiAlpha: 0.45,
  shadow: 0x3c5745, shadowAlpha: 0.13,
  chair: 0x8a9b7f, umbrellaL: 0xe7c79c, umbrellaR: 0xd7ad7f, umbrellaRib: 0xf6e6c8,
  lampBulb: 0xffe9ae, bikeStand: 0x8c9a91, bikeFrame: 0xb47254,
  pondRim: 0xc9ccba, pondWater: 0x8fb6ad, pondRipple: 0xc3ded1, pondRippleAlpha: 0.65, pondPad: 0x789a69,
  signText: 0xf0e6d2, courtyardText: 0x627364, courtyardTextAlpha: 0.95,
  carShadow: 0x293b37, carShadowAlpha: 0.15, carBody: 0xc47755, carRoof: 0xdfae85, carGlass: 0x91b7b0,
  tire: 0x303a37, hub: 0xbabfb6,
};

const DARK_PALETTE: Palette = {
  slab: 0x262f2b, slabGrassLip: 0x26382d, groundShadow: 0x070a09, groundShadowAlpha: 0.46,
  stone: 0x2e3733, stoneAlt: 0x343f3a, grass: 0x243429, darkGrass: 0x1e2c23,
  pathMain: 0x383f39, pathCross: 0x414842, entryPath: 0x444b45, entryEdge: 0x252c28,
  deck: 0x48382b, deckLine: 0x2b2119, deckLineAlpha: 0.55,
  road: 0x1f2624, curbTop: 0x525a54, curbBot: 0x464e48, dash: 0x5e675f, crosswalk: 0x666f67, tactile: 0x7d683d,
  timber: 0x5b4130, metal: 0x1c2623, cream: 0xbab4a4,
  planter: 0x3b423c, trunk: 0x382d24,
  leafDark: 0x203227, leafMid: 0x283e30, leafTop: 0x314a39, leafHi: 0x4d6b57, leafHiAlpha: 0.35,
  shadow: 0x0c120f, shadowAlpha: 0.34,
  chair: 0x39473d, umbrellaL: 0x5e4e3d, umbrellaR: 0x4e4032, umbrellaRib: 0x7d6852,
  lampBulb: 0xffdf8a, bikeStand: 0x45524c, bikeFrame: 0x6e4332,
  pondRim: 0x424a44, pondWater: 0x223b3b, pondRipple: 0x5a8c89, pondRippleAlpha: 0.52, pondPad: 0x2b4534,
  signText: 0xe8e0cd, courtyardText: 0x73857b, courtyardTextAlpha: 0.72,
  carShadow: 0x090d0b, carShadowAlpha: 0.42, carBody: 0x6b3f2d, carRoof: 0x855c42, carGlass: 0x41605e,
  tire: 0x141918, hub: 0x5e6561,
};

export interface CampusHandle {
  update(dt: number): void;
  setTheme(dark: boolean): void;
}

export function buildCampus(world: Container): CampusHandle {
  const painters: Array<(p: Palette, dark: boolean) => void> = [];
  const register = (fn: (p: Palette, dark: boolean) => void) => painters.push(fn);

  const groundLayer = new Container();
  groundLayer.zIndex = -110000;
  const groundGfx = new Graphics();
  const groundShadowGfx = new Graphics();
  const courtyardLabel = new Text({
    text: 'land.inc / ГОРОДСКОЙ ДВОР',
    style: { fontFamily: 'system-ui, sans-serif', fontSize: 12, fontWeight: '600', fill: LIGHT_PALETTE.courtyardText, letterSpacing: 2 },
  });
  const labelPos = iso(18.5, 19.3);
  courtyardLabel.anchor.set(0.5);
  courtyardLabel.position.set(labelPos.x, labelPos.y);
  courtyardLabel.skew.set(-0.46, 0.46);
  groundLayer.addChild(groundGfx, courtyardLabel, groundShadowGfx);
  world.addChild(groundLayer);
  register((p) => {
    groundGfx.clear();
    groundShadowGfx.clear();
    drawGround(groundGfx, p);
    drawGroundShadows(groundShadowGfx, p);
    courtyardLabel.style.fill = p.courtyardText;
    courtyardLabel.alpha = p.courtyardTextAlpha;
  });

  // Warm ambient ground pools toggled cleanly in dark mode.
  const nightPools = new Graphics();
  nightPools.zIndex = -100500;
  nightPools.visible = false;
  drawNightPools(nightPools);
  world.addChild(nightPools);

  const addSorted = (zIndex: number, paint: (g: Graphics, p: Palette) => void): Graphics => {
    const g = new Graphics();
    g.zIndex = zIndex;
    world.addChild(g);
    register((p) => {
      g.clear();
      paint(g, p);
    });
    return g;
  };

  for (const t of TREES) addSorted(depth(t.x + 0.5, t.y + 0.5), (g, p) => drawTree(g, t, p));

  // Split 2x1 benches into two halves so characters beside front-left / back-right tiles sort accurately.
  for (const t of BENCHES) {
    addSorted(depth(t.x + 0.5, t.y + 0.45), (g, p) => drawBenchHalf(g, t, 0, p));
    addSorted(depth(t.x + 1.5, t.y + 0.45), (g, p) => drawBenchHalf(g, t, 1, p));
  }

  // Split 2x2 café tables so chairs and the central table/umbrella sort cleanly around walkers.
  const cafeGlows: Graphics[] = [];
  for (const t of TABLES) {
    addSorted(depth(t.x + 0.2, t.y + 0.825), (g, p) => drawCafeChair(g, t.x, t.y + 0.55, p));
    const tableZ = depth(t.x + 0.8, t.y + 0.8);
    addSorted(tableZ, (g, p) => drawCafeTable(g, t, p));
    addSorted(depth(t.x + 1.7, t.y + 0.825), (g, p) => drawCafeChair(g, t.x + 1.5, t.y + 0.55, p));
    const lantern = new Graphics();
    const lp = iso(t.x + 0.8, t.y + 0.8);
    lantern.circle(lp.x, lp.y - 54, 18).fill({ color: 0xffc966, alpha: 0.14 });
    lantern.circle(lp.x, lp.y - 54, 6).fill({ color: 0xffe4a1, alpha: 0.32 });
    lantern.zIndex = tableZ + 0.4;
    lantern.visible = false;
    world.addChild(lantern);
    cafeGlows.push(lantern);
  }

  const lampGlows: Graphics[] = [];
  for (const t of LAMPS) {
    const z = depth(t.x + 0.5, t.y + 0.5);
    addSorted(z, (g, p) => drawLamp(g, t, p));
    const halo = new Graphics();
    const lp = iso(t.x + 0.5, t.y + 0.5);
    halo.circle(lp.x + 16, lp.y - 76, 26).fill({ color: 0xffd275, alpha: 0.16 });
    halo.circle(lp.x + 16, lp.y - 76, 11).fill({ color: 0xffe8a6, alpha: 0.36 });
    halo.zIndex = z + 0.4;
    halo.visible = false;
    world.addChild(halo);
    lampGlows.push(halo);
  }

  for (const t of BIKE_RACK) addSorted(depth(t.x + 0.5, t.y + 0.5), (g, p) => drawBicycle(g, t, p));

  // Exact separating depth between behind tiles (x+y <= 35) and front tiles (x+y >= 36) of the 4x4 pond.
  const pondZ = depth(28, 7.8);
  addSorted(pondZ, (g, p) => drawPond(g, p));

  const rippleLayer = new Container();
  rippleLayer.zIndex = pondZ + 0.5;
  world.addChild(rippleLayer);
  const rippleNodes = RIPPLES.map((r) => {
    const g = new Graphics();
    const rp = iso(r.x, r.y);
    g.position.set(rp.x, rp.y - 9);
    rippleLayer.addChild(g);
    return { g, spec: r };
  });
  register((p) => {
    for (const { g, spec } of rippleNodes) {
      g.clear();
      g.ellipse(0, 0, spec.rx, spec.ry).stroke({ color: p.pondRipple, width: 1.4, alpha: 1 });
    }
  });

  // Group signpost pole, plate, chevron, and label so the entire sign sorts atomically.
  const signGroup = new Container();
  signGroup.zIndex = depth(25.17, 2.17);
  const signGfx = new Graphics();
  const sp = iso(25.2, 2.2);
  const signLabel = new Text({
    text: 'САД',
    style: { fontFamily: 'system-ui, sans-serif', fontSize: 10, fontWeight: '700', fill: LIGHT_PALETTE.signText, letterSpacing: 1 },
  });
  signLabel.position.set(sp.x - 19, sp.y - 54);
  signGroup.addChild(signGfx, signLabel);
  world.addChild(signGroup);
  register((p) => {
    signGfx.clear();
    drawSign(signGfx, p);
    signLabel.style.fill = p.signText;
  });

  // Local-coordinate vehicle: reposition the container, never rebuild geometry per frame.
  const car = new Container();
  const carBody = new Graphics();
  const carHeadlight = new Graphics();
  const beamP = iso(2.3, 0.5);
  carHeadlight.poly([beamP.x, beamP.y - 9, beamP.x + 68, beamP.y + 12, beamP.x + 42, beamP.y + 34]).fill({ color: 0xffe6a6, alpha: 0.14 });
  carHeadlight.poly([beamP.x, beamP.y - 9, beamP.x + 38, beamP.y + 3, beamP.x + 24, beamP.y + 16]).fill({ color: 0xfff0c4, alpha: 0.16 });
  carHeadlight.visible = false;
  car.addChild(carHeadlight, carBody);
  world.addChild(car);
  register((p) => {
    carBody.clear();
    drawCar(carBody, p);
  });

  let currentDark = false;
  let rippleAlphaMax = LIGHT_PALETTE.pondRippleAlpha;
  const applyTheme = (dark: boolean) => {
    currentDark = dark;
    const p = dark ? DARK_PALETTE : LIGHT_PALETTE;
    rippleAlphaMax = p.pondRippleAlpha;
    for (const paint of painters) paint(p, dark);
    nightPools.visible = dark;
    carHeadlight.visible = dark;
    for (const g of cafeGlows) g.visible = dark;
    for (const g of lampGlows) g.visible = dark;
    placeRipples();
  };

  let elapsed = 0;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const placeCar = () => {
    const x = -3 + (18 + elapsed * 1.4) % 38;
    const p = iso(x, 27.5);
    car.position.set(p.x, p.y);
    car.zIndex = depth(x + 1.2, 28);
    // Disappear at the block edges before wrapping, rather than teleporting mid-road.
    car.alpha = Math.max(0, Math.min(1, (x + 1) / 2, (32 - x) / 2));
  };
  const placeRipples = () => {
    for (const { g, spec } of rippleNodes) {
      if (reducedMotion.matches) {
        g.scale.set(1);
        g.alpha = rippleAlphaMax * 0.72;
        continue;
      }
      const cycle = (elapsed * 0.28 + spec.phase) % 1;
      g.scale.set(0.68 + cycle * 0.48);
      g.alpha = Math.sin(cycle * Math.PI) * rippleAlphaMax;
    }
  };

  applyTheme(false);
  placeCar();
  placeRipples();

  return {
    update(dt) {
      if (!reducedMotion.matches) {
        elapsed += dt;
        placeCar();
        placeRipples();
      }
    },
    setTheme(dark) {
      if (dark === currentDark) return;
      applyTheme(dark);
    },
  };
}

function drawGround(g: Graphics, p: Palette): void {
  // Ground contact shadow beneath the architectural slab perimeter.
  const c0 = iso(0, 30);
  const c1 = iso(32, 30);
  const c2 = iso(32, 0);
  const baseDrop = SLAB_H;
  const shDrop = SLAB_H + 6;
  g.poly([
    c0.x, c0.y + baseDrop, c1.x, c1.y + baseDrop, c1.x + 6, c1.y + shDrop, c0.x + 6, c0.y + shDrop,
  ]).fill({ color: p.groundShadow, alpha: p.groundShadowAlpha });
  g.poly([
    c1.x, c1.y + baseDrop, c2.x, c2.y + baseDrop, c2.x + 6, c2.y + shDrop, c1.x + 6, c1.y + shDrop,
  ]).fill({ color: p.groundShadow, alpha: p.groundShadowAlpha });

  // Matching 3D foundation slabs at the same elevation (z = 0..-9) as the studio.
  box(g, 24, 0, 8, 18, SLAB_H, p.slab, -SLAB_H);
  box(g, 0, 18, 32, 12, SLAB_H, p.slab, -SLAB_H);

  // Subtle turf-cap trim along the east garden slab edge so lawn meets stone cleanly.
  const e0 = iso(32, 0);
  const e1 = iso(32, 18);
  g.poly([e0.x, e0.y, e1.x, e1.y, e1.x, e1.y + 3, e0.x, e0.y + 3]).fill(p.slabGrassLip);

  for (let y = 18; y < 25; y++) {
    for (let x = 0; x < 32; x++) diamond(g, x, y, 0.98, 0.98, (x + y) % 3 ? p.stone : p.stoneAlt);
  }
  for (let y = 0; y < 18; y++) {
    for (let x = 24; x < 32; x++) diamond(g, x, y, 1, 1, (x + y) % 2 ? p.grass : p.darkGrass);
  }
  diamond(g, 24, 0, 1, 18, p.pathMain);
  diamond(g, 24, 4, 8, 1.4, p.pathCross);
  diamond(g, 28, 4, 1.4, 14, p.pathCross);
  diamond(g, 24, 14, 8, 1.4, p.pathCross);

  // Timber cafe deck, set apart from the entrance paving.
  diamond(g, 1.5, 19, 6.5, 4.5, p.deck);
  for (let y = 19; y < 23.5; y += 0.28) diamond(g, 1.5, y, 6.5, 0.035, p.deckLine, p.deckLineAlpha);

  diamond(g, 10, 18, 3, 7, p.entryPath);
  diamond(g, 10, 18, 0.08, 7, p.entryEdge);
  diamond(g, 12.92, 18, 0.08, 7, p.entryEdge);
  for (const t of TREES) diamond(g, t.x - 0.35, t.y - 0.35, 1.7, 1.7, p.darkGrass);

  diamond(g, 0, 25, 32, 4.5, p.road);
  diamond(g, 0, 25, 32, 0.12, p.curbTop);
  diamond(g, 0, 29.4, 32, 0.1, p.curbBot);
  for (let x = 1; x < 32; x += 3) {
    if (x >= 10 && x < 13) continue;
    diamond(g, x, 27.2, 1.5, 0.08, p.dash);
  }
  for (let y = 25.2; y < 29.2; y += 0.65) diamond(g, 10, y, 3, 0.32, p.crosswalk);
  diamond(g, 10, 24.4, 3, 0.3, p.tactile);
  diamond(g, 10, 29.5, 3, 0.5, p.tactile);
}

function drawGroundShadows(g: Graphics, p: Palette): void {
  for (const t of TREES) {
    const sp = iso(t.x + 0.5, t.y + 0.5);
    g.ellipse(sp.x + 10, sp.y + 2, 31, 13).fill({ color: p.shadow, alpha: p.shadowAlpha });
  }
  for (const t of TABLES) {
    const tp = iso(t.x + 0.9, t.y + 0.9);
    g.ellipse(tp.x + 6, tp.y + 2, 38, 16).fill({ color: p.shadow, alpha: p.shadowAlpha });
  }
}

function drawNightPools(g: Graphics): void {
  const pool = (x: number, y: number, rx: number, ry: number, color: number, a1: number, a2: number) => {
    const p = iso(x, y);
    g.ellipse(p.x, p.y, rx, ry).fill({ color, alpha: a1 });
    g.ellipse(p.x, p.y, rx * 0.58, ry * 0.58).fill({ color, alpha: a2 });
  };
  for (const t of LAMPS) pool(t.x + 0.85, t.y + 0.45, 92, 42, 0xffd07a, 0.11, 0.12);
  for (const t of TABLES) pool(t.x + 0.8, t.y + 0.8, 76, 35, 0xffc668, 0.11, 0.12);
  pool(11.5, 19.1, 68, 30, 0xffe09c, 0.09, 0.09);
}

function drawTree(g: Graphics, t: Tile, p: Palette): void {
  const tp = iso(t.x + 0.5, t.y + 0.5);
  box(g, t.x + 0.15, t.y + 0.15, 0.7, 0.7, 7, p.planter);
  g.moveTo(tp.x, tp.y - 6).lineTo(tp.x, tp.y - 61).stroke({ color: p.trunk, width: 7 });
  g.moveTo(tp.x, tp.y - 30).lineTo(tp.x - 15, tp.y - 50).stroke({ color: p.trunk, width: 4 });
  g.circle(tp.x - 14, tp.y - 56, 22).fill(p.leafDark);
  g.circle(tp.x + 15, tp.y - 60, 23).fill(p.leafMid);
  g.circle(tp.x, tp.y - 79, 24).fill(p.leafTop);
  g.circle(tp.x - 9, tp.y - 84, 12).fill({ color: p.leafHi, alpha: p.leafHiAlpha });
}

function drawBenchHalf(g: Graphics, t: Tile, side: 0 | 1, p: Palette): void {
  const x = t.x + side;
  const w = side === 0 ? 1.01 : 1;
  const legX = side === 0 ? t.x + 0.2 : t.x + 1.6;
  box(g, legX, t.y + 0.2, 0.12, 0.6, 10, p.metal);
  box(g, x, t.y + 0.15, w, 0.65, 4, p.timber, 10);
  box(g, x, t.y + 0.1, w, 0.12, 14, p.timber, 13);
}

function drawCafeChair(g: Graphics, x: number, y: number, p: Palette): void {
  box(g, x, y, 0.4, 0.55, 13, p.chair);
}

function drawCafeTable(g: Graphics, t: Tile, p: Palette): void {
  box(g, t.x + 0.7, t.y + 0.7, 0.15, 0.15, 22, p.metal);
  box(g, t.x + 0.25, t.y + 0.25, 1.1, 1.1, 3, p.cream, 22);
  const tp = iso(t.x + 0.8, t.y + 0.8);
  g.moveTo(tp.x, tp.y - 25).lineTo(tp.x, tp.y - 77).stroke({ color: p.metal, width: 3 });
  g.poly([tp.x - 51, tp.y - 65, tp.x, tp.y - 96, tp.x + 51, tp.y - 65, tp.x, tp.y - 43]).fill(p.umbrellaL);
  g.poly([tp.x, tp.y - 96, tp.x + 51, tp.y - 65, tp.x, tp.y - 43]).fill(p.umbrellaR);
  g.moveTo(tp.x - 51, tp.y - 65).lineTo(tp.x + 51, tp.y - 65).stroke({ color: p.umbrellaRib, width: 1 });
}

function drawLamp(g: Graphics, t: Tile, p: Palette): void {
  const lp = iso(t.x + 0.5, t.y + 0.5);
  box(g, t.x + 0.35, t.y + 0.35, 0.3, 0.3, 5, p.metal);
  g.moveTo(lp.x, lp.y - 4).lineTo(lp.x, lp.y - 80).lineTo(lp.x + 14, lp.y - 80).stroke({ color: p.metal, width: 3 });
  g.roundRect(lp.x + 6, lp.y - 83, 21, 6, 3).fill(p.metal);
  g.rect(lp.x + 9, lp.y - 77, 14, 3).fill(p.lampBulb);
}

function drawBicycle(g: Graphics, t: Tile, p: Palette): void {
  const bp = iso(t.x + 0.5, t.y + 0.5);
  g.roundRect(bp.x - 16, bp.y - 19, 28, 22, 7).stroke({ color: p.bikeStand, width: 3 });
  for (const dx of [-13, 13]) g.ellipse(bp.x + dx, bp.y - 8, 8, 10).stroke({ color: p.metal, width: 2 });
  g.moveTo(bp.x - 13, bp.y - 8).lineTo(bp.x - 4, bp.y - 22).lineTo(bp.x + 5, bp.y - 8).lineTo(bp.x - 13, bp.y - 8)
    .moveTo(bp.x - 4, bp.y - 22).lineTo(bp.x + 8, bp.y - 22).lineTo(bp.x + 13, bp.y - 8).stroke({ color: p.bikeFrame, width: 2 });
  g.moveTo(bp.x + 8, bp.y - 22).lineTo(bp.x + 6, bp.y - 28).lineTo(bp.x + 12, bp.y - 29).stroke({ color: p.metal, width: 2 });
}

function drawPond(g: Graphics, p: Palette): void {
  box(g, 26, 6, 4, 4, 8, p.pondRim);
  box(g, 26.18, 6.18, 3.64, 3.64, 1, p.pondWater, 8);
  diamond(g, 28.8, 6.5, 0.45, 0.45, p.pondPad);
  diamond(g, 29, 7, 0.55, 0.55, p.pondPad);
}

function drawSign(g: Graphics, p: Palette): void {
  box(g, 25.1, 2.1, 0.14, 0.14, 40, p.metal);
  const sp = iso(25.2, 2.2);
  g.roundRect(sp.x - 26, sp.y - 61, 66, 27, 4).fill(p.metal);
  // Geometric right-pointing chevron keeps the directional sign crisp without unicode arrows.
  g.moveTo(sp.x + 21, sp.y - 52).lineTo(sp.x + 27, sp.y - 47.5).lineTo(sp.x + 21, sp.y - 43)
    .stroke({ color: p.signText, width: 1.8 });
}

function drawCar(g: Graphics, p: Palette): void {
  diamond(g, -0.15, -0.1, 2.6, 1.2, p.carShadow, p.carShadowAlpha);
  box(g, 0, 0, 2.3, 1, 14, p.carBody, 7);
  box(g, 0.6, 0.08, 1.05, 0.84, 16, p.carRoof, 21);
  box(g, 0.64, 0.12, 0.9, 0.76, 1, p.carGlass, 37);
  for (const x of [0.4, 1.9]) {
    const wp = iso(x, 1);
    g.ellipse(wp.x, wp.y - 6, 7, 9).fill(p.tire);
    g.ellipse(wp.x, wp.y - 6, 3, 4).fill(p.hub);
  }
}
