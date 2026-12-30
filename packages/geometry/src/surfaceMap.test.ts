import { describe, expect, it } from "vitest";
import { SurfaceMap, type Vec2, type Vec3 } from "./index";

const WIDTH = 210;
const HEIGHT = 95;
const RADIUS = 30;

/** A sheet rolled round a cylinder: isometric, and every answer is known. */
function rolled(columns = 84, rows = 19) {
  const rest: number[] = [];
  const positions: number[] = [];
  const normals: number[] = [];
  for (let row = 0; row <= rows; row += 1) {
    for (let column = 0; column <= columns; column += 1) {
      const x = (WIDTH * column) / columns;
      const y = (HEIGHT * row) / rows;
      rest.push(x, y);
      positions.push(...pose(x, y));
      normals.push(-Math.sin(x / RADIUS), 0, Math.cos(x / RADIUS));
    }
  }
  const triangles: number[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const a = row * (columns + 1) + column;
      const c = a + columns + 1;
      triangles.push(a, a + 1, c, a + 1, c + 1, c);
    }
  }
  return { rest, positions, normals, triangles };
}

function pose(x: number, y: number): Vec3 {
  return [RADIUS * Math.sin(x / RADIUS), y, RADIUS * (1 - Math.cos(x / RADIUS))];
}

const distance = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const scattered: Vec2[] = Array.from({ length: 400 }, (_, i) => ({
  x: (i * 0.618034 % 1) * WIDTH,
  y: (i * 0.754878 % 1) * HEIGHT,
}));

describe("SurfaceMap", () => {
  it("takes a document point to the form and back", () => {
    const map = new SurfaceMap({ ...rolled(), thickness: 1.6 });
    for (const point of scattered) {
      const frame = map.frameAt(point);
      expect(frame).not.toBeNull();
      const back = map.docAt(frame!.address.triangle, frame!.address.bary);
      expect(Math.hypot(back.x - point.x, back.y - point.y)).toBeLessThan(1e-9);
      // The chord of a 2.5 mm facet on a 30 mm radius is 0.03 mm inside the arc.
      expect(distance(frame!.position, pose(point.x, point.y))).toBeLessThan(0.03);
    }
  });

  it("puts each skin half a thickness from the middle, with lift going outward", () => {
    const map = new SurfaceMap({ ...rolled(), thickness: 1.6 });
    const point = { x: 60, y: 40 };
    const middle = map.frameAt(point)!.position;
    const front = map.frameAt(point, { side: 1 })!;
    const back = map.frameAt(point, { side: -1, lift: 0.2 })!;
    expect(distance(front.position, middle)).toBeCloseTo(0.8, 3);
    expect(distance(back.position, middle)).toBeCloseTo(1, 3);
    expect(back.normal).toEqual(front.normal);
  });

  it("reads thickness per vertex", () => {
    const sheet = rolled();
    const thickness = sheet.rest.filter((_, i) => i % 2 === 0).map((x) => 1 + x / WIDTH);
    const map = new SurfaceMap({ ...sheet, thickness });
    const point = { x: WIDTH / 2, y: 40 };
    expect(distance(map.frameAt(point, { side: 1 })!.position, map.frameAt(point)!.position)).toBeCloseTo(0.75, 3);
  });

  it("follows a new pose, with normals of its own", () => {
    const sheet = rolled();
    const map = new SurfaceMap(sheet);
    const flat = sheet.rest.flatMap((_, i) => (i % 2 ? [] : [sheet.rest[i], sheet.rest[i + 1], 0]));
    map.setPose(flat);
    const frame = map.frameAt({ x: 100, y: 50 })!;
    expect(distance(frame.position, [100, 50, 0])).toBeLessThan(1e-9);
    expect(distance(frame.normal, [0, 0, 1])).toBeLessThan(1e-9);
    expect(distance(frame.du, [1, 0, 0])).toBeLessThan(1e-9);
    expect(distance(frame.dv, [0, 1, 0])).toBeLessThan(1e-9);
    expect(() => map.setPose([0, 0, 0])).toThrow("vertex count");
  });

  it("tells a point off the sheet from one on it, and can continue the nearest triangle", () => {
    const map = new SurfaceMap(rolled());
    expect(map.locate({ x: -1, y: 40 })).toBeNull();
    expect(map.frameAt({ x: 100, y: HEIGHT + 1 })).toBeNull();
    const nearest = map.locateNearest({ x: -0.5, y: 40 })!;
    const point = map.docAt(nearest.triangle, nearest.bary);
    expect(point.x).toBeCloseTo(-0.5, 9);
    expect(point.y).toBeCloseTo(40, 9);
    for (const corner of [{ x: 0, y: 0 }, { x: WIDTH, y: HEIGHT }]) expect(map.locate(corner)).not.toBeNull();
  });

  it("lays a line on the surface, whole and in order", () => {
    const map = new SurfaceMap(rolled());
    const line = [{ x: 5, y: 10 }, { x: 205, y: 10 }, { x: 205, y: 80 }];
    const { segments, source } = map.drape(line);
    expect(segments.length).toBe(source.length * 6);
    let length = 0;
    for (let i = 0; i < segments.length; i += 6) {
      const start = segments.subarray(i, i + 3);
      const end = segments.subarray(i + 3, i + 6);
      length += distance(start, end);
      if (i > 0) expect(distance(start, segments.subarray(i - 3, i))).toBeLessThan(1e-3);
      // Lies on the facets: never further from the arc than their own sagitta.
      const middle = [(start[0] + end[0]) / 2, 0, (start[2] + end[2]) / 2];
      expect(Math.abs(Math.hypot(middle[0], middle[2] - RADIUS) - RADIUS)).toBeLessThan(0.03);
    }
    // Facets are chords, 0.03 % shorter than the arcs they stand for.
    expect(length).toBeGreaterThan(269.9);
    expect(length).toBeLessThan(270.001);
    expect([...new Set(source)]).toEqual([0, 1]);
  });

  it("keeps one copy of a line that runs along mesh edges and drops what is off the sheet", () => {
    const map = new SurfaceMap(rolled(84, 19));
    const { segments } = map.drape([{ x: 50, y: -20 }, { x: 50, y: HEIGHT + 20 }]);
    let length = 0;
    for (let i = 0; i < segments.length; i += 6) {
      length += distance(segments.subarray(i, i + 3), segments.subarray(i + 3, i + 6));
    }
    expect(length).toBeCloseTo(HEIGHT, 3);
  });

  it("measures stretch and samples a field", () => {
    const sheet = rolled();
    const map = new SurfaceMap(sheet);
    for (const value of map.principalStretch()) expect(Math.abs(value - 1)).toBeLessThan(5e-4);
    map.setPose(sheet.rest.flatMap((_, i) => (i % 2 ? [] : [sheet.rest[i] * 1.1, sheet.rest[i + 1], 0])));
    expect(map.principalStretch()[0]).toBeCloseTo(1.1, 5);
    expect(map.principalStretch()[1]).toBeCloseTo(1, 5);
    const field = sheet.rest.filter((_, i) => i % 2 === 0);
    expect(map.sample(field, { x: 77.7, y: 33 })).toBeCloseTo(77.7, 9);
    expect(map.sample(field, { x: -5, y: 33 })).toBeNull();
  });
});
