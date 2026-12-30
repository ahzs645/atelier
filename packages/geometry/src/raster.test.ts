import { describe, expect, it } from "vitest";
import { contourLoops } from "./raster";
import type { ScalarImage } from "./raster";

/** A scene drawn from how far each pixel is outside a shape, with an edge one pixel wide. */
function draw(width: number, height: number, outside: (x: number, y: number) => number): ScalarImage {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data[y * width + x] = Math.max(0, Math.min(1, 0.5 - outside(x + 0.5, y + 0.5)));
  }
  return { width, height, data };
}

describe("contourLoops", () => {
  it("follows a ring to a small part of a pixel, and knows the hole from the outside", () => {
    const loops = contourLoops(draw(120, 90, (x, y) => {
      const r = Math.hypot(x - 61.3, y - 44.7);
      return Math.max(r - 30.4, 12.2 - r);
    }), 0.5);
    expect(loops.map((loop) => [loop.hole, loop.touchesBorder])).toEqual([[false, false], [true, false]]);
    for (const [index, radius] of [[0, 30.4], [1, 12.2]] as const) {
      expect(Math.sqrt(loops[index].area / Math.PI)).toBeCloseTo(radius, 1);
      for (const p of loops[index].points) expect(Math.abs(Math.hypot(p.x - 61.3, p.y - 44.7) - radius)).toBeLessThan(0.09);
    }
  });

  it("closes a shape that runs off the picture along its edge, and says so", () => {
    const [loop] = contourLoops(draw(50, 40, (x) => x - 20), 0.5);
    expect(loop.touchesBorder).toBe(true);
    expect(loop.area).toBeCloseTo(20 * 40, -1);
  });

  it("goes round every separate mark once, and leaves out the small ones", () => {
    const image = draw(80, 40, (x, y) => Math.min(Math.hypot(x - 15, y - 20) - 8, Math.hypot(x - 40, y - 20) - 1.5, Math.hypot(x - 62, y - 20) - 10));
    expect(contourLoops(image, 0.5)).toHaveLength(3);
    expect(contourLoops(image, 0.5, 50)).toHaveLength(2);
  });

  it("copes with pixels that touch only at a corner", () => {
    const data = Float32Array.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
    const loops = contourLoops({ width: 4, height: 4, data }, 0.4);
    expect(loops.length).toBeGreaterThan(0);
    expect(loops.reduce((sum, loop) => sum + loop.area, 0)).toBeGreaterThan(0.5);
  });
});
