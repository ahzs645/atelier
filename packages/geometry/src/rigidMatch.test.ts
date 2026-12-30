import { describe, expect, it } from "vitest";
import { matchRigid, rotate } from "./index";
import type { Polyline, Transform2 } from "./index";

const box: Polyline[] = [
  [{ x: 0, y: 0 }, { x: 80, y: 0 }],
  [{ x: 80, y: 0 }, { x: 80, y: 30 }],
  [{ x: 80, y: 30 }, { x: 0, y: 30 }],
  [{ x: 0, y: 30 }, { x: 0, y: 0 }],
  [{ x: 10, y: 5 }, { x: 13, y: 8 }, { x: 10, y: 11 }],
];
const move = (lines: Polyline[], by: Transform2) => lines.map((line) => line.map(by));

describe("matchRigid", () => {
  it("finds a shift, a turn and a mirroring", () => {
    const motions: Transform2[] = [
      (p) => ({ x: p.x + 12, y: p.y - 7 }),
      (p) => rotate(p, 37, { x: 100, y: 4 }),
      (p) => rotate({ x: -p.x, y: p.y }, 200),
    ];
    for (const by of motions) {
      const match = matchRigid(box, move(box, by));
      expect(match?.pairs).toEqual([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]]);
      const moved = match?.transform({ x: 5, y: 9 });
      expect(moved?.x).toBeCloseTo(by({ x: 5, y: 9 }).x, 6);
      expect(moved?.y).toBeCloseTo(by({ x: 5, y: 9 }).y, 6);
    }
  });

  it("still finds the place when lines were changed, removed or added", () => {
    const by: Transform2 = (p) => rotate({ x: p.x + 3, y: p.y }, 90);
    const now = move(box, by);
    now.splice(1, 1);
    now[0] = [now[0][0], { x: 1, y: 1 }];
    now.unshift([{ x: 500, y: 500 }, { x: 580, y: 500 }]);
    const match = matchRigid(box, now);
    expect(match?.pairs).toEqual([[2, 2], [3, 3], [4, 4]]);
    expect(match?.transform({ x: 0, y: 0 }).x).toBeCloseTo(0, 6);
    expect(match?.transform({ x: 0, y: 0 }).y).toBeCloseTo(3, 6);
  });

  it("does not take a resized copy for the same lines", () => {
    expect(matchRigid(box, move(box, (p) => ({ x: p.x * 2, y: p.y * 2 })))).toBeNull();
    expect(matchRigid(box, [])).toBeNull();
    expect(matchRigid([], box)).toBeNull();
  });

  it("uses each line once and prefers the same index", () => {
    const twice = [...box, ...box];
    expect(matchRigid(box, twice)?.pairs.map(([, to]) => to)).toEqual([0, 1, 2, 3, 4]);
    expect(matchRigid(twice, box)?.pairs).toHaveLength(5);
  });
});
