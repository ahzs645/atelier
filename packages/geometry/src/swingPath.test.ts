import { describe, expect, it } from "vitest";
import { dartInto } from "./dart";
import { MeasuredPath, outlinesCross, selfCrossing, type PathCurve } from "./measuredPath";
import { joinCurveAt, smoothJoin, swingForGain, swingPath, swingPoint, type SwungPathPart, type Swing } from "./swingPath";
import type { Vec2 } from "./vec2";

const line = (a: [number, number], b: [number, number]): PathCurve => ({
  straight: true,
  at: (t) => ({ x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t }),
});
const arc = (x: number, y: number, radius: number, from: number, to: number): PathCurve => ({
  at: (t) => ({ x: x + radius * Math.cos(from + (to - from) * t), y: y + radius * Math.sin(from + (to - from) * t) }),
});
const box = new MeasuredPath([line([0, 0], [200, 0]), line([200, 0], [200, 100]), line([200, 100], [0, 100]), line([0, 100], [0, 0])], true);
const right = (point: Vec2): boolean => point.x > 100;

/** The swung path as points, each with the direction it is walked there. */
function walk(path: MeasuredPath, parts: SwungPathPart[], swing: Swing): Vec2[] {
  return parts.flatMap((part) => {
    const at = part.kind === "join"
      ? (t: number) => joinCurveAt(part.join.curve, t)
      : (t: number) => {
          const point = path.curves[part.curve].at(part.from + (part.to - part.from) * t);
          return part.swung ? swingPoint(point, swing) : point;
        };
    return Array.from({ length: 41 }, (_, index) => at(index / 40));
  });
}
const lengthOf = (points: Vec2[]): number => points.reduce((sum, point, index) =>
  index === 0 ? 0 : sum + Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y), 0);

describe("measured path", () => {
  it("places, measures and cuts by distance, round the end too", () => {
    expect(box.length).toBe(600);
    expect(box.at(250)).toEqual({ x: 200, y: 50 });
    expect(box.at(-10)).toEqual({ x: 0, y: 10 });
    expect(box.corners).toEqual([0, 200, 300, 500]);
    expect(box.spans(550, 700)).toEqual([{ curve: 3, from: 0.5, to: 1 }, { curve: 0, from: 0, to: 0.5 }]);
    // On whichever lap they are given.
    expect(box.spans(-50, 100)).toEqual(box.spans(550, 700));
    expect(box.spans(1150, 1300)).toEqual(box.spans(550, 700));
    expect(box.inward(50)).toEqual({ x: -0, y: 1 });
    expect(box.roomBeforeCorner(50, true)).toBe(50);
    expect(box.nearest({ x: 60, y: -3 })).toMatchObject({ s: 60, distance: 3 });
  });
  it("finds every crossing of a line, corners once", () => {
    const found = box.crossings({ x: 50, y: 100 }, { x: 50, y: 0 });
    expect(found.map(({ s, along }) => [Math.round(s), Math.round(along)])).toEqual([[50, 100], [450, 0]]);
    expect(box.crossings({ x: 0, y: 0 }, { x: 200, y: 100 })).toHaveLength(2);
    const round = new MeasuredPath([arc(0, 0, 10, 0, 2 * Math.PI)], true);
    expect(round.crossings({ x: 0, y: 3 }, { x: 1, y: 3 }).map(({ point }) => Math.abs(point.x))).toEqual([
      expect.closeTo(Math.sqrt(91), 9), expect.closeTo(Math.sqrt(91), 9),
    ]);
  });
  it("tells a line that runs through itself from one that only touches", () => {
    const bow = [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }];
    expect(selfCrossing(bow, true)).toEqual({ x: 5, y: 5 });
    expect(selfCrossing(box.polyline(0, 600).slice(0, -1), true)).toBeNull();
    expect(outlinesCross(bow, box.polyline(0, 600))).toBeNull();
  });
});

describe("swinging one side of a cut", () => {
  it("opens a square cut by an arc of exactly the length asked", () => {
    const pivot = { x: 100, y: 100 };
    const found = swingForGain(box, 100, [100, 400], right, pivot, 10);
    if ("problem" in found) throw new Error(found.problem);
    expect(Math.abs(found.angle)).toBeCloseTo(0.1, 9);
    const swing = { pivot, angle: found.angle };
    const result = swingPath(box, [100, 400], right, swing);
    if ("problem" in result) throw new Error(result.problem);
    const joins = result.parts.filter((part) => part.kind === "join");
    expect(joins).toHaveLength(1);
    expect(joins[0].join.curve.kind).toBe("arc");
    const points = walk(box, result.parts, swing);
    expect(lengthOf([...points, points[0]])).toBeCloseTo(610, 3);
    expect(selfCrossing(points.filter((point, index) => index === 0 || Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y) > 1e-6), true)).toBeNull();
  });
  it("shortens by as much when it closes, and closes up beyond a pivot inside", () => {
    const pivot = { x: 100, y: 90 };
    const found = swingForGain(box, 100, [100, 400], right, pivot, -9);
    if ("problem" in found) throw new Error(found.problem);
    const swing = { pivot, angle: found.angle };
    const result = swingPath(box, [100, 400], right, swing);
    if ("problem" in result) throw new Error(result.problem);
    const gains = result.parts.flatMap((part) => (part.kind === "join" ? [[part.at, part.join.gain]] : []));
    expect(gains).toEqual([[400, expect.closeTo(1, 1)], [100, expect.closeTo(-9, 6)]]);
    expect(lengthOf(walk(box, result.parts, swing))).toBeLessThan(600);
  });
  it("leaves and arrives in line with the edge when the cut runs at a slant", () => {
    const pivot = { x: 140, y: 100 };
    const side = (point: Vec2, s: number): boolean => s > 100 && s < 360 && point.x > -1;
    const found = swingForGain(box, 100, [100, 360], side, pivot, 12);
    if ("problem" in found) throw new Error(found.problem);
    const swing = { pivot, angle: found.angle };
    const result = swingPath(box, [100, 360], side, swing);
    if ("problem" in result) throw new Error(result.problem);
    const points = walk(box, result.parts, swing);
    expect(lengthOf([...points, points[0]])).toBeCloseTo(612, 2);
    const loop = [...points.slice(-90), ...points.slice(0, 41)];
    for (let index = 2; index < loop.length; index += 1) {
      const [a, b, c] = [loop[index - 2], loop[index - 1], loop[index]];
      if ([a, b, c].some((point) => point.x < 20 || point.x > 180 || point.y > 40)) continue;
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6 || Math.hypot(c.x - b.x, c.y - b.y) < 1e-6) continue;
      const bend = Math.atan2((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x), (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y));
      expect(Math.abs(bend)).toBeLessThan(0.1);
    }
  });
  it("keeps an open line it crosses in one run, and moves one it does not", () => {
    const seam = new MeasuredPath([line([5, 5], [195, 5])], false);
    const swing = { pivot: { x: 100, y: 100 }, angle: 0.1 };
    const result = swingPath(seam, [95], right, swing);
    if ("problem" in result) throw new Error(result.problem);
    expect(result.parts.map((part) => part.kind)).toEqual(["kept", "join", "kept"]);
    expect(swingPath(seam, [], () => true, swing)).toEqual({ parts: [{ kind: "kept", curve: 0, from: 0, to: 1, swung: true }] });
  });
  it("opens at a corner with a side of its own, and will not close there", () => {
    const pivot = { x: 100, y: 100 };
    const side = (_: Vec2, s: number): boolean => s > 200 && s < 400;
    const open = swingForGain(box, 200, [200, 400], side, pivot, 5);
    expect("angle" in open).toBe(true);
    expect(swingForGain(box, 200, [200, 400], side, pivot, -5)).toEqual({ problem: "corner" });
    expect(swingForGain(box, 195, [195, 400], (_, s) => s > 195 && s < 400, pivot, -20)).toEqual({ problem: "room" });
  });
  it("draws an arc where both ends turn the same, else a curve", () => {
    const quarter = smoothJoin({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 1 });
    expect(quarter.length).toBeCloseTo(5 * Math.PI, 9);
    const middle = joinCurveAt(quarter.curve, 0.5);
    expect(Math.hypot(middle.x, middle.y - 10)).toBeCloseTo(10, 9);
    expect(smoothJoin({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 10, y: 4 }, { x: 1, y: 0 }).curve.kind).toBe("cubic");
  });
});

describe("a cut that slants", () => {
  it("never lengthens a side it was asked to shorten", () => {
    const pivot = { x: 0, y: 5 };
    const after = (_: Vec2, s: number): boolean => s < 100 || s > 595;
    const found = swingForGain(box, 100, [100, 595], after, pivot, -20);
    if ("angle" in found) {
      const parts = swingPath(box, [100, 595], after, { pivot, angle: found.angle });
      const join = "parts" in parts && parts.parts.find((part) => part.kind === "join" && part.at === 100);
      expect(join && join.kind === "join" && join.join.gain).toBeCloseTo(-20, 6);
    } else expect(["slant", "room"]).toContain(found.problem);
  });
});

describe("dart", () => {
  const options = { at: 100, width: 12, depth: 40, tipRadius: 1.5 };
  it("has two equal sides that meet at the depth asked", () => {
    const dart = dartInto(box, { ...options, tip: "point" })!;
    expect(dart.apex).toEqual({ x: 100, y: 40 });
    expect(dart.legs).toEqual([[{ x: 94, y: 0 }, { x: 100, y: 40 }], [{ x: 100, y: 40 }, { x: 106, y: 0 }]]);
  });
  it("rounds the tip inside the sides, or drills it", () => {
    const round = dartInto(box, { ...options, tip: "round" })!;
    expect(round.tip!.mid).toEqual({ x: 100, y: 40 });
    // The sides run into the bend without a corner: square to its radius where they touch it.
    for (const [from, to] of [round.legs[0], [round.legs[1][1], round.legs[1][0]]]) {
      expect(Math.hypot(to.x - 100, to.y - 38.5)).toBeCloseTo(1.5, 9);
      expect((to.x - from.x) * (to.x - 100) + (to.y - from.y) * (to.y - 38.5)).toBeCloseTo(0, 9);
      expect(Math.sign(from.x - 100)).toBe(Math.sign(to.x - 100));
    }
    const [[first, second]] = round.legs;
    expect(first.x + ((second.x - first.x) * round.apex.y) / second.y).toBeCloseTo(100, 9);
    const drilled = dartInto(box, { ...options, tip: "drilled" })!;
    for (const point of [drilled.tip!.start, drilled.tip!.mid, drilled.tip!.end]) {
      expect(Math.hypot(point.x - 100, point.y - 40)).toBeCloseTo(1.5, 9);
    }
    expect(drilled.tip!.mid.y).toBeCloseTo(41.5, 9);
    expect(dartInto(box, { ...options, tip: "round", tipRadius: 20 })).toBeNull();
  });
  it("stays equal-sided on a curved edge", () => {
    const round = new MeasuredPath([arc(0, 0, 80, 0, 2 * Math.PI)], true);
    const dart = dartInto(round, { at: 60, width: 15, depth: 30, tip: "point", tipRadius: 0 })!;
    const [down, up] = dart.legs.map(([a, b]) => Math.hypot(a.x - b.x, a.y - b.y));
    expect(down).toBeCloseTo(up, 6);
    expect(Math.hypot(dart.apex.x, dart.apex.y)).toBeCloseTo(50, 3);
  });
});
