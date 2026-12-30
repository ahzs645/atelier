import { describe, expect, it } from "vitest";
import { bendRibbon, type RibbonInput, type RibbonPin } from "./ribbon";
import type { Vec3 } from "./surfaceMap";

const apart = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const pin = (s: number, to: Vec3, front?: Vec3, v = 0): RibbonPin => ({ s, v, to, front });

/** Length of the strip's middle as posed, over its length flat. */
function lengthKept(input: RibbonInput, v = 0) {
  const ribbon = bendRibbon(input);
  let length = 0;
  for (let i = 0; i < 400; i += 1) {
    const at = (share: number) => ribbon.place({ s: input.from + (input.to - input.from) * share, v }).position;
    length += apart(at(i / 400), at((i + 1) / 400));
  }
  return length / (input.to - input.from);
}
const pointsOf = (input: RibbonInput, v = 0) => {
  const ribbon = bendRibbon(input);
  return Array.from({ length: 101 }, (_, i) => ribbon.place({ s: input.from + ((input.to - input.from) * i) / 100, v }));
};

const loop: RibbonInput = {
  from: 0, to: 80, sides: [-10, 10], pins: [pin(5, [0, 0, 0], [0, 1, 0]), pin(75, [50, 0, 0], [0, 1, 0])],
};
/** Two pins at each end of a strip, both ends upright on a wall that faces z. */
const handle: RibbonInput = {
  from: 0, to: 260, sides: [-8, 8],
  pins: [
    pin(6, [0, 0, 0], [0, 0, 1]), pin(20, [0, 14, 0], [0, 0, 1]),
    pin(240, [80, 14, 0], [0, 0, 1]), pin(254, [80, 0, 0], [0, 0, 1]),
  ],
};

describe("bendRibbon", () => {
  it("lies flat between places as far apart as they are on the strip", () => {
    const ribbon = bendRibbon({ ...loop, pins: [pin(5, [0, 0, 0], [0, 1, 0]), pin(75, [70, 0, 0], [0, 1, 0])] });
    expect(Math.max(...ribbon.missed)).toBeLessThan(1e-3);
    expect(ribbon.tightest).toBeGreaterThan(1e4);
    expect(ribbon.place({ s: 40, v: 6 }, 2).position.map((x) => Math.round(x * 100) / 100 + 0)).toEqual([35, 2, 6]);
  });

  it("arches spare length to the side it is told", () => {
    for (const bulge of [1, -1] as const) {
      const ribbon = bendRibbon({ ...loop, bulge });
      expect(Math.max(...ribbon.missed)).toBeLessThan(0.05);
      const { position: [x, height, across] } = ribbon.place({ s: 40, v: 0 });
      expect(x).toBeCloseTo(25, 0);
      expect(height * bulge).toBeGreaterThan(15);
      expect(across).toBeCloseTo(0, 6);
      expect(ribbon.place({ s: 5, v: 0 }).normal[1]).toBeGreaterThan(0.999);
    }
  });

  it("keeps its length and its width", () => {
    expect(lengthKept(loop)).toBeCloseTo(1, 3);
    expect(lengthKept(handle)).toBeCloseTo(1, 3);
    for (const { normal, position } of pointsOf(handle)) {
      expect(Math.hypot(...normal)).toBeCloseTo(1, 9);
      expect(position.every(Number.isFinite)).toBe(true);
    }
    // Twisting pulls the sides out a little. That is all the strain there is.
    expect(lengthKept(handle, 8)).toBeLessThan(1.05);
  });

  it("stands a handle up from a wall with both ends flat on it", () => {
    const ribbon = bendRibbon(handle);
    expect(Math.max(...ribbon.missed)).toBeLessThan(0.05);
    const top = ribbon.place({ s: 130, v: 0 });
    expect(top.position[1]).toBeGreaterThan(70);
    expect(top.position[0]).toBeCloseTo(40, 0);
    // It turns over its face, not its edge, leaning a little out of upright.
    expect(Math.abs(top.normal[1])).toBeGreaterThan(0.85);
    expect(top.normal[0]).toBeCloseTo(0, 3);
    expect(ribbon.tightest).toBeGreaterThan(25);
  });

  it("runs from one side of a box over to the other", () => {
    const strap = bendRibbon({
      from: 0, to: 600, sides: [-12, 12],
      pins: [
        pin(8, [-60, 0, 0], [-1, 0, 0]), pin(24, [-60, 16, 0], [-1, 0, 0]),
        pin(576, [60, 16, 0], [1, 0, 0]), pin(592, [60, 0, 0], [1, 0, 0]),
      ],
    });
    expect(Math.max(...strap.missed)).toBeLessThan(0.05);
    const { position, normal } = strap.place({ s: 300, v: 12 });
    expect(position[0]).toBeCloseTo(0, 0);
    expect(position[1]).toBeGreaterThan(200);
    expect(Math.abs(position[2])).toBeCloseTo(12, 1);
    expect(normal[1]).toBeGreaterThan(0.99);
  });

  it("says how far it misses a place out of reach", () => {
    const ribbon = bendRibbon({ ...loop, pins: [pin(5, [0, 0, 0], [0, 1, 0]), pin(75, [90, 0, 0], [0, 1, 0])] });
    expect(ribbon.missed[0] + ribbon.missed[1]).toBeCloseTo(20, 0);
  });

  it("goes over the edge of what is in its way, and not through it", () => {
    // Two walls 4 apart, open at the top, z from -30 to 30. A tab goes from the
    // outside of one over the top to the outside of the other.
    const wall = (x: number) => [
      [x, -60, -30, x, 0, -30, x, 0, 30], [x, -60, -30, x, 0, 30, x, -60, 30],
    ].flat();
    const obstacle = {
      triangles: [...wall(-2), ...wall(2)], clearance: 1.8, depth: 8,
      outward: [-1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0],
    };
    const tab = (length: number): RibbonInput => ({
      from: 0, to: length, sides: [-9, 9], obstacle,
      pins: [
        pin(4, [-3.8, -34, 0], [-1, 0, 0]), pin(12, [-3.8, -26, 0], [-1, 0, 0]),
        pin(length - 6, [3.8, -30, 0], [1, 0, 0]),
      ],
    });
    // Round the top it has 26 + 4 + 30 to go, and two quarter turns.
    const ribbon = bendRibbon(tab(90));
    expect(Math.max(...ribbon.missed)).toBeLessThan(0.3);
    expect(ribbon.intrusion).toBeLessThan(0.3);
    for (const { position: [x, y] } of pointsOf(tab(90))) {
      if (y < -0.5) expect(Math.abs(x)).toBeGreaterThan(3.3);
    }
    // Too short to go round, it stays off its pins rather than cut through.
    const short = bendRibbon(tab(70));
    expect(Math.max(...short.missed)).toBeGreaterThan(3);
    expect(short.intrusion).toBeLessThan(1);
  });

  it("bends a wide piece round a drum it is pinned to", () => {
    const pins = Array.from({ length: 9 }, (_, i): RibbonPin => {
      const angle = (i / 8 - 0.5) * 2.4;
      const front: Vec3 = [Math.sin(angle), Math.cos(angle), 0];
      return pin(i * 7.5, [front[0] * 25, front[1] * 25, 0], front, i % 2 === 0 ? 10 : 0);
    }).map((entry) => ({ ...entry, to: [entry.to[0], entry.to[1], entry.v] as Vec3 }));
    const ribbon = bendRibbon({ from: 0, to: 60, sides: [0, 10], pins });
    expect(Math.max(...ribbon.missed)).toBeLessThan(0.1);
    expect(ribbon.tightest).toBeGreaterThan(20);
  });
});
