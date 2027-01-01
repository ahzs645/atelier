// SPDX-License-Identifier: Apache-2.0
import { add, clamp, cross, dot, norm2, read, scale, sub, type Vec3 } from "./vector";

type Bounds = [number, number, number, number, number, number];
export interface Primitive {
  readonly ids: readonly number[];
  readonly bounds: Bounds;
}
type Node<T extends Primitive> = {
  readonly bounds: Bounds;
  readonly items?: readonly T[];
  readonly left?: Node<T>;
  readonly right?: Node<T>;
};
const containmentRays: readonly Vec3[] = [[1, 0.173, 0.419], [0.367, 1, 0.127], [0.269, 0.563, 1]];

export function boundsFor(positions: ArrayLike<number>, ids: readonly number[]): Bounds {
  const box: Bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const id of ids) {
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[id * 3 + axis];
      box[axis] = Math.min(box[axis], value);
      box[axis + 3] = Math.max(box[axis + 3], value);
    }
  }
  return box;
}

export function boxDistanceSquared(a: Bounds, b: Bounds): number {
  const dx = a[0] > b[3] ? a[0] - b[3] : b[0] > a[3] ? b[0] - a[3] : 0;
  const dy = a[1] > b[4] ? a[1] - b[4] : b[1] > a[4] ? b[1] - a[4] : 0;
  const dz = a[2] > b[5] ? a[2] - b[5] : b[2] > a[5] ? b[2] - a[5] : 0;
  return dx * dx + dy * dy + dz * dz;
}

export function buildContactTree<T extends Primitive>(items: T[]): Node<T> | null {
  if (!items.length) return null;
  const bounds: Bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const item of items) for (let axis = 0; axis < 3; axis++) {
    bounds[axis] = Math.min(bounds[axis], item.bounds[axis]);
    bounds[axis + 3] = Math.max(bounds[axis + 3], item.bounds[axis + 3]);
  }
  if (items.length <= 8) return { bounds, items };
  const extent = [bounds[3] - bounds[0], bounds[4] - bounds[1], bounds[5] - bounds[2]];
  const axis = extent.indexOf(Math.max(...extent));
  items.sort((a, b) => a.bounds[axis] + a.bounds[axis + 3] - b.bounds[axis] - b.bounds[axis + 3]);
  const middle = Math.floor(items.length / 2);
  return { bounds, left: buildContactTree(items.slice(0, middle))!, right: buildContactTree(items.slice(middle))! };
}

export function visitNearby<T extends Primitive>(
  tree: Node<T> | null, bounds: Bounds, radiusSquared: number, callback: (primitive: T) => void,
): void {
  if (!tree || boxDistanceSquared(tree.bounds, bounds) > radiusSquared) return;
  if (tree.items) {
    for (const item of tree.items) if (boxDistanceSquared(item.bounds, bounds) <= radiusSquared) callback(item);
  } else {
    visitNearby(tree.left!, bounds, radiusSquared, callback);
    visitNearby(tree.right!, bounds, radiusSquared, callback);
  }
}

export interface ClosestFeature {
  separation: Vec3;
  weights: readonly number[];
}

export function vertexTriangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3): ClosestFeature {
  const u = sub(b, a), v = sub(c, a);
  const AP = sub(p, a), BP = sub(p, b), CP = sub(p, c);
  const d1 = dot(u, AP), d2 = dot(v, AP);
  const d3 = dot(u, BP), d4 = dot(v, BP);
  const d5 = dot(u, CP), d6 = dot(v, CP);
  const vc = d1 * d4 - d3 * d2;
  const vb = d5 * d2 - d1 * d6;
  const va = d3 * d6 - d5 * d4;
  const result = (s: number, t: number): ClosestFeature => ({
    separation: sub(AP, add(scale(u, s), scale(v, t))),
    weights: [1, s + t - 1, -s, -t],
  });
  if (d1 <= 0 && d2 <= 0) return result(0, 0);
  if (d3 >= 0 && d4 <= d3) return result(1, 0);
  if (d6 >= 0 && d5 <= d6) return result(0, 1);
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return result(d1 / (d1 - d3), 0);
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return result(0, d2 / (d2 - d6));
  if (va <= 0 && d4 >= d3 && d5 >= d6) {
    const t = (d4 - d3) / (d4 - d3 + d5 - d6);
    return result(1 - t, t);
  }
  return result(vb / (va + vb + vc), vc / (va + vb + vc));
}

// Below this squared sine, subtracting the two Gram products loses
// more than half of the available precision.
const nearParallel = Math.sqrt(Number.EPSILON);

export function edgeEdge(a: Vec3, b: Vec3, c: Vec3, d: Vec3): ClosestFeature {
  const u = sub(b, a), v = sub(d, c), w = sub(a, c);
  const uu = norm2(u), vv = norm2(v), uv = dot(u, v), wu = dot(w, u), wv = dot(w, v);
  if (uu <= 1e-20 || vv <= 1e-20) throw new Error("Degenerate contact edge.");
  const product = uu * vv, denominator = product - uv * uv;
  let s: number;
  if (denominator > nearParallel * product) {
    s = clamp((uv * wv - wu * vv) / denominator, 0, 1);
  } else {
    // Equivalent cross products preserve shallow interior crossings.
    // Exactly parallel edges keep the original first-endpoint tie break.
    const axis = cross(u, v), squared = norm2(axis);
    s = squared > 0 ? clamp(dot(cross(v, w), axis) / squared, 0, 1) : 0;
  }
  const t = clamp((uv * s + wv) / vv, 0, 1);
  s = clamp((uv * t - wu) / uu, 0, 1);
  return {
    separation: add(w, sub(scale(u, s), scale(v, t))),
    weights: [1 - s, s, t - 1, -t],
  };
}

export function closestFeature(positions: ArrayLike<number>, ids: readonly number[], kind: "vt" | "ee") {
  const a = read(positions, ids[0]), b = read(positions, ids[1]);
  const c = read(positions, ids[2]), d = read(positions, ids[3]);
  return kind === "vt" ? vertexTriangle(a, b, c, d) : edgeEdge(a, b, c, d);
}

function lineTriangle(origin: Vec3, direction: Vec3, p: Vec3, q: Vec3, r: Vec3, tolerance = 0) {
  const e1 = sub(q, p), e2 = sub(r, p);
  const h = cross(direction, e2), determinant = dot(e1, h);
  if (Math.abs(determinant) <= 1e-12 * Math.sqrt(norm2(direction) * norm2(e1) * norm2(e2))) return;
  const delta = sub(origin, p);
  const u = dot(delta, h) / determinant;
  if (u < -tolerance || u > 1 + tolerance) return;
  const s = cross(delta, e1), v = dot(direction, s) / determinant;
  if (v < -tolerance || u + v > 1 + tolerance) return;
  return { t: dot(e2, s) / determinant, u, v };
}

export function edgeCrossesTriangle(positions: ArrayLike<number>, edge: readonly number[], face: readonly number[]): boolean {
  const a = read(positions, edge[0]), b = read(positions, edge[1]);
  const p = read(positions, face[0]), q = read(positions, face[1]), r = read(positions, face[2]);
  const hit = lineTriangle(a, sub(b, a), p, q, r);
  return hit !== undefined && hit.t > 0 && hit.t < 1;
}

function insideClosedBody(positions: ArrayLike<number>, point: Vec3, tree: Node<Primitive>): boolean {
  const tolerance = 1e-10;
  for (const direction of containmentRays) {
    let crossings = 0;
    let edgeHit = false;
    const visit = (node: Node<Primitive>): void => {
      const [x0, y0, z0, x1, y1, z1] = node.bounds;
      const enter = Math.max(0, (x0 - point[0]) / direction[0], (y0 - point[1]) / direction[1], (z0 - point[2]) / direction[2]);
      const exit = Math.min((x1 - point[0]) / direction[0], (y1 - point[1]) / direction[1], (z1 - point[2]) / direction[2]);
      if (edgeHit || exit < enter) return;
      if (node.items) {
        for (const face of node.items) {
          const [a, b, c] = face.ids.map(id => read(positions, id));
          const hit = lineTriangle(point, direction, a, b, c, tolerance);
          if (!hit || hit.t <= 0) continue;
          // A ray through a shared edge has ambiguous intersection multiplicity.
          if (Math.min(hit.u, hit.v, 1 - hit.u - hit.v) <= tolerance) {
            edgeHit = true;
            return;
          }
          crossings++;
        }
      } else {
        visit(node.left!);
        visit(node.right!);
      }
    };
    visit(tree);
    if (!edgeHit) return crossings % 2 === 1;
  }
  throw new Error("Could not classify a cloth vertex against the closed collider.");
}

export function closestBodyPoint(
  positions: ArrayLike<number>, point: Vec3, tree: Node<Primitive>, closed: boolean,
): { point: Vec3; normal: Vec3; clearance: number } {
  const target: Bounds = [...point, ...point];
  let distance = Infinity;
  let hit: { point: Vec3; normal: Vec3; clearance: number } | undefined;
  const visit = (node: Node<Primitive>): void => {
    if (boxDistanceSquared(node.bounds, target) > distance) return;
    if (node.items) {
      for (const face of node.items) {
        if (boxDistanceSquared(face.bounds, target) > distance) continue;
        const [a, b, c] = face.ids.map(id => read(positions, id));
        const { separation } = vertexTriangle(point, a, b, c);
        const squared = norm2(separation);
        if (squared >= distance) continue;
        const outward = cross(sub(b, a), sub(c, a));
        const normal = scale(outward, 1 / Math.sqrt(norm2(outward)));
        hit = { point: sub(point, separation), normal, clearance: dot(separation, normal) };
        distance = squared;
      }
      return;
    }
    const left = node.left!, right = node.right!;
    const first = boxDistanceSquared(left.bounds, target) <= boxDistanceSquared(right.bounds, target);
    visit(first ? left : right);
    visit(first ? right : left);
  };
  visit(tree);
  if (!hit) throw new Error("No finite collider triangle was found.");
  if (!closed || distance <= 1e-14) return hit;
  // A nearest face alone cannot classify the side at shared edges and vertices.
  const interior = boxDistanceSquared(tree.bounds, target) === 0 && insideClosedBody(positions, point, tree);
  const clearance = (interior ? -1 : 1) * Math.sqrt(distance);
  return { point: hit.point, normal: scale(sub(point, hit.point), 1 / clearance), clearance };
}
