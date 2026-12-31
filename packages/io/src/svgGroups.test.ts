import { describe, expect, it } from "vitest";
import { fromSVG } from "./svg";

const options = { unit: "document", dpi: 72, resolveGroups: true, preserveCurves: true } as const;
describe("SVG document geometry", () => {
  it("resolves visible nested linework, applies declared dimensions, and keeps cubic handles", () => {
    const result = fromSVG(`<svg width="10cm" height="5cm" viewBox="0 0 200 100">
      <defs><style>.cut, .guide {stroke:#cc1188}</style><rect width="100" height="100"/></defs>
      <g style="display:none"><rect width="100" height="100"/></g>
      <g class="cut" transform="translate(20,10)"><g transform="scale(2)">
        <path d="M0 0 C5 0 5 10 10 10" />
      </g></g></svg>`, options);
    expect(result.polys).toHaveLength(1);
    expect(result.layers[0].style?.color).toBe("#cc1188");
    expect(result.polys[0].pts[0]).toEqual({ x: 10, y: -5 });
    expect(result.polys[0].segments?.[0]).toEqual({
      kind: "cubic", c0: { x: 15, y: -5 }, c1: { x: 15, y: -15 }, to: { x: 20, y: -15 },
    });
  });

  it("treats a unitless width as pixels and scales a missing height uniformly", () => {
    const drawing = fromSVG('<svg width="72" viewBox="0 0 12 12"><line x2="12" y2="6"/></svg>', options);
    expect(drawing.boundsMm.maxX).toBeCloseTo(25.4);
    expect(drawing.boundsMm.minY).toBeCloseTo(-12.7);
  });
});

describe("SVG curves for document imports", () => {
  const drawing = (geometry: string) => fromSVG(`<svg width="100mm" height="100mm" viewBox="0 0 100 100">${geometry}</svg>`, options);
  it("converts circular arcs with compact flags into tangent-continuous cubic spans", () => {
    const { polys } = drawing('<path d="M0 0 a10 10 0 0110 10 a10 10 0 0 1 -10 10"/>');
    const segments = polys[0].segments!;
    expect(segments).toHaveLength(2);
    expect(segments[0].kind).toBe("cubic");
    if (segments[0].kind !== "cubic" || segments[1].kind !== "cubic") throw new Error("Missing arcs");
    expect(segments[0].c0.x).toBeCloseTo(5.522847, 5);
    expect(segments[0].c0.y).toBeCloseTo(0);
    expect(segments[0].to).toEqual({ x: 10, y: -10 });
    expect(segments[1].to).toEqual({ x: 0, y: -20 });
    expect(segments[1].c0.x).toBeCloseTo(segments[0].c1.x);
    expect(segments[1].c0.y + segments[0].c1.y).toBeCloseTo(-20);
  });

  it("preserves exact endpoints for rotated elliptical arcs, including radii too small for the chord", () => {
    const arc = drawing('<path d="M0 0 A2 4 25 1 0 40 10"/>').polys[0].segments!;
    expect(arc.at(-1)?.to).toEqual({ x: 40, y: -10 });
    expect(arc.length).toBeGreaterThanOrEqual(2);
    expect(arc.every(segment => segment.kind === "cubic")).toBe(true);
    const zero = drawing('<path d="M10 10 A0 4 25 1 0 40 10"/>').polys[0].segments!;
    expect(zero).toHaveLength(1);
    expect(zero[0].kind).toBe("line");
    expect(() => drawing('<path d="M0 0 A2 2 0 3 0 10 10"/>')).toThrow(/flag/);
    expect(() => drawing('<path d="M0 0 C2 2"/>')).toThrow(/coordinates/);
  });

  it("resolves rounded rectangles and circular or elliptical paths under a group", () => {
    const result = drawing('<g transform="translate(5 10)"><rect width="40" height="30" rx="6"/><circle cx="75" cy="65" r="10"/><ellipse cx="58" cy="15" rx="10" ry="15"/></g>');
    expect(result.polys).toHaveLength(3);
    for (const poly of result.polys) {
      expect(poly.closed).toBe(true);
      expect(poly.segments?.filter(s => s.kind === "cubic")).toHaveLength(4);
    }
    expect(result.boundsMm).toMatchObject({ minX: 5, minY: -85, maxX: 90, maxY: -10 });
    const physical = fromSVG('<svg width="50mm" height="25mm"><rect width="1in" height="10mm"/></svg>', options);
    expect(physical.boundsMm.maxX).toBeCloseTo(25.4);
    expect(physical.boundsMm.minY).toBeCloseTo(-10);
  });

  it("leaves the legacy chord import unchanged", () => {
    const legacy = fromSVG('<svg><path d="M0 0 A10 10 0 0 1 10 10"/></svg>', { preserveCurves: true });
    expect(legacy.polys[0].segments).toEqual([{ kind: "line", to: { x: 10, y: -10 } }]);
  });
});
