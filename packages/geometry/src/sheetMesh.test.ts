import { describe, expect, it } from "vitest";
import { meshSheet } from "./sheetMesh";
import type { SheetMesh } from "./sheetMesh";

const rectangle = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 60 }, { x: 0, y: 60 }];
const circle = (x: number, y: number, radius: number, steps = 192) =>
  Array.from({ length: steps }, (_, i) => ({
    x: x + radius * Math.cos((i * 2 * Math.PI) / steps),
    y: y + radius * Math.sin((i * 2 * Math.PI) / steps),
  }));

function triangleAreas({ rest, triangles }: SheetMesh): number[] {
  return Array.from({ length: triangles.length / 3 }, (_, t) => {
    const [a, b, c] = [0, 1, 2].map((corner) => triangles[t * 3 + corner] * 2);
    return ((rest[b] - rest[a]) * (rest[c + 1] - rest[a + 1]) - (rest[b + 1] - rest[a + 1]) * (rest[c] - rest[a])) / 2;
  });
}
const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);

describe("meshSheet", () => {
  it("covers a sheet with holes, every triangle facing the same way", () => {
    const mesh = meshSheet({ outer: rectangle, holes: [circle(50, 30, 12)], spacing: 5 });
    const areas = triangleAreas(mesh);
    expect(Math.min(...areas)).toBeGreaterThan(0);
    expect(total(areas)).toBeCloseTo(6000 - Math.PI * 144, -1);
    expect(mesh.boundaryLoops).toHaveLength(2);
    // Every vertex is used, so nothing floats free in a solve.
    expect(new Set(mesh.triangles).size).toBe(mesh.rest.length / 2);
  });

  it("keeps a sampled curve to the tolerance without a vertex for every sample", () => {
    const { rest, boundaryLoops: [loop] } = meshSheet({ outer: circle(0, 0, 40), spacing: 6, tolerance: 0.1 });
    expect(loop.length).toBeLessThan(80);
    loop.forEach((vertex, i) => {
      const next = loop[(i + 1) % loop.length];
      const middle = [0, 1].map((axis) => (rest[vertex * 2 + axis] + rest[next * 2 + axis]) / 2);
      expect(40 - Math.hypot(...middle)).toBeLessThan(0.11);
    });
  });

  it("runs unbroken edges along a line, only where it lies on the sheet", () => {
    const { rest, lines: [edges] } = meshSheet({
      outer: rectangle, spacing: 7, lines: [[{ x: -20, y: 13 }, { x: 130, y: 41 }]],
    });
    const at = (vertex: number) => [rest[vertex * 2], rest[vertex * 2 + 1]];
    expect(at(edges[0][0])[0]).toBeCloseTo(0, 6);
    expect(at(edges[edges.length - 1][1])[0]).toBeCloseTo(100, 6);
    edges.forEach(([a, b], i) => {
      if (i > 0) expect(a).toBe(edges[i - 1][1]);
      for (const vertex of [a, b]) {
        const [x, y] = at(vertex);
        expect(y).toBeCloseTo(13 + ((x + 20) * 28) / 150, 6);
      }
    });
  });

  it("lets lines meet inside and at a corner", () => {
    const { lines } = meshSheet({
      outer: rectangle, spacing: 6, lines: [[rectangle[0], { x: 50, y: 30 }], [{ x: 50, y: 30 }, rectangle[1]]],
    });
    expect(lines[0][lines[0].length - 1][1]).toBe(lines[1][0][0]);
  });

  it("takes a line end worked out a hair off a corner for that corner", () => {
    // Either side of where a millionth rounds up, so they once made two vertices and a needle between.
    const corner = { x: 60.0000004999, y: 0 };
    const outer = [{ x: 0, y: 0 }, corner, { x: 100, y: 0 }, { x: 100, y: 60 }, { x: 0, y: 60 }];
    const mesh = meshSheet({ outer, spacing: 5, lines: [[{ x: 60.0000005001, y: 1e-9 }, { x: 40, y: 60 }]] });
    expect(Math.min(...triangleAreas(mesh))).toBeGreaterThan(0.1);
  });

  it("puts a vertex where lines cross", () => {
    const { rest, lines } = meshSheet({
      outer: rectangle, spacing: 6, lines: [[rectangle[0], rectangle[2]], [rectangle[1], rectangle[3]]],
    });
    const [first, second] = lines.map((edges) => new Set(edges.flat()));
    const shared = [...first].filter((vertex) => second.has(vertex));
    expect(shared).toHaveLength(1);
    expect(rest[shared[0] * 2]).toBeCloseTo(50, 6);
    expect(rest[shared[0] * 2 + 1]).toBeCloseTo(30, 6);
  });

  it("refuses a spacing it cannot mesh at", () => {
    expect(() => meshSheet({ outer: rectangle, spacing: 0 })).toThrow(/spacing/);
  });

  it("refuses an outline that crosses itself", () => {
    const bowTie = [{ x: 0, y: 0 }, { x: 100, y: 60 }, { x: 100, y: 0 }, { x: 0, y: 60.5 }];
    expect(() => meshSheet({ outer: bowTie, spacing: 6 })).toThrow(/crosses itself/);
  });
});
