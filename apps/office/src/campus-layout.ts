/** Pure grid coordinates and static campus obstacle layout with no rendering dependencies. */
export interface GridTile {
  x: number;
  y: number;
}

/** The campus is part of the same world as the office, including camera fitting. */
export const CAMPUS_BOUNDS = { minX: 0, minY: 0, maxX: 32, maxY: 30 };

export const TREES: GridTile[] = [
  { x: 1, y: 19 }, { x: 8, y: 20 }, { x: 15, y: 20 }, { x: 23, y: 20 },
  { x: 30, y: 2 }, { x: 30, y: 12 }, { x: 26, y: 16 }, { x: 30, y: 21 },
];
export const BENCHES: GridTile[] = [{ x: 16, y: 22 }, { x: 21, y: 22 }, { x: 26, y: 12 }];
export const TABLES: GridTile[] = [{ x: 3, y: 20 }, { x: 6, y: 22 }];
export const LAMPS: GridTile[] = [{ x: 2, y: 24 }, { x: 23, y: 24 }];
export const BIKE_RACK: GridTile[] = [{ x: 18, y: 24 }, { x: 19, y: 24 }, { x: 20, y: 24 }];

const area = (x: number, y: number, w: number, h: number): GridTile[] =>
  Array.from({ length: w * h }, (_, i) => ({ x: x + i % w, y: y + Math.floor(i / w) }));

/** Footprints shared with navigation; the central entrance and crossing stay clear. */
export const CAMPUS_OBSTACLES: GridTile[] = [
  ...TREES, ...BENCHES.flatMap((t) => area(t.x, t.y, 2, 1)),
  ...TABLES.flatMap((t) => area(t.x, t.y, 2, 2)), ...BIKE_RACK,
  ...area(26, 6, 4, 4), ...LAMPS,
];
