import { describe, expect, it } from "vitest";
import { aspectValues, fitRenderSize, type AspectRatio } from "./output";

describe("render dimensions", () => {
  it("constrains both sides of a widescreen or portrait output", () => {
    expect(fitRenderSize({ width: 800, height: 4096 }, "16:9", "height"))
      .toEqual({ width: 4096, height: 2304 });
    expect(fitRenderSize({ width: 4096, height: 800 }, "9:16", "width"))
      .toEqual({ width: 2304, height: 4096 });
    expect(fitRenderSize({ width: 16, height: 800 }, "16:9", "width"))
      .toEqual({ width: 28, height: 16 });
  });

  it("honors the edited dimension and independent custom sides", () => {
    expect(fitRenderSize({ width: 801, height: 90 }, "4:3", "width"))
      .toEqual({ width: 801, height: 601 });
    expect(fitRenderSize({ width: 768, height: 600 }, "4:3", "height"))
      .toEqual({ width: 800, height: 600 });
    expect(fitRenderSize({ width: 100.1, height: 5073 }, "Custom", "height"))
      .toEqual({ width: 100, height: 4096 });
  });

  it("stays within both engine bounds, to the nearest pixel, in either direction", () => {
    for (const [aspect, ratio] of Object.entries(aspectValues)) {
      for (const side of ["width", "height"] as const) {
        for (const next of [0, 1, 15, 16, 17, 23, 28, 127, 800, 2304, 4095, 4096, 5000]) {
          const size = fitRenderSize({ width: next, height: next }, aspect as AspectRatio, side);
          for (const value of Object.values(size)) {
            expect(Number.isInteger(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(16);
            expect(value).toBeLessThanOrEqual(4096);
          }
          expect(Math.min(
            Math.abs(size.width - size.height * ratio),
            Math.abs(size.height - size.width / ratio),
          )).toBeLessThanOrEqual(0.50001);
        }
      }
    }
  });
});
