import { describe, expect, it } from "vitest";
import { cutAlong, flattenSurface } from "./index";

/** A grid over (u, v) in 0..1, optionally joined to itself in u. */
function grid(
  columns: number,
  rows: number,
  point: (u: number, v: number) => number[],
  closed = false,
) {
  const across = closed ? columns : columns + 1;
  const positions: number[] = [];
  for (let row = 0; row <= rows; row += 1) {
    for (let column = 0; column < across; column += 1) positions.push(...point(column / columns, row / rows));
  }
  const triangles: number[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const a = row * across + column;
      const b = row * across + ((column + 1) % across);
      triangles.push(a, b, a + across, b, b + across, a + across);
    }
  }
  return { positions, triangles, vertex: (column: number, row: number) => row * across + column };
}

/** Dome of the given half angle, one vertex at the apex. */
function dome(radius: number, halfAngle: number, sectors: number, rings: number) {
  const positions = [0, 0, radius];
  for (let ring = 1; ring <= rings; ring += 1) {
    const polar = (halfAngle * ring) / rings;
    for (let sector = 0; sector < sectors; sector += 1) {
      const turn = (2 * Math.PI * sector) / sectors;
      positions.push(
        radius * Math.sin(polar) * Math.cos(turn), radius * Math.sin(polar) * Math.sin(turn), radius * Math.cos(polar),
      );
    }
  }
  const at = (ring: number, sector: number) => (ring === 0 ? 0 : 1 + (ring - 1) * sectors + (sector % sectors));
  const triangles: number[] = [];
  for (let sector = 0; sector < sectors; sector += 1) {
    triangles.push(0, at(1, sector), at(1, sector + 1));
    for (let ring = 1; ring < rings; ring += 1) {
      triangles.push(at(ring, sector), at(ring + 1, sector), at(ring, sector + 1));
      triangles.push(at(ring, sector + 1), at(ring + 1, sector), at(ring + 1, sector + 1));
    }
  }
  return { positions, triangles, at };
}

const worst = (stretch: Float32Array) => Math.max(...stretch) - 1;

describe("flattenSurface", () => {
  it("unrolls a cylinder at true size", () => {
    const radius = 35;
    const height = 60;
    const form = grid(110, 30, (u, v) => {
      const turn = u * 2 * Math.PI;
      return [radius * Math.cos(turn), radius * Math.sin(turn), v * height];
    }, true);
    const seam = Array.from({ length: 31 }, (_, row) => form.vertex(0, row));
    const cut = cutAlong(form.positions, form.triangles, [seam]);
    const flat = flattenSurface(cut);
    expect(flat.flipped).toBe(0);
    expect(worst(flat.stretch)).toBeLessThan(1e-3);
    const corners = [...cut.original].flatMap((vertex, i) =>
      (vertex === seam[0] || vertex === seam[30] ? [[flat.uv[i * 2], flat.uv[i * 2 + 1]]] : []));
    expect(corners).toHaveLength(4);
    const lengths = corners.flatMap((p, i) => corners.slice(i + 1).map((q) => Math.hypot(p[0] - q[0], p[1] - q[1])));
    lengths.sort((a, b) => a - b);
    expect(lengths[0]).toBeCloseTo(height, 1);
    expect(Math.abs(lengths[2] - 2 * Math.PI * radius)).toBeLessThan(0.1);
  });

  it("unrolls a cone into its sector", () => {
    const [top, bottom, height] = [30, 45, 80];
    const slant = Math.hypot(height, bottom - top);
    const form = grid(100, 24, (u, v) => {
      const turn = u * 2 * Math.PI;
      const radius = top + (bottom - top) * v;
      return [radius * Math.cos(turn), radius * Math.sin(turn), height * (1 - v)];
    });
    const flat = flattenSurface(form);
    expect(flat.flipped).toBe(0);
    // On the true sector both ends of the rim are this far apart.
    const outer = (slant * bottom) / (bottom - top);
    const sector = (2 * Math.PI * bottom) / outer;
    const at = (column: number) => form.vertex(column, 24) * 2;
    const chord = Math.hypot(flat.uv[at(0)] - flat.uv[at(100)], flat.uv[at(0) + 1] - flat.uv[at(100) + 1]);
    expect(Math.abs(chord - 2 * outer * Math.sin(sector / 2))).toBeLessThan(0.15);
  });

  it("reports the stretch a dome cannot avoid, and darts take it out", () => {
    const form = dome(50, Math.PI / 3, 48, 16);
    const plain = flattenSurface(form);
    expect(plain.flipped).toBe(0);
    expect(worst(plain.stretch)).toBeGreaterThan(0.04);
    const darts = [0, 6, 12, 18, 24, 30, 36, 42].map((sector) =>
      Array.from({ length: 13 }, (_, i) => form.at(16 - i, sector)));
    const darted = flattenSurface(cutAlong(form.positions, form.triangles, darts));
    expect(darted.flipped).toBe(0);
    expect(worst(darted.stretch)).toBeLessThan(worst(plain.stretch) / 4);
  });

  it("says what is wrong with a mesh it cannot flatten", () => {
    const tetrahedron = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], triangles: [0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2] };
    expect(() => flattenSurface(tetrahedron)).toThrow("cut a seam first");
    const two = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 0, 0, 6, 0, 0, 5, 1, 0], triangles: [0, 1, 2, 3, 4, 5] };
    expect(() => flattenSurface(two)).toThrow("several parts");
    const thin = { positions: [0, 0, 0, 1, 0, 0, 2, 0, 0], triangles: [0, 1, 2] };
    expect(() => flattenSurface(thin)).toThrow("no area");
    const square = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
    expect(() => flattenSurface({ positions: square, triangles: [0, 1, 2, 0, 3, 2] })).toThrow("opposite ways");
  });
});

describe("cutAlong", () => {
  const sheet = grid(4, 4, (u, v) => [u, v, 0]);

  it("doubles the vertices of a cut and remembers where they came from", () => {
    const path = Array.from({ length: 5 }, (_, row) => sheet.vertex(2, row));
    const cut = cutAlong(sheet.positions, sheet.triangles, [path]);
    expect(cut.original.length).toBe(sheet.positions.length / 3 + 5);
    for (const vertex of path) expect([...cut.original].filter((from) => from === vertex)).toHaveLength(2);
  });

  it("leaves the tip of a dart joined", () => {
    const path = [4, 3, 2].map((row) => sheet.vertex(2, row));
    expect(cutAlong(sheet.positions, sheet.triangles, [path]).original.length).toBe(sheet.positions.length / 3 + 2);
  });

  it("refuses a path that jumps", () => {
    expect(() => cutAlong(sheet.positions, sheet.triangles, [[0, 2]])).toThrow("not joined");
  });
});
