import { describe, expect, it } from "vitest";
import { circlesTouchingThree, circlesTouchingTwo, commonTangents, type TangentTarget } from "./tangents";

const circle = (x: number, y: number, radius: number) => ({ center: { x, y }, radius });
const line = (ax: number, ay: number, bx: number, by: number) => ({ a: { x: ax, y: ay }, b: { x: bx, y: by } });

function gap(target: TangentTarget, center: { x: number; y: number }, radius: number): number {
  if ("center" in target) {
    const d = Math.hypot(center.x - target.center.x, center.y - target.center.y);
    return Math.min(Math.abs(d - radius - target.radius), Math.abs(d - Math.abs(radius - target.radius)));
  }
  const dx = target.b.x - target.a.x;
  const dy = target.b.y - target.a.y;
  return Math.abs(Math.abs(dx * (center.y - target.a.y) - dy * (center.x - target.a.x)) / Math.hypot(dx, dy) - radius);
}

describe("common tangents", () => {
  it("finds four between circles that are apart, each square to both radii", () => {
    const a = circle(10, 20, 8);
    const b = circle(60, 35, 15);
    const lines = commonTangents(a, b);
    expect(lines).toHaveLength(4);
    expect(lines.filter((entry) => entry.inner)).toHaveLength(2);
    for (const { start, end } of lines) {
      expect(Math.hypot(start.x - a.center.x, start.y - a.center.y)).toBeCloseTo(8, 9);
      expect(Math.hypot(end.x - b.center.x, end.y - b.center.y)).toBeCloseTo(15, 9);
      for (const [center, touch] of [[a.center, start], [b.center, end]] as const)
        expect((end.x - start.x) * (touch.x - center.x) + (end.y - start.y) * (touch.y - center.y)).toBeCloseTo(0, 7);
    }
  });
  it("finds two when they cross, none when one holds the other, and two from a point", () => {
    expect(commonTangents(circle(0, 0, 10), circle(12, 0, 6))).toHaveLength(2);
    expect(commonTangents(circle(0, 0, 10), circle(2, 0, 3))).toHaveLength(0);
    expect(commonTangents(circle(0, 0, 0), circle(20, 0, 5))).toHaveLength(2);
    expect(commonTangents(circle(5, 5, 3), circle(5, 5, 3))).toHaveLength(0);
  });
});

describe("circles that touch", () => {
  it("puts a set radius against two lines, a line and a circle, and two circles", () => {
    const pairs: Array<[TangentTarget, TangentTarget, number]> = [
      [line(0, 0, 100, 0), line(0, 0, 0, 100), 4],
      [line(-50, 0, 50, 0), circle(0, 20, 10), 1],
      [line(-50, 0, 50, 0), circle(0, 8, 10), 6],
      [circle(0, 0, 10), circle(25, 0, 10), 2],
    ];
    for (const [a, b, count] of pairs) {
      const found = circlesTouchingTwo(a, b, 5);
      expect(found).toHaveLength(count);
      for (const { center, radius, touches } of found) {
        expect(gap(a, center, radius)).toBeLessThan(1e-6);
        expect(gap(b, center, radius)).toBeLessThan(1e-6);
        for (const touch of touches) expect(Math.hypot(touch.x - center.x, touch.y - center.y)).toBeCloseTo(5, 6);
      }
    }
    expect(circlesTouchingTwo(circle(0, 0, 10), circle(100, 0, 10), 5)).toHaveLength(0);
  });
  it("touches any three lines, circles and points", () => {
    const cases: Array<[[TangentTarget, TangentTarget, TangentTarget], number]> = [
      [[line(0, 0, 60, 0), line(0, 0, 0, 80), line(60, 0, 0, 80)], 4],
      [[circle(0, 0, 10), circle(60, 0, 15), circle(20, 70, 8)], 8],
      [[line(500, 0, 560, 0), line(500, 0, 500, 60), circle(540, 40, 6)], 4],
      [[line(0, -30, 80, -40), circle(0, 0, 10), circle(50, 5, 12)], 8],
      [[circle(0, 0, 0), circle(10, 0, 0), circle(0, 10, 0)], 1],
    ];
    for (const [targets, least] of cases) {
      const found = circlesTouchingThree(targets);
      expect(found.length).toBeGreaterThanOrEqual(least);
      for (const entry of found) for (const target of targets) expect(gap(target, entry.center, entry.radius)).toBeLessThan(1e-5);
    }
    const incircle = circlesTouchingThree(cases[0]![0]).find((entry) => Math.abs(entry.radius - 20) < 1e-6);
    expect(incircle?.center.x).toBeCloseTo(20, 6);
  });
  it("gives nothing for three parallel lines", () => {
    expect(circlesTouchingThree([line(0, 0, 10, 0), line(0, 5, 10, 5), line(0, 9, 10, 9)])).toHaveLength(0);
  });
});
