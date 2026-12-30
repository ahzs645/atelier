import { addTo, bandwidthOrder, emptyRows, principalStretches, SkylineCholesky, SurfaceMap } from "@atelier/geometry";
import type { Vec2 } from "@atelier/geometry";
import { countSheetCrossings } from "./sheetCrossings";

/** One flat sheet and the pose its solve starts from. */
export interface JoinSheet {
  /** Flat vertices, xy per vertex. */
  rest: ArrayLike<number>;
  triangles: ArrayLike<number>;
  /** Starting pose, xyz per vertex, in the unit of `rest`. */
  positions: ArrayLike<number>;
  /** Mesh edges that fold freely, such as those of a crease. */
  creases?: ReadonlyArray<readonly [number, number]>;
  /**
   * Side that faces out of the finished form: 1 the side the triangles' normals
   * point to, -1 the other, 0 neither. The form is blown out that way while its
   * seams close, so that it opens instead of crumpling.
   */
  outward?: number;
}

export interface JoinPoint {
  sheet: number;
  /** In the sheet's flat coordinates. */
  point: Vec2;
}

/** Points that end up on each other, in order along the seam. */
export type JoinSeam = ReadonlyArray<readonly [JoinPoint, JoinPoint]>;

export interface JoinSheetsInput {
  sheets: readonly JoinSheet[];
  seams: readonly JoinSeam[];
  /** Sheet thickness. Sets how much it resists bending against stretching. */
  thickness: number;
  /**
   * The start is already a joined form, such as the result on a coarser mesh: keep
   * it and only pull it tight. Otherwise sheets may start anywhere, flat included.
   */
  refine?: boolean;
  /** Upper bound on steps, and so on time. Default 600, or 300 to refine. */
  maxIterations?: number;
}

export interface SheetStretch {
  sheet: number;
  /** Flat centre of the triangle. */
  point: Vec2;
  /** Posed length over flat length: above 1 stretched, below 1 gathered. */
  ratio: number;
}

export interface JoinSheetsResult {
  /** Final pose of each sheet, xyz per vertex. */
  positions: Float64Array[];
  /** Widest opening left along each seam. */
  seamGaps: number[];
  /** Per sheet and triangle, posed over flat length in the two principal directions, larger first. */
  stretch: Float32Array[];
  mostStretched: SheetStretch | null;
  mostGathered: SheetStretch | null;
  /** Pairs of triangles that pass through each other away from any seam. */
  crossings: number;
  iterations: number;
  /** False when it stopped at the bound while still moving. */
  settled: boolean;
}

/**
 * Seams are shut from the start, by stretching whatever that takes, and the sheet
 * then eases back to its size with them shut. How hard they pull is over the sheet's
 * own stiffness. Pressure opens the form up while it is still loose.
 */
const STAGES = [
  { seam: 1, pressure: 1, bending: 20, share: 0.4 },
  { seam: 2, pressure: 0.3, bending: 6, share: 0.3 },
  { seam: 4, pressure: 0.05, bending: 2, share: 0.3 },
];
const REFINE_STAGES = [
  { seam: 0.5, pressure: 0.3, bending: 4, share: 0.4 },
  { seam: 4, pressure: 0.05, bending: 2, share: 0.6 },
];
/** Strain the first stage's pressure puts in a form as large as these sheets. */
const PRESSURE_STRAIN = 0.05;
const MEMORY = 8;

/**
 * Bend flat sheets until their seams meet, stretching them as little as that takes.
 *
 * Minimises as-rigid-as-possible stretching, bending resistance of a plate of this
 * thickness, and the opening of the seams, from a stiff, blown-up form to a slack one. The
 * quadratic part is factored once a stage and used as the metric of an L-BFGS
 * descent, so forms with sharp and wide curves settle in a few hundred steps. The
 * result depends only on the input. A seam that cannot close is left open, and one
 * that closes by stretching says so in `stretch`: judge both against the material.
 */
export function joinSheets(input: JoinSheetsInput): JoinSheetsResult {
  const { sheets, seams, thickness, refine = false, maxIterations = refine ? 300 : 600 } = input;
  const model = buildModel(sheets, seams);
  const x = Float64Array.from(sheets.flatMap((sheet) => Array.from(sheet.positions)));
  if (x.length !== model.vertexCount * 3) throw new Error("joinSheets: a pose must place every flat vertex");

  let iterations = 0;
  let settled = true;
  if (model.vertexCount > 0) {
    const size = Math.sqrt(model.area.reduce((sum, area) => sum + area, 0) / Math.max(1, sheets.length));
    for (const stage of refine ? REFINE_STAGES : STAGES) {
      const energy = createEnergy(model, {
        seam: stage.seam / model.spacing,
        bending: ((thickness * thickness) / 12) * stage.bending,
        pressure: (stage.pressure * PRESSURE_STRAIN) / size,
      }, [0, 1, 2].map((axis) => mean(x, axis)));
      const result = descend(energy, x, {
        steps: Math.ceil(maxIterations * stage.share),
        still: model.spacing * 2e-4,
        reach: size / 4,
      });
      iterations += result.steps;
      settled = result.still;
    }
  }

  const positions = sheets.map((_, index) =>
    x.slice(model.firstVertex[index] * 3, model.firstVertex[index + 1] * 3));
  const at = ({ vertices, weights }: Anchor) =>
    [0, 1, 2].map((axis) => vertices.reduce((sum, vertex, i) => sum + x[vertex * 3 + axis] * weights[i], 0));
  const seamGaps = model.seams.map((pairs) => pairs.reduce((widest, { a, b }) => {
    const [p, q] = [at(a), at(b)];
    return Math.max(widest, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
  }, 0));
  return {
    positions,
    seamGaps,
    ...measureStretch(model, sheets, x),
    crossings: countSheetCrossings({
      positions: x,
      triangles: model.triangles,
      joined: model.seams.map((pairs) => pairs.flatMap(({ a, b }) => [...a.vertices, ...b.vertices])),
    }),
    iterations,
    settled,
  };
}

interface Anchor { vertices: number[]; weights: number[] }
interface Hinge { vertices: [number, number, number, number]; weights: [number, number, number, number]; stiffness: number }

interface Model {
  vertexCount: number;
  firstVertex: number[];
  firstTriangle: number[];
  triangles: Uint32Array;
  /** Inverse of the flat edge matrix, row major, per triangle. */
  inverse: Float64Array;
  area: Float64Array;
  outward: Float64Array;
  hinges: Hinge[];
  seams: Array<Array<{ a: Anchor; b: Anchor; length: number }>>;
  order: Int32Array;
  /** For each vertex, the group of sheets joined to each other that it is in. */
  group: Uint32Array;
  spacing: number;
}

function buildModel(sheets: readonly JoinSheet[], seams: readonly JoinSeam[]): Model {
  const firstVertex = [0];
  const firstTriangle = [0];
  for (const { rest, triangles } of sheets) {
    firstVertex.push(firstVertex[firstVertex.length - 1] + rest.length / 2);
    firstTriangle.push(firstTriangle[firstTriangle.length - 1] + triangles.length / 3);
  }
  const vertexCount = firstVertex[sheets.length];
  const triangleCount = firstTriangle[sheets.length];
  const triangles = new Uint32Array(triangleCount * 3);
  const inverse = new Float64Array(triangleCount * 4);
  const area = new Float64Array(triangleCount);
  const outward = new Float64Array(triangleCount);
  const rest = new Float64Array(vertexCount * 2);
  const hinges: Hinge[] = [];
  let edgeLength = 0;
  let edgeCount = 0;

  sheets.forEach((sheet, index) => {
    const offset = firstVertex[index];
    rest.set(Array.from(sheet.rest), offset * 2);
    const free = new Set((sheet.creases ?? []).map(([a, b]) => pairKey(a + offset, b + offset)));
    const across = new Map<string, number>();
    for (let t = 0; t < sheet.triangles.length / 3; t += 1) {
      const triangle = firstTriangle[index] + t;
      const [a, b, c] = [0, 1, 2].map((corner) => sheet.triangles[t * 3 + corner] + offset);
      triangles.set([a, b, c], triangle * 3);
      const [ux, uy] = [rest[b * 2] - rest[a * 2], rest[b * 2 + 1] - rest[a * 2 + 1]];
      const [vx, vy] = [rest[c * 2] - rest[a * 2], rest[c * 2 + 1] - rest[a * 2 + 1]];
      const determinant = ux * vy - vx * uy;
      if (!(Math.abs(determinant) > 0)) throw new Error(`joinSheets: triangle ${t} of sheet ${index} has no area`);
      inverse.set([vy / determinant, -vx / determinant, -uy / determinant, ux / determinant], triangle * 4);
      area[triangle] = Math.abs(determinant) / 2;
      outward[triangle] = sheet.outward ?? 0;
      for (const [from, to, opposite] of [[a, b, c], [b, c, a], [c, a, b]]) {
        const key = pairKey(from, to);
        const other = across.get(key);
        edgeLength += Math.hypot(rest[from * 2] - rest[to * 2], rest[from * 2 + 1] - rest[to * 2 + 1]);
        edgeCount += 1;
        if (other === undefined) across.set(key, opposite);
        else if (!free.has(key)) hinges.push(flatHinge(rest, from, to, other, opposite));
      }
    }
  });
  const spacing = edgeCount > 0 ? edgeLength / edgeCount : 1;

  const maps = sheets.map((sheet) => new SurfaceMap({
    rest: sheet.rest, triangles: sheet.triangles, positions: new Float64Array((sheet.rest.length / 2) * 3),
  }));
  const anchor = ({ sheet, point }: JoinPoint): Anchor => {
    const found = maps[sheet]?.locate(point) ?? maps[sheet]?.locateNearest(point);
    if (!found) throw new Error(`joinSheets: a seam names sheet ${sheet}, which is not there`);
    return {
      vertices: [0, 1, 2].map((corner) => sheets[sheet].triangles[found.triangle * 3 + corner] + firstVertex[sheet]),
      weights: [...found.bary],
    };
  };
  const joined = seams.map((pairs) => pairs.map(([a, b], i) => {
    const reach = (step: number) => {
      const next = pairs[i + step];
      return next && next[0].sheet === a.sheet ? Math.hypot(next[0].point.x - a.point.x, next[0].point.y - a.point.y) / 2 : 0;
    };
    return { a: anchor(a), b: anchor(b), length: Math.max(reach(-1) + reach(1), spacing * 1e-3) };
  }));

  const neighbours = Array.from({ length: vertexCount }, () => new Set<number>());
  const couple = (vertices: readonly number[]) => {
    for (const a of vertices) for (const b of vertices) if (a !== b) neighbours[a].add(b);
  };
  for (let t = 0; t < triangles.length; t += 3) couple(triangles.subarray(t, t + 3) as unknown as number[]);
  for (const hinge of hinges) couple(hinge.vertices);
  for (const { a, b } of joined.flat()) couple([...a.vertices, ...b.vertices]);

  const group = new Uint32Array(vertexCount).fill(vertexCount);
  let groups = 0;
  for (let start = 0; start < vertexCount; start += 1) {
    if (group[start] !== vertexCount) continue;
    group[start] = groups;
    for (const queue = [start]; queue.length > 0; ) {
      for (const next of neighbours[queue.pop()!]) {
        if (group[next] !== vertexCount) continue;
        group[next] = groups;
        queue.push(next);
      }
    }
    groups += 1;
  }

  return {
    vertexCount, group, firstVertex, firstTriangle, triangles, inverse, area, outward, hinges,
    seams: joined, order: bandwidthOrder(neighbours), spacing,
  };
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * Bending of a flat hinge as a quadratic form in its four corners: the sum is zero
 * whenever they are coplanar at their flat size.
 */
function flatHinge(rest: Float64Array, a: number, b: number, c: number, d: number): Hinge {
  const cot = (at: number, from: number, to: number) => {
    const [ux, uy] = [rest[from * 2] - rest[at * 2], rest[from * 2 + 1] - rest[at * 2 + 1]];
    const [vx, vy] = [rest[to * 2] - rest[at * 2], rest[to * 2 + 1] - rest[at * 2 + 1]];
    return (ux * vx + uy * vy) / Math.max(Math.abs(ux * vy - uy * vx), 1e-12);
  };
  const [cotAC, cotAD, cotBC, cotBD] = [cot(a, b, c), cot(a, b, d), cot(b, a, c), cot(b, a, d)];
  const areaOf = (p: number, q: number, r: number) => Math.abs(
    (rest[q * 2] - rest[p * 2]) * (rest[r * 2 + 1] - rest[p * 2 + 1]) -
    (rest[r * 2] - rest[p * 2]) * (rest[q * 2 + 1] - rest[p * 2 + 1])) / 2;
  return {
    vertices: [a, b, c, d],
    weights: [cotBC + cotBD, cotAC + cotAD, -cotAC - cotBC, -cotAD - cotBD],
    stiffness: 3 / (areaOf(a, b, c) + areaOf(a, b, d)),
  };
}

interface Energy {
  /** Fills `gradient` and returns the value. */
  evaluate(x: Float64Array, gradient: Float64Array): number;
  /** Applies the inverse of the quadratic part, in place. */
  precondition(vector: Float64Array): void;
}

function createEnergy(
  model: Model,
  weights: { seam: number; bending: number; pressure: number },
  centre: readonly number[],
): Energy {
  const { vertexCount, triangles, inverse, area, outward, hinges, seams, order, group } = model;
  const pairs = seams.flat();
  const rows = emptyRows(vertexCount);
  const couple = (a: number, b: number, value: number) => addTo(rows, order[a], order[b], value);
  for (let t = 0; t < area.length; t += 1) {
    const base = t * 4;
    // Gradients of the three corners' shape functions on the flat triangle.
    const slopes = [
      [-inverse[base] - inverse[base + 2], -inverse[base + 1] - inverse[base + 3]],
      [inverse[base], inverse[base + 1]],
      [inverse[base + 2], inverse[base + 3]],
    ];
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        couple(triangles[t * 3 + i], triangles[t * 3 + j],
          area[t] * (slopes[i][0] * slopes[j][0] + slopes[i][1] * slopes[j][1]));
      }
    }
  }
  const springs = collectSprings([
    ...hinges.map((hinge) => ({ ...hinge, stiffness: weights.bending * hinge.stiffness })),
    ...pairs.map(({ a, b, length }) => ({
      vertices: [...a.vertices, ...b.vertices],
      weights: [...a.weights, ...b.weights.map((w) => -w)],
      stiffness: weights.seam * length,
    })),
  ]);
  for (let term = 0; term < springs.stiffness.length; term += 1) {
    for (let i = springs.start[term]; i < springs.start[term + 1]; i += 1) {
      for (let j = springs.start[term]; j < springs.start[term + 1]; j += 1) {
        couple(springs.vertices[i], springs.vertices[j], springs.stiffness[term] * springs.weights[i] * springs.weights[j]);
      }
    }
  }
  // Only makes the matrix invertible: `evaluate` leaves nothing that moves a whole group.
  for (let i = 0; i < vertexCount; i += 1) addTo(rows, i, i, 1e-7);
  const factor = new SkylineCholesky(rows);
  const permuted = new Float64Array(vertexCount * 3);
  const groupSize: number[] = [];
  for (const index of group) groupSize[index] = (groupSize[index] ?? 0) + 1;

  return {
    precondition(vector) {
      for (let vertex = 0; vertex < vertexCount; vertex += 1) {
        const to = order[vertex] * 3;
        permuted[to] = vector[vertex * 3];
        permuted[to + 1] = vector[vertex * 3 + 1];
        permuted[to + 2] = vector[vertex * 3 + 2];
      }
      factor.solveTriplesInPlace(permuted);
      for (let vertex = 0; vertex < vertexCount; vertex += 1) {
        const from = order[vertex] * 3;
        vector[vertex * 3] = permuted[from];
        vector[vertex * 3 + 1] = permuted[from + 1];
        vector[vertex * 3 + 2] = permuted[from + 2];
      }
    },
    evaluate(x, gradient) {
      gradient.fill(0);
      let energy = 0;
      for (let t = 0; t < area.length; t += 1) {
        const a = triangles[t * 3] * 3;
        const b = triangles[t * 3 + 1] * 3;
        const c = triangles[t * 3 + 2] * 3;
        const i00 = inverse[t * 4];
        const i01 = inverse[t * 4 + 1];
        const i10 = inverse[t * 4 + 2];
        const i11 = inverse[t * 4 + 3];
        const ux = x[b] - x[a];
        const uy = x[b + 1] - x[a + 1];
        const uz = x[b + 2] - x[a + 2];
        const vx = x[c] - x[a];
        const vy = x[c + 1] - x[a + 1];
        const vz = x[c + 2] - x[a + 2];
        // Columns of the map from flat to posed.
        const px = ux * i00 + vx * i10;
        const py = uy * i00 + vy * i10;
        const pz = uz * i00 + vz * i10;
        const qx = ux * i01 + vx * i11;
        const qy = uy * i01 + vy * i11;
        const qz = uz * i01 + vz * i11;
        const e = px * px + py * py + pz * pz;
        const f = px * qx + py * qy + pz * qz;
        const g = qx * qx + qy * qy + qz * qz;
        // Its nearest rotation is itself times the inverse root of its metric.
        const root = Math.sqrt(Math.max(e * g - f * f, 1e-12));
        const scale = 1 / (Math.sqrt(e + g + 2 * root) * root);
        const s00 = 1 - (g + root) * scale;
        const s11 = 1 - (e + root) * scale;
        const s01 = f * scale;
        const weight = area[t];
        const dpx = weight * (px * s00 + qx * s01);
        const dpy = weight * (py * s00 + qy * s01);
        const dpz = weight * (pz * s00 + qz * s01);
        const dqx = weight * (px * s01 + qx * s11);
        const dqy = weight * (py * s01 + qy * s11);
        const dqz = weight * (pz * s01 + qz * s11);
        energy += (dpx * dpx + dpy * dpy + dpz * dpz + dqx * dqx + dqy * dqy + dqz * dqz) / (2 * weight);
        const bx = dpx * i00 + dqx * i01;
        const by = dpy * i00 + dqy * i01;
        const bz = dpz * i00 + dqz * i01;
        const cx = dpx * i10 + dqx * i11;
        const cy = dpy * i10 + dqy * i11;
        const cz = dpz * i10 + dqz * i11;
        gradient[b] += bx;
        gradient[b + 1] += by;
        gradient[b + 2] += bz;
        gradient[c] += cx;
        gradient[c + 1] += cy;
        gradient[c + 2] += cz;
        gradient[a] -= bx + cx;
        gradient[a + 1] -= by + cy;
        gradient[a + 2] -= bz + cz;

        const blow = (weights.pressure * outward[t]) / 6;
        if (blow === 0) continue;
        // Pressure times the volume between the triangle and the middle of the form.
        const ax = x[a] - centre[0];
        const ay = x[a + 1] - centre[1];
        const az = x[a + 2] - centre[2];
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        energy -= blow * (ax * nx + ay * ny + az * nz);
        const gbx = blow * (vy * az - vz * ay);
        const gby = blow * (vz * ax - vx * az);
        const gbz = blow * (vx * ay - vy * ax);
        const gcx = blow * (ay * uz - az * uy);
        const gcy = blow * (az * ux - ax * uz);
        const gcz = blow * (ax * uy - ay * ux);
        gradient[b] -= gbx;
        gradient[b + 1] -= gby;
        gradient[b + 2] -= gbz;
        gradient[c] -= gcx;
        gradient[c + 1] -= gcy;
        gradient[c + 2] -= gcz;
        gradient[a] -= blow * nx - gbx - gcx;
        gradient[a + 1] -= blow * ny - gby - gcy;
        gradient[a + 2] -= blow * nz - gbz - gcz;
      }
      for (let term = 0; term < springs.stiffness.length; term += 1) {
        const stiffness = springs.stiffness[term];
        const [from, to] = [springs.start[term], springs.start[term + 1]];
        let sx = 0;
        let sy = 0;
        let sz = 0;
        for (let i = from; i < to; i += 1) {
          const at = springs.vertices[i] * 3;
          const w = springs.weights[i];
          sx += w * x[at];
          sy += w * x[at + 1];
          sz += w * x[at + 2];
        }
        energy += (stiffness / 2) * (sx * sx + sy * sy + sz * sz);
        for (let i = from; i < to; i += 1) {
          const at = springs.vertices[i] * 3;
          const w = springs.weights[i] * stiffness;
          gradient[at] += w * sx;
          gradient[at + 1] += w * sy;
          gradient[at + 2] += w * sz;
        }
      }
      // Blowing into an open form pushes it off through space as well. Take that out.
      const drift = new Float64Array(groupSize.length * 3);
      for (let i = 0; i < gradient.length; i += 1) drift[group[Math.floor(i / 3)] * 3 + (i % 3)] += gradient[i];
      for (let i = 0; i < gradient.length; i += 1) {
        const at = group[Math.floor(i / 3)];
        gradient[i] -= drift[at * 3 + (i % 3)] / groupSize[at];
      }
      return energy;
    },
  };
}

/** Zero-length springs, each on a weighted sum of vertices, laid out flat. */
function collectSprings(terms: Array<{ vertices: readonly number[]; weights: readonly number[]; stiffness: number }>) {
  const start = new Uint32Array(terms.length + 1);
  terms.forEach(({ vertices }, i) => { start[i + 1] = start[i] + vertices.length; });
  return {
    start,
    vertices: Uint32Array.from(terms.flatMap(({ vertices }) => [...vertices])),
    weights: Float64Array.from(terms.flatMap(({ weights }) => [...weights])),
    stiffness: Float64Array.from(terms, ({ stiffness }) => stiffness),
  };
}

function descend(energy: Energy, x: Float64Array, options: { steps: number; still: number; reach: number }) {
  const size = x.length;
  let gradient = new Float64Array(size);
  let nextGradient = new Float64Array(size);
  const next = new Float64Array(size);
  const history: Array<{ s: Float64Array; y: Float64Array; rho: number }> = [];
  let value = energy.evaluate(x, gradient);
  for (let steps = 0; steps < options.steps; steps += 1) {
    const direction = gradient.slice();
    const alphas: number[] = [];
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const { s, y, rho } = history[i];
      alphas[i] = rho * dot(s, direction);
      addScaled(direction, y, -alphas[i]);
    }
    energy.precondition(direction);
    history.forEach(({ s, y, rho }, i) => addScaled(direction, s, alphas[i] - rho * dot(y, direction)));

    const slope = -dot(gradient, direction);
    if (!(slope < 0)) {
      if (history.length === 0) return { steps, still: true };
      history.length = 0;
      continue;
    }
    let furthest = 0;
    for (let i = 0; i < size; i += 1) furthest = Math.max(furthest, Math.abs(direction[i]));
    let length = Math.min(1, options.reach / furthest);
    let nextValue = Infinity;
    for (let tries = 0; tries < 20; tries += 1) {
      for (let i = 0; i < size; i += 1) next[i] = x[i] - length * direction[i];
      nextValue = energy.evaluate(next, nextGradient);
      if (nextValue <= value + 1e-4 * length * slope) break;
      length /= 2;
    }
    if (!(nextValue < value)) return { steps, still: true };

    let moved = 0;
    const s = new Float64Array(size);
    const y = new Float64Array(size);
    for (let i = 0; i < size; i += 1) {
      s[i] = next[i] - x[i];
      y[i] = nextGradient[i] - gradient[i];
      moved = Math.max(moved, Math.abs(s[i]));
    }
    const curvature = dot(s, y);
    if (curvature > 1e-12 * dot(y, y)) {
      history.push({ s, y, rho: 1 / curvature });
      if (history.length > MEMORY) history.shift();
    }
    x.set(next);
    value = nextValue;
    [gradient, nextGradient] = [nextGradient, gradient];
    if (moved < options.still) return { steps: steps + 1, still: true };
  }
  return { steps: options.steps, still: false };
}

function mean(points: Float64Array, axis: number): number {
  let sum = 0;
  for (let i = axis; i < points.length; i += 3) sum += points[i];
  return (sum * 3) / points.length;
}

function dot(a: Float64Array, b: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function addScaled(target: Float64Array, source: Float64Array, factor: number): void {
  for (let i = 0; i < target.length; i += 1) target[i] += source[i] * factor;
}

function measureStretch(model: Model, sheets: readonly JoinSheet[], x: Float64Array) {
  const { triangles, inverse, firstTriangle } = model;
  let mostStretched: SheetStretch | null = null;
  let mostGathered: SheetStretch | null = null;
  const stretch = sheets.map((sheet, index) => {
    const count = sheet.triangles.length / 3;
    const ratios = new Float32Array(count * 2);
    for (let t = 0; t < count; t += 1) {
      const triangle = firstTriangle[index] + t;
      const [a, b, c] = [0, 1, 2].map((corner) => triangles[triangle * 3 + corner] * 3);
      const [i00, i01, i10, i11] = inverse.subarray(triangle * 4, triangle * 4 + 4);
      const [p, q] = [[i00, i10], [i01, i11]].map(([u, v]) =>
        [0, 1, 2].map((axis) => (x[b + axis] - x[a + axis]) * u + (x[c + axis] - x[a + axis]) * v));
      const product = (m: number[], n: number[]) => m[0] * n[0] + m[1] * n[1] + m[2] * n[2];
      const [large, small] = principalStretches(product(p, p), product(p, q), product(q, q));
      ratios.set([large, small], t * 2);
      const at = (ratio: number): SheetStretch => {
        const corners = [0, 1, 2].map((corner) => sheet.triangles[t * 3 + corner] * 2);
        const mean = (axis: number) => corners.reduce((sum, vertex) => sum + sheet.rest[vertex + axis], 0) / 3;
        return { sheet: index, point: { x: mean(0), y: mean(1) }, ratio };
      };
      if (!mostStretched || large > mostStretched.ratio) mostStretched = at(large);
      if (!mostGathered || small < mostGathered.ratio) mostGathered = at(small);
    }
    return ratios;
  });
  return { stretch, mostStretched, mostGathered };
}
