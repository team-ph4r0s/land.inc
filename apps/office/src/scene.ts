import { Container, Graphics, Text } from 'pixi.js';
import { box, depth, diamond, iso, shade, wallPanelX, wallPanelY } from './iso';
import {
  COFFEE_TABLE, COUNTER, DESKS, DOOR, GLASS, H, KIOSKS, MEETING_TABLE, PLANTS, RACKS, RECEPTION, SHELVES, SOFA, W,
  type Desk, type Tile,
} from './layout';

const WALL_H = 96;

export interface DeskView {
  desk: Desk;
  screen: Graphics;
}

export interface Scene {
  desks: DeskView[];
  /** Blinking LED indicator layers only; static metallic rack bodies live separately. */
  racks: Graphics[];
  /** Cork board on the left wall: the task board. */
  board: Graphics;
  /** Switch studio surfaces and lighting between Mineral Studio daylight and Night Drafting dark mode. */
  setTheme(dark: boolean, force?: boolean): void;
}

interface Palette {
  dark: boolean;
  slab: number;
  floorA: number;
  floorB: number;
  serverFloorA: number;
  serverFloorB: number;
  meetingFloor: number;
  kitchenFloorA: number;
  kitchenFloorB: number;
  archiveFloor: number;
  timberSeam: number;
  timberSeamAlpha: number;
  rugOuter: number;
  rugInner: number;
  rugWeave: number;
  rugWeaveAlpha: number;
  kitchenRug: number;
  meetingRug: number;
  doorMat: number;
  runner: number;
  floorLabel: number;
  floorLabelAlpha: number;
  wallX: number;
  wallY: number;
  serverWall: number;
  acousticWall: number;
  acousticSlat: number;
  pictureRail: number;
  wallCapX: number;
  wallCapY: number;
  skirtX: number;
  skirtY: number;
  whiteboardFrame: number;
  whiteboardBg: number;
  whiteboardMarks: readonly number[];
  windowFrame: number;
  windowSky: number;
  windowGlow: number;
  windowMullion: number;
  sconceMetal: number;
  sconceBulb: number;
  signBg: number;
  signText: number;
  boardFrame: number;
  boardBg: number;
  boardTitle: number;
  boardEmpty: number;
  boardNotes: readonly number[];
  boardPin: number;
  deskLeg: number;
  deskTop: number;
  deskPad: number;
  monitorFrame: number;
  keyboard: number;
  mug: number;
  mugCoffee: number;
  lampArm: number;
  lampShade: number;
  lampPool: number;
  chairDesk: number;
  chairMeeting: number;
  chairStem: number;
  shelfWood: number;
  shelfBooks: readonly number[];
  rackBody: number;
  rackBezel: number;
  rackSeam: number;
  rackLedA: number;
  rackLedB: number;
  glassFill: number;
  glassAlpha: number;
  glassTop: number;
  glassMullion: number;
  glassFrost: number;
  glassFrostAlpha: number;
  kioskBody: number;
  kioskGlobe: number;
  kioskLines: number;
  meetingTable: number;
  counterBody: number;
  coffeeMachine: number;
  coffeeLed: number;
  sofaBody: number;
  sofaCushion: number;
  sofaPillow: number;
  receptionBody: number;
  receptionTop: number;
  receptionSlats: number;
  coffeeTable: number;
  coffeeTray: number;
  plantPot: number;
  plantLeaves: readonly [number, number, number];
  shadow: number;
  shadowAlpha: number;
  shadowSoftAlpha: number;
}

const DAY: Palette = {
  dark: false,
  slab: 0xc1b9a8,
  floorA: 0xeadfc9,
  floorB: 0xe5d8c0,
  serverFloorA: 0xa6afa9,
  serverFloorB: 0x9da8a1,
  meetingFloor: 0xc3ccc0,
  kitchenFloorA: 0xe0d9c8,
  kitchenFloorB: 0xdad3c1,
  archiveFloor: 0xcac5b5,
  timberSeam: 0xcab89a,
  timberSeamAlpha: 0.38,
  rugOuter: 0x91a99b,
  rugInner: 0xc7d2bf,
  rugWeave: 0x9caf9d,
  rugWeaveAlpha: 0.4,
  kitchenRug: 0xcc9e7e,
  meetingRug: 0x7c9688,
  doorMat: 0x526b60,
  runner: 0xf4ecd9,
  floorLabel: 0x000000,
  floorLabelAlpha: 0.38,
  wallX: 0xf5f0e3,
  wallY: 0xe7e8db,
  serverWall: 0x435d56,
  acousticWall: 0xc29b73,
  acousticSlat: 0x9c7653,
  pictureRail: 0xc5ba9f,
  wallCapX: 0xfaf6f0,
  wallCapY: 0xf3ede4,
  skirtX: 0xb9a98f,
  skirtY: 0xae9e85,
  whiteboardFrame: 0x9aa3ad,
  whiteboardBg: 0xfdfdfb,
  whiteboardMarks: [0x3b82f6, 0xef4444, 0x22c55e, 0x3b82f6],
  windowFrame: 0x526b60,
  windowSky: 0xb5d0cd,
  windowGlow: 0xcde0ce,
  windowMullion: 0x8b9bb0,
  sconceMetal: 0xc3a574,
  sconceBulb: 0xffedbc,
  signBg: 0x4c584c,
  signText: 0xe6e6d9,
  boardFrame: 0x7a5a3e,
  boardBg: 0xc89f72,
  boardTitle: 0x5b3a1e,
  boardEmpty: 0xfdfdfb,
  boardNotes: [0xfde047, 0xf9a8d4, 0x86efac, 0x93c5fd],
  boardPin: 0xef4444,
  deskLeg: 0x52605a,
  deskTop: 0xd8b58a,
  deskPad: 0xe8e1cf,
  monitorFrame: 0x2a2f3a,
  keyboard: 0x3a3f4a,
  mug: 0xf5f5f5,
  mugCoffee: 0x98694d,
  lampArm: 0x53645c,
  lampShade: 0x53645c,
  lampPool: 0xf2c47c,
  chairDesk: 0x5b756b,
  chairMeeting: 0xb78366,
  chairStem: 0x53605a,
  shelfWood: 0x7a5a3e,
  shelfBooks: [0xe76f51, 0x2a9d8f, 0xe9c46a, 0x264653, 0xf4a261, 0x8ab17d],
  rackBody: 0x2b303b,
  rackBezel: 0x3a414f,
  rackSeam: 0x1e222b,
  rackLedA: 0x22c55e,
  rackLedB: 0x60a5fa,
  glassFill: 0xcadad1,
  glassAlpha: 0.35,
  glassTop: 0x8b9bb0,
  glassMullion: 0x526b60,
  glassFrost: 0xe6ede2,
  glassFrostAlpha: 0.5,
  kioskBody: 0x5b6474,
  kioskGlobe: 0x38bdf8,
  kioskLines: 0xe0f2fe,
  meetingTable: 0x8a6a4f,
  counterBody: 0xf2efe9,
  coffeeMachine: 0x4c584c,
  coffeeLed: 0xef4444,
  sofaBody: 0xd5aa85,
  sofaCushion: 0xe1b995,
  sofaPillow: 0x778f7d,
  receptionBody: 0x526b60,
  receptionTop: 0xeadcc2,
  receptionSlats: 0x94aa92,
  coffeeTable: 0xb98662,
  coffeeTray: 0xf3e9d4,
  plantPot: 0xb5651d,
  plantLeaves: [0x647c59, 0x78906b, 0x91a582],
  shadow: 0x2c3630,
  shadowAlpha: 0.14,
  shadowSoftAlpha: 0.1,
};

const NIGHT: Palette = {
  dark: true,
  slab: 0x111614,
  floorA: 0x1d2420,
  floorB: 0x19201c,
  serverFloorA: 0x161f1d,
  serverFloorB: 0x131b19,
  meetingFloor: 0x202a26,
  kitchenFloorA: 0x1e231f,
  kitchenFloorB: 0x1a1f1b,
  archiveFloor: 0x1c221e,
  timberSeam: 0x111614,
  timberSeamAlpha: 0.58,
  rugOuter: 0x283832,
  rugInner: 0x212d28,
  rugWeave: 0x2f4038,
  rugWeaveAlpha: 0.36,
  kitchenRug: 0x3b2f26,
  meetingRug: 0x24342f,
  doorMat: 0x263831,
  runner: 0x252e29,
  floorLabel: 0xcbd7cf,
  floorLabelAlpha: 0.32,
  wallX: 0x242c28,
  wallY: 0x1f2723,
  serverWall: 0x16221f,
  acousticWall: 0x3b3026,
  acousticSlat: 0x261f18,
  pictureRail: 0x36403b,
  wallCapX: 0x2e3933,
  wallCapY: 0x28322c,
  skirtX: 0x141917,
  skirtY: 0x111614,
  whiteboardFrame: 0x38433f,
  whiteboardBg: 0x2b3531,
  whiteboardMarks: [0x5d90c8, 0xc26560, 0x52a878, 0x5d90c8],
  windowFrame: 0x1a2623,
  windowSky: 0x2c4252,
  windowGlow: 0x3e5d73,
  windowMullion: 0x1d2b35,
  sconceMetal: 0x6f5d42,
  sconceBulb: 0xf2c47c,
  signBg: 0x17201d,
  signText: 0xdce5dc,
  boardFrame: 0x33261b,
  boardBg: 0x4f3d2c,
  boardTitle: 0xd6b995,
  boardEmpty: 0xc8c0b0,
  boardNotes: [0xbda94b, 0xb07c96, 0x5d9d74, 0x648ab5],
  boardPin: 0xc8554f,
  deskLeg: 0x202925,
  deskTop: 0x6a553e,
  deskPad: 0x2a332f,
  monitorFrame: 0x13171b,
  keyboard: 0x1f2529,
  mug: 0x8d8e84,
  mugCoffee: 0x4e3525,
  lampArm: 0x303c37,
  lampShade: 0x4f4739,
  lampPool: 0xf2c47c,
  chairDesk: 0x2d4039,
  chairMeeting: 0x5c4234,
  chairStem: 0x252e2a,
  shelfWood: 0x35291f,
  shelfBooks: [0x8b4c3d, 0x285b56, 0x8f7a44, 0x21353e, 0x8a613f, 0x4f6848],
  rackBody: 0x171b20,
  rackBezel: 0x232a32,
  rackSeam: 0x0f1317,
  rackLedA: 0x34d399,
  rackLedB: 0x7ab8ff,
  glassFill: 0x2f4856,
  glassAlpha: 0.3,
  glassTop: 0x4c6575,
  glassMullion: 0x22322f,
  glassFrost: 0x5b7a8c,
  glassFrostAlpha: 0.28,
  kioskBody: 0x262d34,
  kioskGlobe: 0x257da6,
  kioskLines: 0x8ecbe8,
  meetingTable: 0x47382b,
  counterBody: 0x2e3531,
  coffeeMachine: 0x1d2522,
  coffeeLed: 0xd9564e,
  sofaBody: 0x5b4636,
  sofaCushion: 0x6c5442,
  sofaPillow: 0x33453c,
  receptionBody: 0x22302b,
  receptionTop: 0x494236,
  receptionSlats: 0x3a4e45,
  coffeeTable: 0x49382b,
  coffeeTray: 0x3b352c,
  plantPot: 0x593418,
  plantLeaves: [0x263829, 0x304533, 0x3d5540],
  shadow: 0x050807,
  shadowAlpha: 0.32,
  shadowSoftAlpha: 0.22,
};

const boardState = new WeakMap<Graphics, { running: number; dark: boolean }>();

function paletteFor(dark: boolean): Palette {
  return dark ? NIGHT : DAY;
}

/** Static office: floor, walls, lighting pools and depth-sorted furniture. */
export function buildScene(world: Container): Scene {
  let currentDark = false;
  const redrawers: Array<(p: Palette) => void> = [];

  const floorGfx = new Graphics();
  const floorLayer = new Container();
  floorLayer.zIndex = -100000;
  floorLayer.addChild(floorGfx);
  const floorLabels: Text[] = [];
  for (const [text, x, y] of [
    ['АРХИВ', 3.5, 2.2],
    ['СЕРВЕРНАЯ', 20.5, 2.4],
    ['ИНТЕРНЕТ', 2.2, 7.4],
    ['СТУДИЯ / 18 МЕСТ', 11, 12.7],
    ['ПЕРЕГОВОРКА', 20.5, 12.6],
    ['КОФЕ И ПАУЗА', 4.5, 17.4],
    ['РЕСЕПШН', 15, 16.7],
    ['ВХОД', DOOR.x + 0.5, DOOR.y + 0.5],
  ] as const) {
    floorLabels.push(makeFloorLabel(floorLayer, text, x, y));
  }
  world.addChild(floorLayer);
  redrawers.push((p) => {
    drawFloor(floorGfx, p);
    for (const label of floorLabels) {
      label.style.fill = p.floorLabel;
      label.alpha = p.floorLabelAlpha;
    }
  });

  const nightFloorGlow = new Graphics();
  nightFloorGlow.zIndex = -95000;
  world.addChild(nightFloorGlow);
  redrawers.push((p) => {
    drawNightFloorGlow(nightFloorGlow, p);
  });

  const wallsGfx = new Graphics();
  const wallsLayer = new Container();
  wallsLayer.zIndex = -90000;
  wallsLayer.addChild(wallsGfx);
  const sign = new Text({
    text: 'land.inc',
    style: { fontFamily: 'Inter, system-ui, sans-serif', fontSize: 15, fontWeight: '800', fill: DAY.signText },
  });
  const signPos = iso(14.8, 0);
  sign.anchor.set(0.5);
  sign.position.set(signPos.x, signPos.y - 64);
  sign.skew.set(0, 0.46);
  wallsLayer.addChild(sign);
  world.addChild(wallsLayer);
  redrawers.push((p) => {
    drawWalls(wallsGfx, p);
    sign.style.fill = p.signText;
  });

  const board = new Graphics();
  board.zIndex = -89000;
  board.eventMode = 'static';
  board.cursor = 'pointer';
  const boardTitle = new Text({
    text: 'ЗАДАЧИ',
    style: { fontFamily: 'Inter, system-ui, sans-serif', fontSize: 10, fontWeight: '800', fill: DAY.boardTitle, letterSpacing: 1.5 },
  });
  const tp = iso(0, 9.7);
  boardTitle.anchor.set(0.5);
  boardTitle.position.set(tp.x, tp.y - 79);
  boardTitle.skew.set(0, -0.46);
  boardTitle.zIndex = board.zIndex + 1;
  world.addChild(board);
  world.addChild(boardTitle);
  redrawers.push((p) => {
    const running = boardState.get(board)?.running ?? 0;
    drawBoard(board, running, p.dark);
    boardTitle.style.fill = p.boardTitle;
  });

  const add = (t: Tile, draw: (g: Graphics, p: Palette) => void, lift = 0): Graphics => {
    const g = new Graphics();
    g.zIndex = depth(t.x + 0.5, t.y + 0.5) + lift;
    world.addChild(g);
    redrawers.push((p) => {
      g.clear();
      draw(g, p);
    });
    return g;
  };

  for (const t of SHELVES) add(t, (g, p) => shelf(g, t, p));

  // Separate static rack cabinet bodies from blinking LED indicator layers.
  const racks: Graphics[] = RACKS.map((t) => {
    add(t, (g, p) => rackBody(g, t, p));
    return add(t, (g, p) => rackLeds(g, t, p), 0.5);
  });

  for (const t of GLASS) add(t, (g, p) => glass(g, t, p));
  for (const t of KIOSKS) add(t, (g, p) => kiosk(g, t, p));
  for (const t of MEETING_TABLE) add(t, (g, p) => meetingTableTile(g, t, p));
  for (const t of COUNTER) add(t, (g, p) => counter(g, t, t.y === 14, p));
  for (const t of SOFA) add(t, (g, p) => sofa(g, t, p));
  for (const t of PLANTS) add(t, (g, p) => plant(g, t, p));
  for (const t of RECEPTION) add(t, (g, p) => receptionTile(g, t, p));
  for (const t of COFFEE_TABLE) add(t, (g, p) => coffeeTable(g, t, p));

  // Split desk chairs so seated agents (z = depth + 2) sit above the seat and behind the backrest.
  for (const d of DESKS) {
    add(d.seat, (g, p) => chairBase(g, d.seat, p.chairDesk, p), -1);
    add(d.seat, (g, p) => chairBack(g, d.seat, p.chairDesk, p, 'front'), 3);
  }
  for (const x of [19, 20, 21]) {
    const north: Tile = { x, y: 8 };
    add(north, (g, p) => chairBase(g, north, p.chairMeeting, p), -1);
    add(north, (g, p) => chairBack(g, north, p.chairMeeting, p, 'back'), -2);
    const south: Tile = { x, y: 11 };
    add(south, (g, p) => chairBase(g, south, p.chairMeeting, p), -1);
    add(south, (g, p) => chairBack(g, south, p.chairMeeting, p, 'front'), 3);
  }

  const desks: DeskView[] = DESKS.map((d) => {
    const g = add(d, (gr, p) => deskBody(gr, d, p));
    const screen = new Graphics();
    const s = iso(d.x + 0.5, d.y + 0.5);
    // Monitor on the far side of the desk, facing the seat.
    screen.poly([s.x - 13, s.y - 44, s.x + 9, s.y - 33, s.x + 9, s.y - 19, s.x - 13, s.y - 30]).fill(0xffffff);
    screen.tint = 0x1b2330;
    screen.zIndex = g.zIndex + 1;
    world.addChild(screen);
    return { desk: d, screen };
  });

  const render = (dark: boolean) => {
    const p = paletteFor(dark);
    for (const draw of redrawers) draw(p);
  };
  render(currentDark);

  return {
    desks,
    racks,
    board,
    setTheme(dark: boolean, force = false): void {
      if (!force && dark === currentDark) return;
      currentDark = dark;
      render(currentDark);
    },
  };
}

function makeFloorLabel(parent: Container, text: string, x: number, y: number): Text {
  const t = new Text({
    text,
    style: { fontFamily: 'Inter, system-ui, sans-serif', fontSize: 11, fontWeight: '700', fill: DAY.floorLabel, letterSpacing: 2 },
  });
  const p = iso(x, y);
  t.anchor.set(0.5);
  t.position.set(p.x, p.y);
  t.alpha = DAY.floorLabelAlpha;
  t.skew.set(-0.46, 0.46);
  parent.addChild(t);
  return t;
}

function drawFloor(g: Graphics, p: Palette): void {
  g.clear();
  // A raised cutaway slab gives the building a clear edge against the city.
  box(g, 0, 0, W, H, 9, p.slab, -9);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let c = (x + y) % 2 ? p.floorA : p.floorB;
      if (x >= 17 && y <= 5) c = (x + y) % 2 ? p.serverFloorA : p.serverFloorB;
      else if (x >= 17 && y >= 7 && y <= 12) c = p.meetingFloor;
      else if (x <= 6 && y >= 12) c = (x + y) % 2 ? p.kitchenFloorA : p.kitchenFloorB;
      else if (y <= 1 && x <= 7) c = p.archiveFloor;
      diamond(g, x + 0.01, y + 0.01, 0.98, 0.98, c);
      if (x > 2 && x < 18 && y > 2 && y < 13) {
        diamond(g, x, y + 0.48, 1, 0.025, p.timberSeam, p.timberSeamAlpha);
      }
    }
  }
  for (const x of [3.6, 8.6, 13.6]) {
    diamond(g, x, 3.5, 3.8, 8.6, p.rugOuter);
    diamond(g, x + 0.12, 3.62, 3.56, 8.36, p.rugInner);
    for (let y = 3.8; y < 12; y += 0.36) diamond(g, x + 0.2, y, 3.4, 0.018, p.rugWeave, p.rugWeaveAlpha);
  }
  diamond(g, 2.4, 13.2, 4.7, 3.8, p.kitchenRug);
  diamond(g, 17.7, 7.4, 5.4, 5, p.meetingRug);
  diamond(g, DOOR.x - 0.5, DOOR.y + 0.15, 2, 0.85, p.doorMat);
  diamond(g, 10.5, 13.2, 1.9, 3.3, p.runner);
}

function drawNightFloorGlow(g: Graphics, p: Palette): void {
  g.clear();
  g.visible = p.dark;
  if (!p.dark) return;

  // Cool moonlight shafts spilling onto the floor from the two west windows.
  for (const [y0, y1] of [[3.7, 6.3], [12.7, 16.3]] as const) {
    diamond(g, 0.05, y0, 3.4, y1 - y0, 0x3b5c73, 0.12);
    diamond(g, 0.05, y0 + 0.2, 1.8, y1 - y0 - 0.4, 0x5c89a6, 0.11);
  }
  // Subtle warm floor pools cast by the studio desk lamps.
  for (const d of DESKS) {
    const s = iso(d.x + 0.6, d.y + 0.55);
    g.ellipse(s.x + 12, s.y - 2, 34, 17).fill({ color: p.lampPool, alpha: 0.065 });
  }
}

function drawWalls(g: Graphics, p: Palette): void {
  g.clear();
  wallPanelX(g, 0, W, 0, WALL_H, p.wallX);
  wallPanelY(g, 0, H, 0, WALL_H, p.wallY);
  wallPanelX(g, 17.5, W, 0, WALL_H, p.serverWall);
  // Timber acoustic wall in the archive, with a continuous picture rail.
  wallPanelX(g, 0.3, 7.3, 8, 89, p.acousticWall);
  for (let x = 0.4; x < 7.3; x += 0.23) wallPanelX(g, x, x + 0.035, 8, 89, p.acousticSlat);
  wallPanelY(g, 0, H, 84, 87, p.pictureRail);
  wallPanelX(g, 0, W, WALL_H, WALL_H + 6, p.wallCapX);
  wallPanelY(g, 0, H, WALL_H, WALL_H + 6, p.wallCapY);
  wallPanelX(g, 0, W, 0, 6, p.skirtX); // skirting
  wallPanelY(g, 0, H, 0, 6, p.skirtY);
  // Whiteboard
  wallPanelX(g, 8.8, 12.2, 26, 74, p.whiteboardFrame);
  wallPanelX(g, 9, 12, 29, 71, p.whiteboardBg);
  const marks: readonly [number, number, number][] = [
    [9.3, 10.6, 62],
    [9.3, 11.4, 54],
    [9.3, 10.1, 46],
    [10.4, 11.6, 38],
  ];
  marks.forEach(([x0, x1, h], i) => {
    wallPanelX(g, x0, x1, h, h + 2.5, p.whiteboardMarks[i]);
  });
  // Windows over the internet corner and the kitchen
  for (const [y0, y1] of [[3.6, 6.4], [12.6, 16.4]] as const) {
    wallPanelY(g, y0, y1, 24, 82, p.windowFrame);
    wallPanelY(g, y0 + 0.1, y1 - 0.1, 27, 79, p.windowSky);
    wallPanelY(g, y0 + 0.15, y1 - 0.15, 28, 44, p.windowGlow);
    if (p.dark) {
      wallPanelY(g, y0 + 0.25, y1 - 0.25, 58, 76, 0x628ea8, 0.2);
    }
    wallPanelY(g, (y0 + y1) / 2 - 0.04, (y0 + y1) / 2 + 0.04, 33, 77, p.windowMullion);
  }
  // Wall sconces along the rear wall keep people unobscured.
  for (const x of [8.3, 12.7, 16.8]) {
    if (p.dark) {
      const lp = iso(x + 0.3, 0);
      g.ellipse(lp.x, lp.y - 68, 22, 16).fill({ color: p.lampPool, alpha: 0.1 });
    }
    wallPanelX(g, x, x + 0.6, 82, 86, p.sconceMetal);
    wallPanelX(g, x + 0.04, x + 0.56, 80, 82, p.sconceBulb);
  }
  // Company sign
  wallPanelX(g, 13.4, 16.2, 52, 76, p.signBg);
}

/** Cork board with one sticky note per running task (up to eight). */
export function drawBoard(g: Graphics, running: number, dark?: boolean): void {
  const prev = boardState.get(g);
  const isDark = dark ?? prev?.dark ?? false;
  boardState.set(g, { running, dark: isDark });
  const p = paletteFor(isDark);

  g.clear();
  wallPanelY(g, 8.1, 11.3, 22, 72, p.boardFrame);
  wallPanelY(g, 8.25, 11.15, 25, 69, p.boardBg);
  for (let i = 0; i < Math.min(running, 8); i++) {
    const y0 = 8.45 + (i % 4) * 0.68;
    const h0 = i < 4 ? 46 : 30;
    wallPanelY(g, y0, y0 + 0.5, h0, h0 + 14, p.boardNotes[i % p.boardNotes.length]);
    wallPanelY(g, y0 + 0.22, y0 + 0.28, h0 + 12, h0 + 14.5, p.boardPin);
  }
  if (!running) wallPanelY(g, 9.3, 10.1, 38, 52, p.boardEmpty, isDark ? 0.62 : 0.7);
}

function contactShadow(g: Graphics, x: number, y: number, w: number, d: number, p: Palette, alpha = p.shadowAlpha): void {
  diamond(g, x + 0.06, y + 0.08, w, d, p.shadow, alpha);
}

function deskBody(g: Graphics, d: Tile, p: Palette): void {
  contactShadow(g, d.x + 0.02, d.y + 0.06, 0.96, 0.9, p, p.shadowSoftAlpha);
  for (const [dx, dy] of [[0.12, 0.16], [0.82, 0.16], [0.12, 0.8], [0.82, 0.8]]) {
    box(g, d.x + dx, d.y + dy, 0.06, 0.06, 20, p.deskLeg);
  }
  box(g, d.x + 0.04, d.y + 0.08, 0.94, 0.86, 3, p.deskTop, 20);
  box(g, d.x + 0.08, d.y + 0.15, 0.24, 0.58, 14, p.deskPad, 3);
  const s = iso(d.x + 0.5, d.y + 0.5);
  if (p.dark) {
    // Subtle warm drafting-lamp pool on the oak surface.
    g.ellipse(s.x + 12, s.y - 25, 22, 11).fill({ color: p.lampPool, alpha: 0.18 });
  }
  g.poly([s.x - 15, s.y - 46, s.x + 11, s.y - 33, s.x + 11, s.y - 17, s.x - 15, s.y - 30]).fill(p.monitorFrame);
  g.rect(s.x - 3, s.y - 24, 4, 6).fill(p.monitorFrame);
  g.poly([s.x + 2, s.y - 18, s.x + 14, s.y - 12, s.x + 8, s.y - 9, s.x - 4, s.y - 15]).fill(p.keyboard);
  g.circle(s.x + 18, s.y - 22, 3).fill(p.mug);
  g.circle(s.x + 18, s.y - 23, 1.8).fill(p.mugCoffee);
  g.moveTo(s.x + 11, s.y - 40).lineTo(s.x + 18, s.y - 51).lineTo(s.x + 23, s.y - 49).stroke({ width: 2, color: p.lampArm });
  g.circle(s.x + 23, s.y - 48, 2.2).fill(p.dark ? p.lampPool : p.lampShade);
}

function chairBase(g: Graphics, t: Tile, color: number, p: Palette): void {
  const c = iso(t.x + 0.5, t.y + 0.5);
  g.ellipse(c.x, c.y + 2, 13, 5.5).fill({ color: p.shadow, alpha: p.shadowAlpha });
  g.moveTo(c.x, c.y).lineTo(c.x, c.y - 10).stroke({ width: 2, color: p.chairStem });
  box(g, t.x + 0.2, t.y + 0.2, 0.58, 0.58, 4, color, 10);
}

function chairBack(g: Graphics, t: Tile, color: number, _p: Palette, side: 'front' | 'back'): void {
  const y = side === 'front' ? t.y + 0.7 : t.y + 0.16;
  box(g, t.x + 0.2, y, 0.58, 0.12, 16, shade(color, 0.9), 10);
}

function shelf(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x + 0.04, t.y + 0.12, 0.92, 0.5, p);
  box(g, t.x + 0.05, t.y + 0.1, 0.9, 0.45, 70, p.shelfWood);
  for (let row = 0; row < 3; row++) {
    for (let i = 0; i < 4; i++) {
      const x = t.x + 0.12 + i * 0.2;
      const h = 14 + ((t.x * 7 + row * 3 + i * 5) % 6);
      box(g, x, t.y + 0.55, 0.14, 0.02, h, p.shelfBooks[(t.x + row * 2 + i) % p.shelfBooks.length], 6 + row * 21);
    }
  }
}

function rackBody(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x + 0.06, t.y + 0.12, 0.88, 0.78, p);
  box(g, t.x + 0.1, t.y + 0.15, 0.8, 0.7, 78, p.rackBody);
  const f = iso(t.x + 0.9, t.y + 0.85);
  // Subtle recessed rack bay lines on the static cabinet face.
  for (let i = 0; i < 6; i++) {
    g.rect(f.x - 22, f.y - 72 + i * 11, 18, 6).fill(p.rackBezel);
    g.rect(f.x - 22, f.y - 66 + i * 11, 18, 1).fill(p.rackSeam);
  }
}

function rackLeds(g: Graphics, t: Tile, p: Palette): void {
  const f = iso(t.x + 0.9, t.y + 0.85);
  for (let i = 0; i < 6; i++) {
    const color = i % 2 ? p.rackLedA : p.rackLedB;
    const lx = f.x - 20;
    const ly = f.y - 70 + i * 11;
    if (p.dark) {
      g.circle(lx + 1.5, ly + 1, 3.6).fill({ color, alpha: 0.22 });
    }
    g.rect(lx, ly, 3, 2).fill(color);
  }
}

function glass(g: Graphics, t: Tile, p: Palette): void {
  const a = iso(t.x + 0.5, t.y);
  const b = iso(t.x + 0.5, t.y + 1);
  g.poly([a.x, a.y, b.x, b.y, b.x, b.y - 70, a.x, a.y - 70]).fill({ color: p.glassFill, alpha: p.glassAlpha });
  g.moveTo(a.x, a.y - 70).lineTo(b.x, b.y - 70).stroke({ width: 2, color: p.glassTop });
  g.moveTo(a.x, a.y).lineTo(a.x, a.y - 70).stroke({ width: 1.5, color: p.glassMullion });
  g.moveTo(a.x, a.y - 30).lineTo(b.x, b.y - 30).stroke({ width: 5, color: p.glassFrost, alpha: p.glassFrostAlpha });
}

function kiosk(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x + 0.12, t.y + 0.16, 0.66, 0.74, p);
  box(g, t.x + 0.15, t.y + 0.15, 0.6, 0.7, 26, p.kioskBody);
  const s = iso(t.x + 0.45, t.y + 0.5);
  if (p.dark) {
    g.circle(s.x, s.y - 44, 15).fill({ color: p.kioskGlobe, alpha: 0.18 });
  }
  g.circle(s.x, s.y - 44, 10).fill(p.kioskGlobe);
  g.ellipse(s.x, s.y - 44, 4, 10).stroke({ width: 1.2, color: p.kioskLines });
  g.moveTo(s.x - 10, s.y - 44).lineTo(s.x + 10, s.y - 44).stroke({ width: 1.2, color: p.kioskLines });
}

function meetingTableTile(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x, t.y + 0.02, 1, 1, p);
  box(g, t.x, t.y, 1, 1, 22, p.meetingTable);
}

function counter(g: Graphics, t: Tile, coffee: boolean, p: Palette): void {
  contactShadow(g, t.x + 0.03, t.y + 0.02, 0.86, 0.96, p);
  box(g, t.x + 0.05, t.y + 0.02, 0.8, 0.96, 26, p.counterBody);
  if (coffee) {
    box(g, t.x + 0.2, t.y + 0.3, 0.4, 0.4, 24, p.coffeeMachine, 26);
    const s = iso(t.x + 0.6, t.y + 0.7);
    if (p.dark) g.circle(s.x, s.y - 40, 5).fill({ color: p.coffeeLed, alpha: 0.26 });
    g.circle(s.x, s.y - 40, 2.5).fill(p.coffeeLed);
  }
}

function sofa(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x, t.y + 0.14, 1, 0.82, p);
  box(g, t.x, t.y + 0.15, 1, 0.8, 12, p.sofaBody);
  box(g, t.x, t.y + 0.7, 1, 0.25, 26, shade(p.sofaBody, 0.9));
  box(g, t.x + 0.12, t.y + 0.25, 0.76, 0.4, 3, p.sofaCushion, 12);
  box(g, t.x + 0.15, t.y + 0.61, 0.3, 0.12, 10, p.sofaPillow, 15);
}

function receptionTile(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x - 0.02, t.y + 0.02, 1.04, 0.74, p);
  box(g, t.x, t.y, 1, 0.7, 28, p.receptionBody);
  box(g, t.x - 0.04, t.y - 0.04, 1.08, 0.78, 3, p.receptionTop, 28);
  for (let i = 0; i < 5; i++) box(g, t.x + i * 0.2, t.y + 0.69, 0.035, 0.025, 23, p.receptionSlats);
}

function coffeeTable(g: Graphics, t: Tile, p: Palette): void {
  contactShadow(g, t.x + 0.08, t.y + 0.1, 0.84, 0.84, p);
  box(g, t.x + 0.1, t.y + 0.1, 0.8, 0.8, 13, p.coffeeTable);
  box(g, t.x + 0.2, t.y + 0.2, 0.32, 0.42, 1, p.coffeeTray, 13);
}

function plant(g: Graphics, t: Tile, p: Palette): void {
  const s = iso(t.x + 0.5, t.y + 0.5);
  g.ellipse(s.x + 2, s.y + 3, 14, 6.5).fill({ color: p.shadow, alpha: p.shadowAlpha });
  box(g, t.x + 0.3, t.y + 0.3, 0.4, 0.4, 14, p.plantPot);
  const [darkLeaf, midLeaf, lightLeaf] = p.plantLeaves;
  for (const [dx, dy, r, c] of [
    [0, -30, 10, darkLeaf],
    [-7, -24, 8, midLeaf],
    [7, -22, 8, midLeaf],
    [0, -38, 7, lightLeaf],
  ] as const) {
    g.circle(s.x + dx, s.y + dy, r).fill(c);
  }
}
