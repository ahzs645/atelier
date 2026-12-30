import { describe, expect, it } from "vitest";
import { applyHomography } from "./homography";
import { snapQuad } from "./snapQuad";
import { camera, renderScene, roundedRectangle, wood } from "./traceScene.testkit";

const PHOTO = { width: 1200, height: 900 };
const toPhoto = camera({ aim: { x: 150, y: 110 }, tiltXDeg: 22, tiltYDeg: 12, turnDeg: 5, pixelsPerMm: 3, ...PHOTO });
// A sheet of A4 whose corners have been worn round.
const sheet = roundedRectangle(2, 5, 297, 210, 3);
const corners = [{ x: 2, y: 5 }, { x: 299, y: 5 }, { x: 299, y: 215 }, { x: 2, y: 215 }].map((p) => applyHomography(toPhoto, p));
const picked = corners.map((p, k) => ({ x: p.x + [7, -5, 6, -8][k], y: p.y + [-6, 7, 4, -5][k] }));
const furthest = (found: readonly { x: number; y: number }[]): number => Math.max(...found.map((p, k) => Math.hypot(p.x - corners[k].x, p.y - corners[k].y)));

describe("snapping picked corners to a sheet", () => {
  it("lands within a fifth of a pixel, on a grained table with noise and blur", { timeout: 20000 }, () => {
    const photo = renderScene({ ...PHOTO, toPhoto, ground: wood([170, 130, 90], 0.6), shapes: [{ loops: [sheet], colour: [236, 234, 228] }], noise: 4, blur: 1.1 });
    expect(furthest(picked)).toBeGreaterThan(8);
    const { corners: found, found: sides } = snapQuad(photo, picked, 20);
    expect(sides).toEqual([true, true, true, true]);
    expect(furthest(found)).toBeLessThan(0.2);
  });

  it("leaves the corners alone where there is no edge", { timeout: 20000 }, () => {
    const photo = renderScene({ ...PHOTO, toPhoto, ground: [200, 200, 200], shapes: [], noise: 4 });
    const { corners: found, found: sides } = snapQuad(photo, picked, 20);
    expect(sides).toEqual([false, false, false, false]);
    found.forEach((p, k) => {
      expect(p.x).toBeCloseTo(picked[k].x, 6);
      expect(p.y).toBeCloseTo(picked[k].y, 6);
    });
  });
});
