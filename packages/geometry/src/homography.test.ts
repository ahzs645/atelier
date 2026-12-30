import { describe, expect, it } from "vitest";
import {
  applyHomography,
  homographyFromQuads,
  invertHomography,
  isConvexQuad,
  rectangleAspect,
} from "./homography";
import type { Vec2 } from "./vec2";

const sheet: Vec2[] = [{ x: 0, y: 0 }, { x: 297, y: 0 }, { x: 297, y: 210 }, { x: 0, y: 210 }];

/** A pinhole camera over the sheet: tilted about both axes, then moved back. */
function photo(p: Vec2, tiltX: number, tiltY: number, focal: number, width: number, height: number): Vec2 {
  const x = p.x - 148.5;
  const y = p.y - 105;
  const y1 = y * Math.cos(tiltX);
  const z1 = y * Math.sin(tiltX);
  const x2 = x * Math.cos(tiltY) + z1 * Math.sin(tiltY);
  const z2 = -x * Math.sin(tiltY) + z1 * Math.cos(tiltY) + 420;
  return { x: width / 2 + (focal * x2) / z2, y: height / 2 + (focal * y1) / z2 };
}

describe("homography", () => {
  it("takes the corners, and every other point of the plane, where the camera saw them", () => {
    const view = (p: Vec2) => photo(p, 0.4, -0.25, 3000, 4000, 3000);
    const h = homographyFromQuads(sheet.map(view), sheet)!;
    for (const p of [{ x: 20, y: 30 }, { x: 260, y: 190 }, { x: -80, y: 250 }]) {
      const back = applyHomography(h, view(p));
      expect(Math.hypot(back.x - p.x, back.y - p.y)).toBeLessThan(1e-6);
    }
    const inverse = invertHomography(h)!;
    const seen = applyHomography(inverse, { x: 20, y: 30 });
    expect(Math.hypot(seen.x - view({ x: 20, y: 30 }).x, seen.y - view({ x: 20, y: 30 }).y)).toBeLessThan(1e-6);
  });

  it("refuses corners in line, dented or crossed", () => {
    expect(homographyFromQuads([sheet[0], sheet[1], { x: 400, y: 0 }, sheet[3]], sheet)).toBeNull();
    expect(isConvexQuad([sheet[0], sheet[2], sheet[1], sheet[3]])).toBe(false);
    expect(isConvexQuad([sheet[0], sheet[1], { x: 30, y: 20 }, sheet[3]])).toBe(false);
    expect(isConvexQuad(sheet)).toBe(true);
  });

  it("tells the real proportions of a tilted sheet", () => {
    for (const [tiltX, tiltY] of [[0, 0], [0.5, 0.35], [0.7, 0.2], [0.6, 0]]) {
      const quad = sheet.map((p) => photo(p, tiltX, tiltY, 3250, 4000, 3000));
      expect(rectangleAspect(quad, 4000, 3000)! / (297 / 210)).toBeCloseTo(1, 1);
    }
  });
});
