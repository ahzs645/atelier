import { meshSheet } from "@atelier/geometry";
import type { Vec2 } from "@atelier/geometry";
import { describe, expect, it } from "vitest";
import { countSheetCrossings } from "./sheetCrossings";
import { joinSheets } from "./sheetJoin";
import type { JoinPoint, JoinSheet } from "./sheetJoin";

const flat = (outer: Vec2[], spacing: number, lines: Array<[Vec2, Vec2]> = [], pose = (p: Vec2) => [p.x, 0, p.y]) => {
  const mesh = meshSheet({ outer, spacing, lines });
  const positions: number[] = [];
  for (let i = 0; i < mesh.rest.length; i += 2) positions.push(...pose({ x: mesh.rest[i], y: mesh.rest[i + 1] }));
  const sheet: JoinSheet = { rest: mesh.rest, triangles: mesh.triangles, positions, creases: mesh.lines.flat() };
  return sheet;
};
const along = (sheet: number, a: Vec2, b: Vec2, steps = 24): JoinPoint[] =>
  Array.from({ length: steps + 1 }, (_, i) => ({
    sheet, point: { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps },
  }));
const sew = (a: JoinPoint[], b: JoinPoint[]) => a.map((point, i): [JoinPoint, JoinPoint] => [point, b[i]]);

const point = (x: number, y: number): Vec2 => ({ x, y });
const at = (positions: Float64Array, vertex: number) => Array.from(positions.subarray(vertex * 3, vertex * 3 + 3));

describe("joinSheets", () => {
  const strip = [point(0, 0), point(120, 0), point(120, 40), point(0, 40)];
  const tube = () => joinSheets({
    sheets: [{ ...flat(strip, 7), outward: 1 }],
    seams: [sew(along(0, strip[0], strip[3]), along(0, strip[1], strip[2]))],
    thickness: 2,
  });

  it("rolls a strip into a tube without stretching it", () => {
    const result = tube();
    expect(result.settled).toBe(true);
    expect(result.seamGaps[0]).toBeLessThan(0.1);
    expect(result.mostStretched!.ratio).toBeLessThan(1.02);
    expect(result.mostGathered!.ratio).toBeGreaterThan(0.97);
    expect(result.crossings).toBe(0);
    // Round, but for the point a loop comes to at a seam that is free to hinge.
    const { positions: [positions] } = result;
    let across = 0;
    for (let i = 0; i < positions.length; i += 3) {
      for (let j = 0; j < i; j += 3) {
        if (Math.abs(positions[i + 2] - positions[j + 2]) > 1) continue;
        across = Math.max(across, Math.hypot(positions[i] - positions[j], positions[i + 1] - positions[j + 1]));
      }
    }
    expect(across).toBeGreaterThan(120 / Math.PI - 1.5);
    expect(across).toBeLessThan(120 / Math.PI * 1.3);
  });

  it("gives the same answer twice", () => {
    expect(tube().positions).toEqual(tube().positions);
  });

  it("folds along a crease to follow a corner", () => {
    // A square and a strip bent round two of its sides, with a crease at the corner.
    const square = [point(0, 0), point(60, 0), point(60, 60), point(0, 60)];
    const wall = [point(0, 0), point(120, 0), point(120, 30), point(0, 30)];
    const crease: [Vec2, Vec2] = [point(60, 0), point(60, 30)];
    const wallSheet = { ...flat(wall, 7, [crease], (p) => [p.x, 10, 100 + p.y]), outward: 1 };
    const result = joinSheets({
      sheets: [{ ...flat(square, 7), outward: 1 }, wallSheet],
      seams: [
        sew(along(0, square[0], square[1]), along(1, point(0, 0), point(60, 0))),
        sew(along(0, square[1], square[2]), along(1, point(60, 0), point(120, 0))),
      ],
      thickness: 2,
    });
    expect(Math.max(...result.seamGaps)).toBeLessThan(0.5);
    expect(result.crossings).toBe(0);
    const { rest } = wallSheet;
    const where = (x: number, y: number) => {
      const vertex = Array.from({ length: rest.length / 2 }, (_, i) => i)
        .find((i) => Math.hypot(rest[i * 2] - x, rest[i * 2 + 1] - y) < 1e-6)!;
      return at(result.positions[1], vertex);
    };
    const [end, corner, other] = [where(0, 0), where(60, 0), where(120, 0)];
    const across = Math.hypot(...end.map((value, axis) => value - other[axis]));
    expect(across).toBeGreaterThan(60 * Math.SQRT2 - 3);
    expect(across).toBeLessThan(60 * Math.SQRT2 + 3);
    expect(Math.hypot(...end.map((value, axis) => value - corner[axis]))).toBeGreaterThan(58);
  });

  it("carries on from a coarser form when refining", () => {
    const coarse = tube();
    const again = joinSheets({
      sheets: [{ ...flat(strip, 7), positions: coarse.positions[0], outward: 1 }],
      seams: [sew(along(0, strip[0], strip[3]), along(0, strip[1], strip[2]))],
      thickness: 2,
      refine: true,
    });
    const moved = Math.max(...Array.from(again.positions[0], (value, i) => Math.abs(value - coarse.positions[0][i])));
    expect(moved).toBeLessThan(2);
    expect(again.seamGaps[0]).toBeLessThan(0.1);
  });

  it("says how far a sheet had to stretch, and where, when its sides do not match", () => {
    const wide = [point(0, 0), point(100, 0), point(100, 40), point(0, 40)];
    const narrow = [point(0, 0), point(80, 0), point(80, 40), point(0, 40)];
    const result = joinSheets({
      sheets: [flat(wide, 7), flat(narrow, 7, [], (p) => [p.x, 5, p.y])],
      seams: [sew(along(0, wide[0], wide[1]), along(1, narrow[0], narrow[1]))],
      thickness: 2,
    });
    expect(result.seamGaps[0]).toBeLessThan(1);
    expect(result.mostStretched!.sheet).toBe(1);
    expect(result.mostStretched!.ratio).toBeGreaterThan(1.05);
    expect(result.mostGathered!.sheet).toBe(0);
    expect(result.mostGathered!.point.y).toBeLessThan(10);
  });

  it("holds a sheet nothing pulls on where it was", () => {
    const sheet = flat(strip, 10, [], (p) => [p.x, 3, p.y]);
    const { positions } = joinSheets({ sheets: [sheet], seams: [], thickness: 2 });
    for (const vertex of [0, 5, 11]) {
      at(positions[0], vertex).forEach((value, axis) =>
        expect(value).toBeCloseTo((sheet.positions as number[])[vertex * 3 + axis], 3));
    }
  });

  it("refuses a pose of another mesh, and a seam on a sheet that is not there", () => {
    const sheet = flat(strip, 10);
    expect(() => joinSheets({ sheets: [{ ...sheet, positions: [0, 0, 0] }], seams: [], thickness: 1 })).toThrow(/pose/);
    expect(() => joinSheets({
      sheets: [sheet], seams: [[[{ sheet: 0, point: strip[0] }, { sheet: 4, point: strip[1] }]]], thickness: 1,
    })).toThrow(/sheet 4/);
  });
});

describe("countSheetCrossings", () => {
  const square = (height: number, tilt: number, aside = 0) => [[0, 0], [10, 0], [10, 10], [0, 10]]
    .flatMap(([x, z]) => [x + aside, height + tilt * x, z + aside * 0.7]);
  const triangles = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7];

  it("counts sheets that pass through each other, not ones that lie apart", () => {
    expect(countSheetCrossings({ positions: [...square(0, 0), ...square(-2, 0.5, 1)], triangles, joined: [] })).toBeGreaterThan(0);
    expect(countSheetCrossings({ positions: [...square(0, 0), ...square(2, 0.5, 1)], triangles, joined: [] })).toBe(0);
  });
});
