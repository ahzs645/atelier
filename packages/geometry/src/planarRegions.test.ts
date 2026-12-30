import { describe, expect, it } from "vitest";
import { planarRegions, type PlanarLine } from "./planarRegions";
import { interiorPoint, pointInPolygon, polygonArea } from "./polygon";

const line = (id: string, ...points: Array<[number, number]>): PlanarLine => ({ id, points: points.map(([x, y]) => ({ x, y })) });
const areas = (lines: PlanarLine[], tolerance?: number) =>
  planarRegions(lines, { tolerance }).map((region) => Math.round(region.area * 100) / 100).sort((a, b) => a - b);

/** Four lines that overrun their corners, so none share an end. */
const hash = [
  line("left", [10, 0], [10, 50]),
  line("right", [40, 0], [40, 50]),
  line("top", [0, 10], [50, 10]),
  line("bottom", [0, 30], [50, 30]),
];

describe("planarRegions", () => {
  it("finds the area between lines that only cross", () => {
    const [region, ...rest] = planarRegions(hash);
    expect(rest).toEqual([]);
    expect(region.area).toBeCloseTo(600, 9);
    expect(polygonArea(region.polygon)).toBeGreaterThan(0);
    expect(new Set(region.sources)).toEqual(new Set(["left", "right", "top", "bottom"]));
  });

  it("names the line each edge lies on", () => {
    const [region] = planarRegions(hash);
    region.polygon.forEach((point, index) => {
      const next = region.polygon[(index + 1) % region.polygon.length];
      const middle = { x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 };
      const expected = middle.x === 10 ? "left" : middle.x === 40 ? "right" : middle.y === 10 ? "top" : "bottom";
      expect(region.sources[index]).toBe(expected);
    });
  });

  it("splits a closed outline where a line crosses it", () => {
    const box = line("box", [0, 0], [40, 0], [40, 20], [0, 20], [0, 0]);
    expect(areas([box])).toEqual([800]);
    expect(areas([box, line("across", [10, -5], [10, 25])])).toEqual([200, 600]);
    // A line that stops inside leaves the outline whole.
    expect(areas([box, line("stub", [10, -5], [10, 12])])).toEqual([800]);
  });

  it("splits two overlapping outlines into three", () => {
    const first = line("first", [0, 0], [20, 0], [20, 20], [0, 20], [0, 0]);
    const second = line("second", [10, 10], [30, 10], [30, 30], [10, 30], [10, 10]);
    expect(areas([first, second])).toEqual([100, 300, 300]);
  });

  it("closes a line that stops just short, within the tolerance only", () => {
    const open = [line("a", [0, 0], [20, 0], [20, 10], [0, 10]), line("b", [0.05, -5], [0.05, 9.97])];
    expect(areas(open, 0.01)).toEqual([]);
    expect(areas(open, 0.1)).toHaveLength(1);
  });

  it("treats lines on top of each other as one edge", () => {
    const left = line("left", [0, 0], [10, 0], [10, 10], [0, 10], [0, 0]);
    const right = line("right", [10, 2], [20, 2], [20, 8], [10, 8], [10, 2]);
    expect(areas([left, right])).toEqual([60, 100]);
  });

  it("ignores a line that only links two loops", () => {
    const loops = [
      line("one", [0, 0], [10, 0], [10, 10], [0, 10], [0, 0]),
      line("two", [30, 0], [40, 0], [40, 10], [30, 10], [30, 0]),
      line("link", [10, 5], [30, 5]),
    ];
    expect(areas(loops)).toEqual([100, 100]);
    planarRegions(loops).forEach((region) => expect(region.sources).not.toContain("link"));
  });

  it("covers a grid of crossing lines without gaps or overlaps", () => {
    const lines = Array.from({ length: 21 }, (_, index) => [
      line(`v${index}`, [index * 10, -3], [index * 10, 203]),
      line(`h${index}`, [-3, index * 10], [203, index * 10]),
    ]).flat();
    const regions = planarRegions(lines);
    expect(regions).toHaveLength(400);
    expect(regions.every((region) => Math.abs(region.area - 100) < 1e-6)).toBe(true);
    expect(regions.filter((region) => pointInPolygon({ x: 55, y: 77 }, region.polygon))).toHaveLength(1);
  });

  it("finds the lens where two circles overlap", () => {
    const circle = (id: string, cx: number): PlanarLine => ({
      id,
      points: Array.from({ length: 97 }, (_, index) => {
        const angle = ((index % 96) / 96) * Math.PI * 2;
        return { x: cx + 10 * Math.cos(angle), y: 10 * Math.sin(angle) };
      }),
    });
    const regions = planarRegions([circle("a", 0), circle("b", 10)]);
    const lens = 200 * (Math.PI / 3) - 50 * Math.sqrt(3);
    expect(regions).toHaveLength(3);
    expect(Math.min(...regions.map((region) => region.area))).toBeCloseTo(lens, 0);
  });

  it("returns nothing for lines that enclose nothing", () => {
    expect(planarRegions([])).toEqual([]);
    expect(planarRegions([line("a", [0, 0], [10, 0]), line("b", [5, -5], [5, 5])])).toEqual([]);
  });
});

describe("interiorPoint", () => {
  it("stays inside shapes whose middle is outside them", () => {
    const u = [[0, 0], [30, 0], [30, 40], [20, 40], [20, 10], [10, 10], [10, 40], [0, 40]].map(([x, y]) => ({ x, y }));
    const point = interiorPoint(u);
    expect(point && pointInPolygon(point, u)).toBe(true);
  });

  it("has none for a polygon without area", () => {
    expect(interiorPoint([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBeNull();
  });
});
