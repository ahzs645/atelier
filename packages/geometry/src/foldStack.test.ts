import { describe, expect, it } from "vitest";
import { foldStack } from "./index";

describe("foldStack", () => {
  it("gives the outer layers the length the free edges need", () => {
    const layers = [{ thickness: 0.8 }, { thickness: 0.8 }, { thickness: 0.8 }, { thickness: 1.6 }];
    const stack = foldStack(layers, 0.8, Math.PI);
    expect(stack[3].extra).toBeCloseTo(8.796, 3);
    // Neutral radii 1.2, 2, 2.8 and 4 mm, each through half a turn.
    expect(stack.map(({ arc }) => arc / Math.PI)).toEqual([1.2, 2, 2.8, 4].map((r) => expect.closeTo(r, 9)));
  });

  it("follows the angle, not its sign", () => {
    const layers = [{ thickness: 2 }, { thickness: 2 }];
    expect(foldStack(layers, 1, Math.PI / 2)[1].extra).toBeCloseTo(Math.PI, 9);
    expect(foldStack(layers, 1, -Math.PI / 2)).toEqual(foldStack(layers, 1, Math.PI / 2));
    expect(foldStack(layers, 1, 0)[1]).toEqual({ radius: 4, arc: 0, extra: 0 });
  });

  it("places the neutral line where it is told", () => {
    expect(foldStack([{ thickness: 2, neutral: 0 }], 3, 1)[0].radius).toBe(3);
    expect(foldStack([{ thickness: 2, neutral: 1 }], 3, 1)[0].radius).toBe(5);
    expect(foldStack([], 3, 1)).toEqual([]);
  });
});
