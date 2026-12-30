import { describe, expect, it } from "vitest";
import { movePoint, rigidFit, type RigidMotion } from "./rigidFit";
import type { Vec3 } from "./surfaceMap";

const [c, s] = [Math.cos(2.4), Math.sin(2.4)];
const motion: RigidMotion = { rotation: [[c, 0, s], [0, 1, 0], [-s, 0, c]], translation: [5, -7, 11] };
const corners: Vec3[] = [[0, 0, 0], [40, 0, 0], [40, 0, 25], [0, 0, 25]];

describe("rigidFit", () => {
  it("finds the motion that was made", () => {
    const fit = rigidFit(corners.map((point) => [point, movePoint(motion, point)] as const));
    expect(fit.worst).toBeLessThan(1e-9);
    const off = movePoint(fit, [12, 30, -4]).map((value, i) => Math.abs(value - movePoint(motion, [12, 30, -4])[i]));
    expect(Math.max(...off)).toBeLessThan(1e-9);
  });

  it("turns a mirrored set over instead of mirroring it", () => {
    const fit = rigidFit(corners.map(([x, y, z]) => [[x, y, z], [-x, y, z]] as const));
    const [a, b, d] = fit.rotation;
    const determinant = a[0] * (b[1] * d[2] - b[2] * d[1]) - a[1] * (b[0] * d[2] - b[2] * d[0]) + a[2] * (b[0] * d[1] - b[1] * d[0]);
    expect(determinant).toBeCloseTo(1, 9);
    expect(fit.worst).toBeLessThan(1e-9);
  });

  it("says how far apart sets that differ stay", () => {
    expect(rigidFit([[[0, 0, 0], [0, 0, 0]], [[10, 0, 0], [16, 0, 0]]]).worst).toBeCloseTo(3, 9);
  });
});
