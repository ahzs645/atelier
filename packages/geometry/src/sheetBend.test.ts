import { describe, expect, it } from "vitest";
import { bentSheet, meshBentSheet, type SheetBend } from "./sheetBend";
import { SurfaceMap } from "./surfaceMap";

const strip = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 30 },
  { x: 0, y: 30 },
];
const quarter = Math.PI / 2;

describe("bentSheet", () => {
  it("rolls a strip into a closed tube of the right radius", () => {
    const { place } = bentSheet({
      origin: { x: 0, y: 0 }, angle: 0, start: 0, spans: [{ length: 100, turn: Math.PI * 2 }],
    });
    const radius = 100 / (Math.PI * 2);
    expect(place({ x: 100, y: 0 }).position.map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, 0, 0]);
    expect(place({ x: 50, y: 12 }).position[1]).toBeCloseTo(radius * 2, 9);
    expect(place({ x: 50, y: 12 }).position[2]).toBeCloseTo(12, 9);
    // A positive turn curves towards the front, so the front faces the axis.
    const [x, h] = place({ x: 25, y: 0 }, radius).position;
    expect(x).toBeCloseTo(0, 9);
    expect(h).toBeCloseTo(radius, 9);
  });

  it("creases at a point and keeps the origin's part of the sheet still", () => {
    const bend: SheetBend = {
      origin: { x: 50, y: 0 }, angle: 0, start: -30,
      spans: [{ length: 0, turn: quarter }, { length: 60, turn: 0 }, { length: 0, turn: quarter }],
    };
    const { place } = bentSheet(bend);
    const at = (x: number) => place({ x, y: 5 }).position.map((v) => Math.round(v * 1e6) / 1e6 + 0);
    expect(at(50)).toEqual([50, 0, 5]);
    expect(at(20)).toEqual([20, 0, 5]);
    expect(at(0)).toEqual([20, 20, 5]);
    expect(at(100)).toEqual([80, 20, 5]);
    // Halfway between the two sides, on the first crease as on the last.
    expect(place({ x: 80, y: 5 }).normal[0]).toBeCloseTo(-Math.SQRT1_2, 9);
    expect(place({ x: 80 - 1e-9, y: 5 }).normal[0]).toBeCloseTo(-Math.SQRT1_2, 9);
    expect(place({ x: 20, y: 5 }).normal[0]).toBeCloseTo(Math.SQRT1_2, 9);
  });

  it("bends across a direction that is not an axis", () => {
    const { place } = bentSheet({
      origin: { x: 10, y: 10 }, angle: quarter, start: 5, spans: [{ length: 0, turn: quarter }],
    });
    const [x, h, y] = place({ x: 40, y: 25 }).position;
    expect([x, h, y].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([40, 10, 15]);
  });
});

describe("meshBentSheet", () => {
  const hole = [
    { x: 40, y: 10 }, { x: 60, y: 10 }, { x: 60, y: 20 }, { x: 40, y: 20 },
  ];
  const bend: SheetBend = {
    origin: { x: 0, y: 0 }, angle: 0.3, start: 5,
    spans: [{ length: 40, turn: 1.4 }, { length: 0, turn: -0.8 }, { length: 30, turn: -1 }],
  };
  const mesh = meshBentSheet({ outer: strip, holes: [hole], bend });

  it("covers the sheet once, with no open edge but the cut ones", () => {
    let area = 0;
    const edges = new Map<string, number>();
    for (let i = 0; i < mesh.triangles.length; i += 3) {
      const [a, b, c] = mesh.triangles.slice(i, i + 3);
      const [ax, ay, bx, by, cx, cy] = [a, b, c].flatMap((v) => [mesh.rest[v * 2], mesh.rest[v * 2 + 1]]);
      area += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
      for (const [from, to] of [[a, b], [b, c], [c, a]]) {
        const key = from < to ? `${from}-${to}` : `${to}-${from}`;
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    expect(area).toBeCloseTo(3000 - 200, 4);
    const open = new Set([...edges].filter(([, uses]) => uses === 1).map(([key]) => key));
    const cut = new Set(mesh.boundaryLoops.flatMap((loop) => loop.map((from, i) => {
      const to = loop[(i + 1) % loop.length];
      return from < to ? `${from}-${to}` : `${to}-${from}`;
    })));
    expect(open).toEqual(cut);
  });

  it("only bends: nothing stretches beyond what the chords lose", () => {
    const map = new SurfaceMap(mesh);
    for (const value of map.principalStretch()) expect(Math.abs(value - 1)).toBeLessThan(5e-3);
  });

  it("widens the skins to a mitre on the crease and nowhere else", () => {
    const { distance } = bentSheet(bend);
    for (let i = 0; i < mesh.offsetScale.length; i += 1) {
      const s = distance({ x: mesh.rest[i * 2], y: mesh.rest[i * 2 + 1] });
      expect(mesh.offsetScale[i]).toBeCloseTo(Math.abs(s - 45) < 1e-6 ? 1 / Math.cos(0.4) : 1, 6);
    }
  });
});
