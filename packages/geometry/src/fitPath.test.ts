import { describe, expect, it } from "vitest";
import { arcToPolyline } from "./arcs";
import { flattenCubic } from "./curves";
import { fitPath, pathPiecePoints } from "./fitPath";
import type { FittedPath } from "./fitPath";
import { dist } from "./vec2";
import type { Polyline, Vec2 } from "./vec2";

/** The same run at an even spacing, each point pushed off by up to `noise` in a repeatable way. */
function measured(run: Polyline, spacing: number, noise: number, closed: boolean): Polyline {
  let seed = 7;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647 - 0.5;
  };
  const ring = closed ? [...run, run[0]] : run;
  const out: Polyline = [];
  let carry = 0;
  for (let i = 1; i < ring.length; i += 1) {
    const length = dist(ring[i - 1], ring[i]);
    for (; carry < length; carry += spacing) {
      const t = carry / length;
      out.push({
        x: ring[i - 1].x + (ring[i].x - ring[i - 1].x) * t + random() * 2 * noise,
        y: ring[i - 1].y + (ring[i].y - ring[i - 1].y) * t + random() * 2 * noise,
      });
    }
    carry -= length;
  }
  return out;
}

const arc = (x: number, y: number, radius: number, startDeg: number, endDeg: number): Polyline =>
  arcToPolyline({ center: { x, y }, radius, startDeg, endDeg }, 0.0005);

const roundedRectangle = (w: number, h: number, r: number): Polyline => [
  ...arc(w - r, r, r, -90, 0),
  ...arc(w - r, h - r, r, 0, 90),
  ...arc(r, h - r, r, 90, 180),
  ...arc(r, r, r, 180, 270),
];

const kinds = (path: FittedPath): string[] => path.pieces.map((piece) => piece.kind).sort();

function expectJoined(path: FittedPath): void {
  path.pieces.forEach((piece, k) => {
    if (!path.closed && k === path.pieces.length - 1) return;
    expect(path.pieces[(k + 1) % path.pieces.length].from).toEqual(piece.to);
  });
}

describe("fitPath", () => {
  it("turns a rounded rectangle into four lines and four arcs of the right size, smooth where they meet", () => {
    const path = fitPath(measured(roundedRectangle(110, 80, 8), 0.12, 0.03, true), true, { tolerance: 0.3 })!;
    expect(kinds(path)).toEqual(["arc", "arc", "arc", "arc", "line", "line", "line", "line"]);
    expectJoined(path);
    expect(path.maxError).toBeLessThan(0.08);
    for (const piece of path.pieces) {
      if (piece.kind === "arc") {
        expect(piece.radius).toBeCloseTo(8, 1);
        for (const p of [piece.from, piece.to]) {
          const line = path.pieces.find((other) => other.kind === "line" && (dist(other.from, p) < 1e-9 || dist(other.to, p) < 1e-9))!;
          const along = { x: line.to.x - line.from.x, y: line.to.y - line.from.y };
          const away = { x: p.x - piece.center.x, y: p.y - piece.center.y };
          // Square to the radius, to within a hundredth of a degree.
          expect(Math.abs(along.x * away.x + along.y * away.y) / (Math.hypot(along.x, along.y) * piece.radius)).toBeLessThan(2e-4);
        }
      }
    }
  });

  it("keeps real corners, exactly where the sides cross", () => {
    const corners: Vec2[] = [{ x: 0, y: 0 }, { x: 90, y: 6 }, { x: 74, y: 60 }, { x: 40, y: 38 }, { x: 5, y: 64 }];
    const path = fitPath(measured(corners, 0.15, 0.03, true), true, { tolerance: 0.3 })!;
    expect(kinds(path)).toEqual(["line", "line", "line", "line", "line"]);
    expectJoined(path);
    for (const corner of corners) {
      expect(Math.min(...path.pieces.map((piece) => dist(piece.from, corner)))).toBeLessThan(0.06);
    }
  });

  it("finds a whole circle", () => {
    const path = fitPath(measured(arc(30, 20, 6, 0, 359.9), 0.1, 0.02, true), true, { tolerance: 0.2 })!;
    expect(path.circle!.radius).toBeCloseTo(6, 2);
    expect(dist(path.circle!.center, { x: 30, y: 20 })).toBeLessThan(0.01);
    expect(path.pieces).toEqual([]);
  });

  it("uses a smooth curve where neither lines nor arcs fit in few pieces", () => {
    const curve = flattenCubic({ p0: { x: 0, y: 0 }, c0: { x: 60, y: -50 }, c1: { x: 90, y: 90 }, p1: { x: 170, y: 10 } }, 0.001);
    const path = fitPath(measured(curve, 0.15, 0.02, false), false, { tolerance: 0.2 })!;
    expect(path.pieces.length).toBeLessThanOrEqual(3);
    expect(kinds(path)).toContain("cubic");
    expect(path.maxError).toBeLessThan(0.2);
    expect(dist(path.pieces[0].from, { x: 0, y: 0 })).toBeLessThan(0.15);
    expect(dist(path.pieces.at(-1)!.to, { x: 170, y: 10 })).toBeLessThan(0.15);
  });

  it("measures the error against the points, and a looser tolerance never needs more pieces", () => {
    const wavy = Array.from({ length: 1600 }, (_v, i) => {
      const angle = (i / 1600) * 2 * Math.PI;
      const radius = 50 + 4 * Math.sin(5 * angle) + 1.5 * Math.cos(2 * angle);
      return { x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
    });
    let previous = Infinity;
    for (const tolerance of [0.1, 0.3, 1, 3]) {
      const path = fitPath(wavy, true, { tolerance })!;
      expectJoined(path);
      expect(path.maxError).toBeLessThanOrEqual(tolerance * 1.1);
      const drawn = path.pieces.flatMap((piece) => measured(pathPiecePoints(piece, 0.005), 0.2, 0, false));
      const worst = Math.max(...wavy.map((p) => Math.min(...drawn.map((q) => dist(p, q)))));
      expect(worst).toBeLessThan(path.maxError + 0.11);
      expect(path.pieces.length).toBeLessThanOrEqual(previous);
      previous = path.pieces.length;
    }
  });
});
