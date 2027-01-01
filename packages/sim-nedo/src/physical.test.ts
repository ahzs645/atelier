import { describe, expect, it } from "vitest";
import { nedoReferenceContact, nedoReferenceMaterial, prepareDeformableSurface } from "@atelier/sim/surface";
import { prepareSurfacePotential } from "./physical";
import { prepareBrowserContact } from "./contact";
import { edgeEdge } from "./contact-geometry";
import type { Vec3 } from "./vector";

const quad = [0, 0, 0, .12, 0, 0, .12, .12, 0, 0, .12, 0];
const faces = [0, 1, 2, 0, 2, 3];

function preparePair(offsetM = .008, seam = true) {
  const second = quad.map((value, index) => value + (index % 3 === 2 ? offsetM : 0));
  return prepareDeformableSurface({
    positionsM: [...quad, ...second], restPositionsM: [...quad, ...quad],
    triangles: [...faces, ...faces.map(vertex => vertex + 4)],
    materials: [nedoReferenceMaterial("test")],
    seams: seam ? [{
      id: "seam:0", sourceId: "seam", order: 0, active: true,
      a: { vertices: [0], weights: [1] }, b: { vertices: [4, 5], weights: [.75, .25] },
      restGapM: 0, stiffnessNPerM: 50,
    }] : [],
    collision: nedoReferenceContact(),
    provenance: { application: "test", documentRevision: "pair",
      pieces: [{ id: "a", start: 0, count: 4 }, { id: "b", start: 4, count: 4 }] },
  });
}

describe("stock surface energy", () => {
  it("matches finite differences through stretch, bend, inertia, gravity and a vertex-to-edge stitch", () => {
    const surface = preparePair();
    const physical = prepareSurfacePotential(surface);
    const inertial = surface.positionsM;
    const x = inertial.map((value, i) => value + 0.005 * Math.sin(i));
    const { gradientN, energyJ } = physical.evaluate(x, inertial, .01, 9.81);
    expect(energyJ.bending).toBeGreaterThan(0);
    expect(energyJ.stitch).toBeGreaterThan(0);
    const value = () => Object.values(physical.evaluate(x, inertial, .01, 9.81).energyJ).reduce((a, b) => a + b, 0);
    const h = 1e-6;
    for (let i = 0; i < x.length; i++) {
      const before = x[i];
      x[i] = before + h;
      const positive = value();
      x[i] = before - h;
      const negative = value();
      x[i] = before;
      expect((positive - negative) / (2 * h)).toBeCloseTo(gradientN[i], 7);
    }
  });

  it("has zero elastic energy at rest and under a rigid transform", () => {
    const surface = preparePair(.008, false);
    const physical = prepareSurfacePotential(surface);
    const x = surface.positionsM.flatMap((value, index, values) => index % 3 === 0 ?
      [-values[index + 1] + .15, value + .2, values[index + 2] - .12] : []);
    const { energyJ, gradientN } = physical.evaluate(x, x, .01, 0);
    expect(Math.max(energyJ.stretching, energyJ.bending)).toBeCloseTo(0, 12);
    expect(Math.max(...gradientN.map(Math.abs))).toBeLessThan(1e-12);
  });
});

describe("browser contact", () => {
  it("uses the closed collider surface to sign distances near edges and in the interior", () => {
    // An acute triangular prism has an incident face whose plane classifies the
    // exterior corner sample as interior even though the nearest feature is its edge.
    const collider = {
      positionsM: [0, 0, -1, 1, -.1, -1, 1, .1, -1, 0, 0, 1, 1, -.1, 1, 1, .1, 1],
      triangles: [0, 2, 1, 3, 4, 5, 0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4, 2, 0, 3, 2, 3, 5],
    };
    const pair = preparePair(.01, false);
    const surface = prepareDeformableSurface({ ...pair, collision: { ...pair.collision, collider } });
    const { faces, edges } = prepareSurfacePotential(surface);
    const contact = prepareBrowserContact(surface, faces, edges);
    const points = Float32Array.from(surface.positionsM);
    points.set([-.0001, .0005, 0, .6, -.09, 0, .4, 0, 0]);
    const [edge, outside, inside] = contact.bodyPlanes(points);
    expect(edge.clearance).toBeCloseTo(Math.hypot(.0001, .0005), 8);
    expect(edge.normal[0]).toBeCloseTo(-.0001 / edge.clearance, 6);
    expect(outside.clearance).toBeGreaterThan(0);
    expect(inside.clearance).toBeLessThan(0);
  });

  it("fails closed for an intersecting seed and for an exhausted pair capacity", () => {
    const intersecting = preparePair(0, false);
    const { faces, edges } = prepareSurfacePotential(intersecting);
    const contact = prepareBrowserContact(intersecting, faces, edges);
    expect(() => contact.checkInitial(Float32Array.from(intersecting.positionsM))).toThrow(/touching|intersects/);
    const separate = preparePair(.001, false);
    const limited = prepareBrowserContact(separate, faces, edges, 1);
    expect(() => limited.detect(Float32Array.from(separate.positionsM))).toThrow(/capacity/);
  });

  it("preserves one-ring contacts, including neighbours inserted on an interpolated seam", () => {
    // Both sheets fit inside the query radius. Only topology can exclude a pair.
    const pair = preparePair();
    const small = prepareDeformableSurface({
      ...pair,
      positionsM: pair.positionsM.map(value => value / 20),
      restPositionsM: pair.restPositionsM.map(value => value / 20),
      collision: { ...pair.collision, filterRings: 1 },
    });
    const { faces, edges } = prepareSurfacePotential(small);
    const x = Float32Array.from(small.positionsM);
    const all = prepareBrowserContact(small, faces, edges).detect(x).pairs;
    // 16 opposite-sheet and four same-sheet vertex/triangle pairs. The
    // two sets of five edges also give 25 cross-sheet and four internal pairs.
    expect(all.filter(pair => pair.kind === "vt")).toHaveLength(20);
    expect(all.filter(pair => pair.kind === "ee")).toHaveLength(29);
    expect(all.some(pair => pair.seamNeighbor && pair.kind === "vt" &&
      pair.ids[0] === 0 && pair.ids.includes(4) && pair.ids.includes(5))).toBe(true);
    expect(all.some(pair => pair.seamNeighbor && pair.kind === "ee")).toBe(true);
    const reference = prepareBrowserContact(small, faces, edges, 250_000, true);
    expect(reference.detect(x).pairs).toEqual(all.filter(pair => !pair.seamNeighbor));
    const two = prepareBrowserContact({ ...small, collision: { ...small.collision, filterRings: 2 } }, faces, edges);
    expect(two.detect(x).pairs).toEqual(all.filter(pair =>
      pair.ids.some(id => id < 4) && pair.ids.some(id => id >= 4),
    ).map(({ ids, distanceM }) => expect.objectContaining({ ids, distanceM })));
  });

  it("recomputes the moving corners of a reused input buffer without changing an earlier snapshot", () => {
    const surface = preparePair(.006, false);
    const { faces, edges } = prepareSurfacePotential(surface);
    const contact = prepareBrowserContact(surface, faces, edges);
    const x = Float32Array.from(surface.positionsM);
    const first = contact.detect(x);
    expect(first.pairs.length).toBeGreaterThan(0);
    const original = structuredClone(first);
    const idle = contact.project(first, x, x);
    expect(idle.snapshot).toBe(first);
    expect(idle.positions).toEqual(x);

    for (let i = 14; i < x.length; i += 3) x[i] += .1;
    expect(contact.detect(x).pairs).toHaveLength(0);
    expect(first).toEqual(original);
    const target = first.positions.slice();
    target[14] = -.006;
    const result = contact.project(first, first.positions, target);
    expect(result.positions[14]).toBeGreaterThan(0);
    expect(result.positions[14]).toBeLessThan(first.positions[14]);
    expect(first).toEqual(original);
  });

  it.each([6e-7, 1.0002e-6])("locates a shallow crossing with slope %s in either edge order", slope => {
    // The intersection lies three eighths along each segment. The two
    // slopes put the old squared-sine test on opposite sides of 1e-12.
    const a: Vec3 = [0, 0, 0], b: Vec3 = [1, 0, 0];
    const c: Vec3 = [0, -.375 * slope, 0], d: Vec3 = [1, .625 * slope, 0];
    for (const hit of [edgeEdge(a, b, c, d), edgeEdge(c, d, a, b)]) {
      expect(Math.hypot(...hit.separation)).toBeLessThan(1e-14);
      expect(hit.weights[1]).toBeCloseTo(.375, 12);
      expect(-hit.weights[3]).toBeCloseTo(.375, 12);
    }
    expect(edgeEdge(d, c, b, a).weights[1]).toBeCloseTo(.625, 12);
  });

  it("keeps the first endpoint for an exactly parallel tie", () => {
    const hit = edgeEdge([0, 0, 0], [1, 0, 0], [-.25, .001, 0], [.75, .001, 0]);
    expect(hit.weights).toEqual([1, 0, -.75, -.25]);
    expect(hit.separation).toEqual([0, -.001, 0]);
  });

  it("checks the initial gap of nearly parallel edges at their interiors", () => {
    const check = (z: number) => {
      // Each 3 m triangle is just 0.1 μm wide. Their projected long edges
      // meet at the origin even though the endpoints clear the cutoff.
      const positionsM = [
        -1.5, 0, 0, 1.5, 0, 0, -1.5, -.1e-6, 0,
        -1.5, -1.4e-6, z, 1.5, 1.4e-6, z, -1.5, -1.5e-6, z,
      ];
      const surface = prepareDeformableSurface({
        positionsM, restPositionsM: positionsM, triangles: [0, 1, 2, 3, 4, 5],
        materials: [nedoReferenceMaterial("test")], seams: [], collision: nedoReferenceContact(),
        provenance: { application: "test", documentRevision: "crossing",
          pieces: [{ id: "a", start: 0, count: 3 }, { id: "b", start: 3, count: 3 }] },
      });
      const { faces, edges } = prepareSurfacePotential(surface);
      const contact = prepareBrowserContact(surface, faces, edges);
      contact.checkInitial(Float32Array.from(positionsM));
    };
    expect(() => check(0)).toThrow(/touching/);
    // Nearest FP32 values on either side of the one-micrometre cutoff.
    expect(() => check(1e-6)).toThrow(/touching/);
    expect(() => check(1.0000001e-6)).not.toThrow();
  });

  it("truncates a fast through-surface proposal in a near-parallel layer pair", () => {
    const surface = preparePair(.006, false);
    const { faces, edges } = prepareSurfacePotential(surface);
    const contact = prepareBrowserContact(surface, faces, edges);
    const initial = Float32Array.from(surface.positionsM);
    contact.checkInitial(initial);
    const target = Float32Array.from(initial, (value, i) => i >= 12 && i % 3 === 2 ? -.006 : value);
    const { positions } = contact.project(contact.detect(initial), initial, target);
    expect(positions[14]).toBeGreaterThan(0);
    expect(positions[14]).toBeLessThan(initial[14]);
    expect(Math.min(...positions.filter((_, i) => i >= 12 && i % 3 === 2))).toBeGreaterThan(0);
  });
});
