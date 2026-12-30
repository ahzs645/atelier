// SPDX-License-Identifier: Apache-2.0
// Division-plane truncation adapts NeDO's Newton-derived DAT code (see ../NOTICE).
import type { PreparedDeformableSurface, SurfaceSeam } from "@atelier/sim/surface";
import { disjointGroups } from "./components";
import {
  boundsFor, buildContactTree, closestBodyPoint, closestFeature, edgeCrossesTriangle, visitNearby,
} from "./contact-geometry";
import { meshTopology, type Edge, type PhysicalPotential, type Triangle } from "./physical";
import { add, addTo, clamp, cross, dot, length, norm2, read, scale, sub, type Vec3 } from "./vector";

interface Pair {
  readonly kind: "vt" | "ee";
  readonly ids: readonly number[];
  readonly body: boolean;
  readonly seamNeighbor: boolean;
  /** Distance between the two features when the pair was found. */
  readonly distanceM: number;
}

interface ContactSnapshot {
  readonly positions: Float32Array;
  readonly pairs: readonly Pair[];
}

const DAT_GAMMA = 0.85;
const SEPARATION_EPS = 1e-6;
// A dividing plane may sit at 5% of the gap, so a pair can need 1 / 0.95 of the motion.
const PLANE_MARGIN = 0.94;
const roundingEps = (extent: number) => Math.max(SEPARATION_EPS, 4 * 1.1920929e-7 * Math.max(1, extent));

function exclusions(count: number, edges: readonly Edge[], seams: readonly SurfaceSeam[], rings: number) {
  const { find: group, join } = disjointGroups(count);
  const zeroSeams = seams.filter(seam => seam.active && seam.restGapM === 0);
  for (const { a, b } of zeroSeams) {
    if (a.vertices.length === 1 && b.vertices.length === 1) join(a.vertices[0], b.vertices[0]);
  }
  const edgeKey = (a: number, b: number) => a < b ? `${a},${b}` : `${b},${a}`;
  const virtual = new Map<string, Set<number>>();
  for (const seam of zeroSeams) {
    const [a, b] = seam.a.vertices.length === 1 ? [seam.a, seam.b] : [seam.b, seam.a];
    if (a.vertices.length !== 1 || b.vertices.length !== 2) continue;
    const key = edgeKey(group(b.vertices[0]), group(b.vertices[1]));
    const inserted = virtual.get(key) ?? new Set<number>();
    inserted.add(group(a.vertices[0]));
    virtual.set(key, inserted);
  }
  const elementGroups = (ids: readonly number[]) => {
    const groups = new Set(ids.map(group));
    if (ids.length < 2 || !virtual.size) return groups;
    for (let i = 0; i < ids.length; i++) {
      const key = edgeKey(group(ids[i]), group(ids[(i + 1) % ids.length]));
      for (const vertex of virtual.get(key) ?? []) groups.add(vertex);
    }
    return groups;
  };
  const neighbors = Array.from({ length: count }, (_, id) => new Set([group(id)]));
  for (const edge of edges) {
    const groups = elementGroups(edge);
    for (const a of groups) for (const b of groups) neighbors[a].add(b);
  }
  let near = Array.from({ length: count }, (_, id) => new Set([group(id)]));
  for (let distance = 1; distance < rings; distance++) {
    near = near.map(ids => {
      const expanded = new Set(ids);
      for (const id of ids) for (const neighbor of neighbors[id]) expanded.add(neighbor);
      return expanded;
    });
  }
  return { group, elementGroups, near };
}

export function prepareBrowserContact(
  surface: PreparedDeformableSurface,
  clothFaces: Triangle[], clothEdges: Edge[], maxPairs = 250_000, referenceSeamExclusions = false,
) {
  if (!Number.isSafeInteger(maxPairs) || maxPairs <= 0) throw new Error("Invalid NeDO contact pair capacity.");
  const count = surface.pinMask.length;
  const collision = surface.collision;
  const collider = collision.collider;
  if (collider?.nextPosesM?.length) throw new Error("The browser prototype requires a static collider.");
  const bodyPositions = collider?.positionsM ?? [];
  const { faces: bodyFaces, edges: bodyEdges, hinges: bodyHinges } = meshTopology(collider?.triangles.map(i => i + count) ?? []);
  const closedBody = bodyEdges.length === bodyHinges.length;
  const vertexCount = count + bodyPositions.length / 3;
  const combined = (positions: ArrayLike<number>) => {
    const result = new Float64Array(vertexCount * 3);
    result.set(positions);
    result.set(bodyPositions, count * 3);
    return result;
  };
  const initialGeometry = combined(surface.positionsM);
  const primitives = <T extends readonly number[]>(items: T[], positions: ArrayLike<number>) =>
    items.map((ids, index) => ({ ids, index, bounds: boundsFor(positions, ids) }));
  const bodyTree = buildContactTree(primitives(bodyFaces, initialGeometry));
  const staticEdges = primitives(bodyEdges, initialGeometry);
  const staticEdgeTree = buildContactTree(staticEdges.slice());
  const bodyVertices = [...new Set(bodyFaces.flat())].map(id => ({ id, bounds: boundsFor(initialGeometry, [id]) }));
  const radius = collision.queryRadiusM;
  const maxThickness = surface.localThicknessM?.reduce((max, value) => Math.max(max, value), 0) ?? 0;
  const motionBudget = Math.min(DAT_GAMMA * radius / 2,
    (radius - Math.max(collision.selfRadiusM, collision.bodyRadiusM, maxThickness)) * 0.499);
  if (motionBudget <= 0) throw new Error("The NeDO query radius must exceed the maximum separation.");
  const meshFilter = exclusions(count, clothEdges, [], collision.filterRings);
  const seamFilter = surface.seams.some(seam => seam.active && seam.restGapM === 0) ?
    exclusions(count, clothEdges, surface.seams, collision.filterRings) : meshFilter;
  const meshEdges = clothEdges.map(meshFilter.elementGroups), meshFaces = clothFaces.map(meshFilter.elementGroups);
  const seamEdges = clothEdges.map(seamFilter.elementGroups), seamFaces = clothFaces.map(seamFilter.elementGroups);
  const nearVertex = (vertex: number, related: Set<number>, filter: ReturnType<typeof exclusions>) =>
    [...related].some(id => filter.near[vertex].has(id));
  const nearEdges = (a: Set<number>, b: Set<number>, filter: ReturnType<typeof exclusions>) =>
    [...a].some(id => nearVertex(id, b, filter));

  function detect(positions: Float32Array, cutoff = radius, initial = false): ContactSnapshot {
    const geometry = combined(positions);
    const faceTree = buildContactTree(primitives(clothFaces, geometry));
    const edges = primitives(clothEdges, geometry);
    const edgeTree = buildContactTree(edges.slice());
    const cutoff2 = cutoff * cutoff;
    const pairs: Pair[] = [];
    const store = (kind: Pair["kind"], ids: number[], body: boolean, seamNeighbor: boolean) => {
      if (seamNeighbor && referenceSeamExclusions) return;
      const distance = norm2(closestFeature(geometry, ids, kind).separation);
      if (!Number.isFinite(distance)) throw new Error("Non-finite NeDO contact distance.");
      if (distance > cutoff2) return;
      if (pairs.length >= maxPairs) throw new Error(`NeDO contact capacity exceeded (${maxPairs} pairs).`);
      pairs.push({ ids, kind, body, seamNeighbor, distanceM: Math.sqrt(distance) });
    };
    for (let vertex = 0; vertex < count; vertex++) {
      const bounds = boundsFor(geometry, [vertex]);
      visitNearby(faceTree, bounds, cutoff2, ({ ids, index }) => {
        if (ids.includes(vertex) || (!initial && nearVertex(vertex, meshFaces[index], meshFilter))) return;
        const seamNeighbor = !initial && seamFilter !== meshFilter && nearVertex(vertex, seamFaces[index], seamFilter);
        store("vt", [vertex, ...ids], false, seamNeighbor);
      });
      visitNearby(bodyTree, bounds, cutoff2, ({ ids }) => store("vt", [vertex, ...ids], true, false));
    }
    for (const { id, bounds } of bodyVertices) {
      visitNearby(faceTree, bounds, cutoff2, ({ ids }) => store("vt", [id, ...ids], true, false));
    }
    const checkCrossing = (edge: readonly number[], face: readonly number[]) => {
      if (!edge.some(id => face.includes(id)) && edgeCrossesTriangle(geometry, edge, face)) {
        throw new Error("The initial surface intersects another triangle.");
      }
    };
    for (const { ids, index, bounds } of edges) {
      visitNearby(edgeTree, bounds, cutoff2, other => {
        if (other.index <= index || ids.some(id => other.ids.includes(id)) ||
            (!initial && nearEdges(meshEdges[index], meshEdges[other.index], meshFilter))) return;
        const seamNeighbor = !initial && seamFilter !== meshFilter &&
          nearEdges(seamEdges[index], seamEdges[other.index], seamFilter);
        store("ee", [...ids, ...other.ids], false, seamNeighbor);
      });
      visitNearby(staticEdgeTree, bounds, cutoff2, other => store("ee", [...ids, ...other.ids], true, false));
      if (initial) {
        visitNearby(faceTree, bounds, cutoff2, face => checkCrossing(ids, face.ids));
        visitNearby(bodyTree, bounds, cutoff2, face => checkCrossing(ids, face.ids));
      }
    }
    if (initial) {
      for (const { ids, bounds } of staticEdges) {
        visitNearby(faceTree, bounds, cutoff2, face => checkCrossing(ids, face.ids));
      }
    }
    return { positions: positions.slice(), pairs };
  }

  function checkInitial(positions: Float32Array): void {
    if (detect(positions, SEPARATION_EPS, true).pairs.length) throw new Error("The initial surface has touching non-incident features.");
    const clearance = minBodyClearance(positions);
    if (clearance !== null && clearance < -SEPARATION_EPS) throw new Error("The initial surface is inside the collider.");
  }

  function bodyPlanes(positions: Float32Array) {
    if (!bodyTree) return [];
    const geometry = combined(positions);
    return Array.from({ length: count }, (_, vertex) => closestBodyPoint(geometry, read(positions, vertex), bodyTree, closedBody));
  }

  function minBodyClearance(positions: Float32Array): number | null {
    const planes = bodyPlanes(positions);
    return planes.length ? planes.reduce((min, hit) => Math.min(min, hit.clearance), Infinity) : null;
  }

  /** Two features can each have moved this far since the snapshot, so a pair can be nearer by twice as much. */
  function maxDrift(snapshot: ContactSnapshot, positions: Float32Array): number {
    let squared = 0;
    for (let id = 0; id < count; id++) {
      squared = Math.max(squared, norm2(sub(read(positions, id), read(snapshot.positions, id))));
    }
    return Math.sqrt(squared);
  }

  function project(snapshot: ContactSnapshot, current: Float32Array, proposal: Float32Array) {
    if (!proposal.every(Number.isFinite)) throw new Error("NeDO produced a non-finite proposal.");
    const geometry = combined(current);
    const delta = new Float64Array(geometry.length);
    for (let i = 0; i < current.length; i++) delta[i] = proposal[i] - current[i];
    const fractions = new Float64Array(count).fill(1);
    let step2 = 0, extent = 0;
    for (let id = 0; id < count; id++) step2 = Math.max(step2, norm2(read(delta, id)));
    for (const value of geometry) extent = Math.max(extent, Math.abs(value));
    // Farther pairs cannot meet during this move.
    const reach = 2 * maxDrift(snapshot, current) + (2 * Math.sqrt(step2) + 24 * roundingEps(extent)) / PLANE_MARGIN;
    for (const pair of snapshot.pairs) {
      if (pair.distanceM > reach) continue;
      const motions = pair.ids.map(id => read(delta, id));
      if (motions.every(value => norm2(value) === 0)) continue;
      truncatePair(geometry, pair, motions, fractions);
    }

    let refresh = false;
    const result = new Float32Array(current.length);
    for (let id = 0; id < count; id++) {
      const before = read(current, id);
      const reference = read(snapshot.positions, id);
      const offset = sub(before, reference);
      const movement = scale(read(delta, id), fractions[id]);
      const aa = norm2(movement);
      let t = 1;
      if (aa > 0 && length(add(offset, movement)) > motionBudget) {
        const b = 2 * dot(offset, movement), c = norm2(offset) - motionBudget * motionBudget;
        const root = Math.sqrt(Math.max(0, b * b - 4 * aa * c));
        t = clamp(b >= 0 ? -2 * c / Math.max(b + root, 1e-30) : (-b + root) / (2 * aa), 0, 1);
      }
      const accepted = add(before, scale(movement, t));
      result.set(accepted, id * 3);
      if (t < 1 || length(sub(read(result, id), reference)) >= motionBudget * (1 - 1e-6)) refresh = true;
    }
    return { positions: result, snapshot: refresh ? detect(result) : snapshot };
  }

  function evaluate(
    potential: PhysicalPotential, snapshot: ContactSnapshot, positions: Float32Array, previous: Float32Array,
    planes: ReturnType<typeof bodyPlanes>, friction: number, dt: number,
  ) {
    const energyJ = { ...potential.energyJ, body_contact: 0, body_friction: 0, cloth_contact: 0, cloth_friction: 0 };
    for (const [id, plane] of planes.entries()) {
      const x = read(positions, id);
      const gap = dot(sub(x, plane.point), plane.normal);
      const contact = contactGradient(gap, plane.normal, sub(x, read(previous, id)), collision.bodyRadiusM, collision.bodyStiffnessNPerM, friction, dt);
      energyJ.body_contact += contact.energy;
      energyJ.body_friction += contact.work;
      addTo(potential.gradientN, id, contact.gradient);
    }
    const reach = 2 * maxDrift(snapshot, positions) + Math.max(collision.selfRadiusM, maxThickness);
    for (const pair of snapshot.pairs) {
      // Let the stitch close without self repulsion while keeping divider planes
      // between the actual panel triangles.
      if (pair.body || pair.seamNeighbor || pair.distanceM > reach) continue;
      const feature = closestFeature(positions, pair.ids, pair.kind);
      const gap = length(feature.separation);
      const thickness = surface.localThicknessM;
      const separation = thickness ? pair.ids.reduce((sum, id, index) =>
        sum + 0.5 * thickness[id] * Math.abs(feature.weights[index]), 0) : collision.selfRadiusM;
      if (gap >= separation) continue;
      if (gap === 0) throw new Error("A non-incident cloth contact has zero separation.");
      const slip = pair.ids.reduce<Vec3>((sum, id, i) =>
        add(sum, scale(sub(read(positions, id), read(previous, id)), feature.weights[i])), [0, 0, 0]);
      const contact = contactGradient(gap, scale(feature.separation, 1 / gap), slip,
        separation, collision.selfStiffnessNPerM, friction, dt);
      energyJ.cloth_contact += contact.energy;
      energyJ.cloth_friction += contact.work;
      pair.ids.forEach((id, index) => addTo(potential.gradientN, id, contact.gradient, feature.weights[index]));
    }
    return { energyJ, gradientN: potential.gradientN };
  }

  // Dividing planes at a sewn seam stand still in space and hold the sewn vertices there.
  const dividesSeams = seamFilter !== meshFilter && !referenceSeamExclusions;
  return { motionBudgetM: motionBudget, dividesSeams, detect, checkInitial, project, bodyPlanes, minBodyClearance, evaluate };
}

function truncatePair(geometry: Float64Array, pair: Pair, motion: Vec3[], fractions: Float64Array): void {
  const points = pair.ids.map(id => read(geometry, id));
  const split = pair.kind === "vt" ? 1 : 2;
  const eps = roundingEps(Math.max(...points.flat().map(Math.abs)));
  // An axis separating the full swept bounds is a certificate for the whole
  // proposal. Reserve feature queries and divider planes for the near pairs.
  for (let axis = 0; axis < 3; axis++) {
    let minA = Infinity, minB = Infinity, maxA = -Infinity, maxB = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const start = points[i][axis], end = start + motion[i][axis];
      if (i < split) {
        minA = Math.min(minA, start, end);
        maxA = Math.max(maxA, start, end);
      } else {
        minB = Math.min(minB, start, end);
        maxB = Math.max(maxB, start, end);
      }
    }
    if (minA - maxB >= 2 * eps || minB - maxA >= 2 * eps) return;
  }
  const positive = points.slice(0, split), negative = points.slice(split);
  const origin = negative[0];
  const feature = closestFeature(geometry, pair.ids, pair.kind);
  const a = sub(points[1], points[0]), b = sub(points[3], points[2]);
  const faceNormal = cross(sub(points[2], points[1]), b);
  const axes = pair.kind === "vt" ? [feature.separation, faceNormal, cross(faceNormal, b),
    cross(faceNormal, sub(points[2], points[1])), cross(faceNormal, sub(points[3], points[1]))] :
    [feature.separation, cross(a, b)];
  let best: { gap: number; normal: Vec3; negativeSupport: number } | undefined;
  for (const axis of axes) {
    const magnitude = length(axis);
    if (magnitude <= 1e-12) continue;
    for (const sign of [1, -1]) {
      const normal = scale(axis, sign / magnitude);
      const negativeSupport = Math.max(...negative.map(point => dot(normal, sub(point, origin))));
      const gap = Math.min(...positive.map(point => dot(normal, sub(point, origin)))) - negativeSupport;
      if (gap > (best?.gap ?? 0)) best = { gap, normal, negativeSupport };
    }
    if (best && best.gap >= 2 * eps) break;
  }
  if (!best) throw new Error("NeDO could not separate a contact pair.");
  const { gap, normal, negativeSupport } = best;
  if (pair.seamNeighbor) {
    const sweptProjection = points.map((point, index) => {
      const start = dot(normal, sub(point, origin));
      const end = start + dot(normal, motion[index]);
      return index < split ? Math.min(start, end) : Math.max(start, end);
    });
    if (Math.min(...sweptProjection.slice(0, split)) - Math.max(...sweptProjection.slice(split)) >= 2 * eps) return;
  }
  const approachA = Math.max(0, ...motion.slice(0, split).map(delta => -dot(normal, delta)));
  const approachB = Math.max(0, ...motion.slice(split).map(delta => dot(normal, delta)));
  const minimumRatio = gap < 2 * eps ? 0.5 : Math.max(0.05, eps / gap);
  const ratio = approachA + approachB > 0 ? clamp(approachB / (approachA + approachB), minimumRatio, 1 - minimumRatio) : 0.5;
  const plane = negativeSupport + ratio * gap;
  for (const [corner, id] of pair.ids.entries()) {
    if (id >= fractions.length) continue;
    const sign = corner < split ? 1 : -1;
    const distance = sign * (dot(normal, sub(points[corner], origin)) - plane) - eps;
    const delta = sign * dot(normal, motion[corner]);
    if (delta >= 0 || distance + delta >= 0) continue;
    fractions[id] = Math.min(fractions[id], clamp(DAT_GAMMA * distance / -delta, 0, 1));
  }
}

function contactGradient(gap: number, normal: Vec3, slip: Vec3, radius: number, stiffness: number, friction: number, dt: number) {
  const depth = Math.max(radius - gap, 0);
  const load = stiffness * depth * depth / radius;
  const tangent = sub(slip, scale(normal, dot(slip, normal)));
  const distance = length(tangent);
  const epsilon = 0.01 * dt;
  const r = Math.min(distance / epsilon, 1);
  const frictionLoad = friction * load;
  const work = distance < epsilon ? frictionLoad * distance * r * (1 - r / 3) : frictionLoad * (distance - epsilon / 3);
  const derivative = frictionLoad * r * (2 - r);
  return {
    energy: load * depth / 3,
    work,
    gradient: add(scale(normal, -load), distance > 0 ? scale(tangent, derivative / distance) : [0, 0, 0]),
  };
}
