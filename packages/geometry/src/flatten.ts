import { principalStretches } from "./surfaceMap";

export interface FlattenInput {
  /** The form, xyz per vertex. */
  positions: ArrayLike<number>;
  /** One connected sheet with an open edge. Cut a closed form with {@link cutAlong} first. */
  triangles: ArrayLike<number>;
  iterations?: number;
}

export interface FlattenResult {
  /** Flat vertices, xy per vertex, in the unit of `positions` and at true scale. */
  uv: Float64Array;
  /**
   * Per triangle, how far the material goes from flat to form: above 1 it must
   * stretch, below 1 it must gather. Larger direction first.
   */
  stretch: Float32Array;
  /** Per triangle, area on the form over area in the flat. */
  areaRatio: Float32Array;
  /** Triangles that came out face down. Anything but 0 is not a usable pattern. */
  flipped: number;
  iterations: number;
}

export interface CutMesh {
  positions: Float64Array;
  triangles: Uint32Array;
  /** The input vertex behind each output vertex. The two sides of a cut share it. */
  original: Uint32Array;
}

type SparseRow = Map<number, number>;

const CONVERGED = 1e-10;

/**
 * Lay a form flat with as little stretch as it allows.
 *
 * A conformal map (LSCM) gives a start with no fold-overs, then as-rigid-as-
 * possible steps recover the lengths. A form that can be unrolled, such as a
 * cylinder or a cone, comes out exact to the mesh; one that cannot, such as a
 * dome, comes out with its unavoidable stretch reported per triangle. Time grows
 * faster than the vertex count: run forms of several thousand in a worker.
 */
export function flattenSurface(input: FlattenInput): FlattenResult {
  const { positions, triangles, iterations = 60 } = input;
  const vertexCount = positions.length / 3;
  const triangleCount = triangles.length / 3;
  const { local, cotangents, areas } = layTrianglesFlat(positions, triangles);
  const topology = readTopology(positions, triangles);
  const order = bandwidthOrder(topology.neighbours);

  const uv = conformalStart({ positions, triangles, cotangents, order, rim: topology.rim });
  const formArea = areas.reduce((sum, area) => sum + area, 0);
  const flatArea = signedArea(uv, triangles);
  if (!(Math.abs(flatArea) > 0)) throw new Error("flattenSurface: the form collapsed to a line");
  const scale = Math.sqrt(formArea / Math.abs(flatArea));
  for (let i = 0; i < uv.length; i += 1) uv[i] *= scale;

  const laplacian = emptyRows(vertexCount);
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const i = order[triangles[triangle * 3 + corner]];
      const j = order[triangles[triangle * 3 + ((corner + 1) % 3)]];
      const weight = cotangents[triangle * 3 + corner];
      addTo(laplacian, i, i, weight);
      addTo(laplacian, j, j, weight);
      addTo(laplacian, i, j, -weight);
      addTo(laplacian, j, i, -weight);
    }
  }
  // Holds the sheet still; its position on the plane is otherwise free.
  addTo(laplacian, 0, 0, 1e-6 * (laplacian[0].get(0) ?? 1));
  const system = new SkylineCholesky(laplacian);

  let steps = 0;
  let previous = Infinity;
  while (steps < iterations) {
    steps += 1;
    const x = new Float64Array(vertexCount);
    const y = new Float64Array(vertexCount);
    let energy = 0;
    for (let triangle = 0; triangle < triangleCount; triangle += 1) {
      const edges = [0, 1, 2].map((corner) => {
        const next = (corner + 1) % 3;
        const a = triangles[triangle * 3 + corner];
        const b = triangles[triangle * 3 + next];
        const base = triangle * 6;
        return {
          a, b,
          weight: cotangents[triangle * 3 + corner],
          formX: local[base + corner * 2] - local[base + next * 2],
          formY: local[base + corner * 2 + 1] - local[base + next * 2 + 1],
          flatX: uv[a * 2] - uv[b * 2],
          flatY: uv[a * 2 + 1] - uv[b * 2 + 1],
        };
      });
      let cos = 0;
      let sin = 0;
      for (const edge of edges) {
        cos += edge.weight * (edge.formX * edge.flatX + edge.formY * edge.flatY);
        sin += edge.weight * (edge.formX * edge.flatY - edge.formY * edge.flatX);
      }
      const length = Math.hypot(cos, sin) || 1;
      cos /= length;
      sin /= length;
      for (const edge of edges) {
        const turnedX = cos * edge.formX - sin * edge.formY;
        const turnedY = sin * edge.formX + cos * edge.formY;
        x[order[edge.a]] += edge.weight * turnedX;
        y[order[edge.a]] += edge.weight * turnedY;
        x[order[edge.b]] -= edge.weight * turnedX;
        y[order[edge.b]] -= edge.weight * turnedY;
        energy += edge.weight * ((edge.flatX - turnedX) ** 2 + (edge.flatY - turnedY) ** 2);
      }
    }
    system.solveInPlace(x);
    system.solveInPlace(y);
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      uv[vertex * 2] = x[order[vertex]];
      uv[vertex * 2 + 1] = y[order[vertex]];
    }
    if (Math.abs(previous - energy) <= CONVERGED * formArea) break;
    previous = energy;
  }

  return { uv, ...measure(uv, triangles, local, areas), iterations: steps };
}

/**
 * Open a mesh along paths of vertices joined by mesh edges: the seams and darts
 * of a pattern. A path must reach the open edge, or another path, to open a
 * sheet; a path loose at both ends leaves a slit.
 */
export function cutAlong(
  positions: ArrayLike<number>,
  triangles: ArrayLike<number>,
  paths: ReadonlyArray<readonly number[]>,
): CutMesh {
  const vertexCount = positions.length / 3;
  const key = edgeKey(vertexCount);
  const existing = new Set<number>();
  forEachEdge(triangles, (a, b) => existing.add(key(a, b)));
  const cut = new Set<number>();
  for (const path of paths) {
    for (let i = 0; i + 1 < path.length; i += 1) {
      const edge = key(path[i], path[i + 1]);
      if (!existing.has(edge)) {
        throw new Error(`cutAlong: ${path[i]} and ${path[i + 1]} are not joined by a mesh edge`);
      }
      cut.add(edge);
    }
  }

  // Triangle corners stay one vertex only where an uncut edge joins them.
  const parent = Int32Array.from({ length: triangles.length }, (_, i) => i);
  const find = (corner: number): number => {
    let root = corner;
    while (parent[root] !== root) {
      parent[root] = parent[parent[root]];
      root = parent[root];
    }
    return root;
  };
  const firstSide = new Map<number, [number, number]>();
  for (let offset = 0; offset < triangles.length; offset += 3) {
    for (let corner = 0; corner < 3; corner += 1) {
      const from = offset + corner;
      const to = offset + ((corner + 1) % 3);
      const edge = key(triangles[from], triangles[to]);
      if (cut.has(edge)) continue;
      const other = firstSide.get(edge);
      if (!other) {
        firstSide.set(edge, [from, to]);
        continue;
      }
      const sameWay = triangles[other[0]] === triangles[from];
      parent[find(from)] = find(sameWay ? other[0] : other[1]);
      parent[find(to)] = find(sameWay ? other[1] : other[0]);
    }
  }

  const vertexOf = new Map<number, number>();
  const original: number[] = [];
  const outTriangles = Uint32Array.from({ length: triangles.length }, (_, corner) => {
    const root = find(corner);
    let vertex = vertexOf.get(root);
    if (vertex === undefined) {
      vertex = original.length;
      vertexOf.set(root, vertex);
      original.push(triangles[corner]);
    }
    return vertex;
  });
  return {
    positions: Float64Array.from(original.flatMap((vertex) =>
      [positions[vertex * 3], positions[vertex * 3 + 1], positions[vertex * 3 + 2]])),
    triangles: outTriangles,
    original: Uint32Array.from(original),
  };
}

/** Each triangle at true size in its own plane, with its edge weights. */
function layTrianglesFlat(positions: ArrayLike<number>, triangles: ArrayLike<number>) {
  const count = triangles.length / 3;
  const local = new Float64Array(count * 6);
  const cotangents = new Float64Array(count * 3);
  const areas = new Float64Array(count);
  for (let triangle = 0; triangle < count; triangle += 1) {
    const [a, b, c] = [0, 1, 2].map((corner) => triangles[triangle * 3 + corner] * 3);
    const ab = [0, 1, 2].map((axis) => positions[b + axis] - positions[a + axis]);
    const ac = [0, 1, 2].map((axis) => positions[c + axis] - positions[a + axis]);
    const length = Math.hypot(ab[0], ab[1], ab[2]);
    const x = (ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2]) / length;
    const y = Math.sqrt(Math.max(0, ac[0] ** 2 + ac[1] ** 2 + ac[2] ** 2 - x * x));
    areas[triangle] = (length * y) / 2;
    if (!(areas[triangle] > 0)) throw new Error(`flattenSurface: triangle ${triangle} has no area`);
    const corners = [[0, 0], [length, 0], [x, y]];
    local.set(corners.flat(), triangle * 6);
    for (let corner = 0; corner < 3; corner += 1) {
      const from = corners[corner];
      const to = corners[(corner + 1) % 3];
      const opposite = corners[(corner + 2) % 3];
      const ux = from[0] - opposite[0];
      const uy = from[1] - opposite[1];
      const vx = to[0] - opposite[0];
      const vy = to[1] - opposite[1];
      cotangents[triangle * 3 + corner] = (ux * vx + uy * vy) / Math.abs(ux * vy - uy * vx) / 2;
    }
  }
  return { local, cotangents, areas };
}

/** Neighbours and open edge, refusing anything that is not one sheet with an edge. */
function readTopology(positions: ArrayLike<number>, triangles: ArrayLike<number>) {
  const vertexCount = positions.length / 3;
  const key = edgeKey(vertexCount);
  const neighbours = Array.from({ length: vertexCount }, () => new Set<number>());
  const uses = new Map<number, number>();
  const directed = new Set<number>();
  forEachEdge(triangles, (a, b) => {
    neighbours[a].add(b);
    neighbours[b].add(a);
    const count = (uses.get(key(a, b)) ?? 0) + 1;
    if (count > 2) throw new Error("flattenSurface: more than two triangles meet at one edge");
    uses.set(key(a, b), count);
    const direction = a * vertexCount + b;
    if (directed.has(direction)) throw new Error("flattenSurface: neighbouring triangles face opposite ways");
    directed.add(direction);
  });

  const reached = new Set([triangles[0]]);
  for (const vertex of reached) for (const neighbour of neighbours[vertex]) reached.add(neighbour);
  if (reached.size !== vertexCount) {
    throw new Error("flattenSurface: the form is in several parts or has unused vertices");
  }
  const rim = new Set<number>();
  for (const [edge, count] of uses) {
    if (count !== 1) continue;
    rim.add(Math.floor(edge / vertexCount));
    rim.add(edge % vertexCount);
  }
  if (rim.size === 0) throw new Error("flattenSurface: the form is closed, cut a seam first");
  return { neighbours, rim: [...rim] };
}

/** Least-squares conformal map, held by two rim vertices far from each other. */
function conformalStart(input: {
  positions: ArrayLike<number>;
  triangles: ArrayLike<number>;
  cotangents: Float64Array;
  order: Int32Array;
  rim: number[];
}): Float64Array {
  const { positions, triangles, cotangents, order, rim } = input;
  const vertexCount = positions.length / 3;
  const furthestFrom = (vertex: number): [number, number] => {
    let found: [number, number] = [vertex, 0];
    for (const candidate of rim) {
      const distance = Math.hypot(...[0, 1, 2].map((axis) =>
        positions[candidate * 3 + axis] - positions[vertex * 3 + axis]));
      if (distance > found[1]) found = [candidate, distance];
    }
    return found;
  };
  const [first] = furthestFrom(rim[0]);
  const [second, span] = furthestFrom(first);
  const pinned = new Map([[first * 2, 0], [first * 2 + 1, 0], [second * 2, span], [second * 2 + 1, 0]]);

  const index = (unknown: number) => order[unknown >> 1] * 2 + (unknown & 1);
  const rows = emptyRows(vertexCount * 2);
  const right = new Float64Array(vertexCount * 2);
  const couple = (row: number, column: number, value: number) => {
    if (pinned.has(row)) return;
    const held = pinned.get(column);
    if (held === undefined) addTo(rows, index(row), index(column), value);
    else right[index(row)] -= value * held;
  };
  for (let corner = 0; corner < triangles.length; corner += 1) {
    const next = corner - (corner % 3) + ((corner + 1) % 3);
    const i = triangles[corner] * 2;
    const j = triangles[next] * 2;
    const weight = cotangents[corner];
    for (const axis of [0, 1]) {
      couple(i + axis, i + axis, weight);
      couple(j + axis, j + axis, weight);
      couple(i + axis, j + axis, -weight);
      couple(j + axis, i + axis, -weight);
    }
    // Minus the signed area, which leaves only the departure from conformal.
    couple(i, j + 1, -0.5);
    couple(j + 1, i, -0.5);
    couple(i + 1, j, 0.5);
    couple(j, i + 1, 0.5);
  }
  for (const [unknown, value] of pinned) {
    rows[index(unknown)].set(index(unknown), 1);
    right[index(unknown)] = value;
  }
  new SkylineCholesky(rows).solveInPlace(right);
  return Float64Array.from({ length: vertexCount * 2 }, (_, unknown) => right[index(unknown)]);
}

function measure(
  uv: Float64Array,
  triangles: ArrayLike<number>,
  local: Float64Array,
  areas: Float64Array,
) {
  const count = triangles.length / 3;
  const stretch = new Float32Array(count * 2);
  const areaRatio = new Float32Array(count);
  let flipped = 0;
  for (let triangle = 0; triangle < count; triangle += 1) {
    const [a, b, c] = [0, 1, 2].map((corner) => triangles[triangle * 3 + corner] * 2);
    const ax = uv[b] - uv[a];
    const ay = uv[b + 1] - uv[a + 1];
    const bx = uv[c] - uv[a];
    const by = uv[c + 1] - uv[a + 1];
    const determinant = ax * by - bx * ay;
    if (determinant <= 0) flipped += 1;
    const length = local[triangle * 6 + 2];
    const x = local[triangle * 6 + 4];
    const y = local[triangle * 6 + 5];
    const du = [(length * by - x * ay) / determinant, (-y * ay) / determinant];
    const dv = [(x * ax - length * bx) / determinant, (y * ax) / determinant];
    const [large, small] = principalStretches(
      du[0] ** 2 + du[1] ** 2,
      du[0] * dv[0] + du[1] * dv[1],
      dv[0] ** 2 + dv[1] ** 2,
    );
    stretch[triangle * 2] = large;
    stretch[triangle * 2 + 1] = small;
    areaRatio[triangle] = areas[triangle] / (Math.abs(determinant) / 2);
  }
  return { stretch, areaRatio, flipped };
}

function signedArea(uv: Float64Array, triangles: ArrayLike<number>): number {
  let area = 0;
  forEachEdge(triangles, (a, b) => {
    area += (uv[a * 2] * uv[b * 2 + 1] - uv[b * 2] * uv[a * 2 + 1]) / 2;
  });
  return area;
}

function forEachEdge(triangles: ArrayLike<number>, visit: (a: number, b: number) => void): void {
  for (let offset = 0; offset < triangles.length; offset += 3) {
    for (let corner = 0; corner < 3; corner += 1) {
      visit(triangles[offset + corner], triangles[offset + ((corner + 1) % 3)]);
    }
  }
}

function edgeKey(vertexCount: number) {
  return (a: number, b: number) => Math.min(a, b) * vertexCount + Math.max(a, b);
}

function emptyRows(count: number): SparseRow[] {
  return Array.from({ length: count }, () => new Map<number, number>());
}

function addTo(rows: SparseRow[], row: number, column: number, value: number): void {
  rows[row].set(column, (rows[row].get(column) ?? 0) + value);
}

/** Reverse Cuthill-McKee: new number per vertex, keeping neighbours close. */
function bandwidthOrder(neighbours: Array<Set<number>>): Int32Array {
  const walk = (start: number): number[] => {
    const seen = new Set([start]);
    for (const vertex of seen) {
      const next = [...neighbours[vertex]].filter((neighbour) => !seen.has(neighbour));
      next.sort((a, b) => neighbours[a].size - neighbours[b].size);
      for (const neighbour of next) seen.add(neighbour);
    }
    return [...seen];
  };
  // The far end of a walk is a good place to start one.
  let sequence = walk(0);
  for (let i = 0; i < 3; i += 1) sequence = walk(sequence[sequence.length - 1]);
  const order = new Int32Array(neighbours.length);
  sequence.reverse().forEach((vertex, index) => { order[vertex] = index; });
  return order;
}

/** L Lᵀ of a symmetric positive definite matrix, each row stored from its first entry. */
class SkylineCholesky {
  private readonly first: Int32Array;
  private readonly start: Float64Array;
  private readonly values: Float64Array;

  constructor(rows: SparseRow[]) {
    const count = rows.length;
    this.first = new Int32Array(count);
    this.start = new Float64Array(count + 1);
    rows.forEach((row, i) => {
      let first = i;
      for (const column of row.keys()) first = Math.min(first, column);
      this.first[i] = first;
      this.start[i + 1] = this.start[i] + i - first + 1;
    });
    const values = new Float64Array(this.start[count]);
    this.values = values;
    for (let i = 0; i < count; i += 1) {
      const rowI = this.start[i] - this.first[i];
      for (const [column, value] of rows[i]) if (column <= i) values[rowI + column] = value;
      for (let j = this.first[i]; j < i; j += 1) {
        const rowJ = this.start[j] - this.first[j];
        let sum = values[rowI + j];
        for (let k = Math.max(this.first[i], this.first[j]); k < j; k += 1) {
          sum -= values[rowI + k] * values[rowJ + k];
        }
        values[rowI + j] = sum / values[rowJ + j];
      }
      let diagonal = values[rowI + i];
      for (let k = this.first[i]; k < i; k += 1) diagonal -= values[rowI + k] ** 2;
      if (!(diagonal > 0)) throw new Error("flattenSurface: the mesh is too degenerate to solve");
      values[rowI + i] = Math.sqrt(diagonal);
    }
  }

  solveInPlace(x: Float64Array): void {
    const { first, start, values } = this;
    for (let i = 0; i < x.length; i += 1) {
      const row = start[i] - first[i];
      let sum = x[i];
      for (let k = first[i]; k < i; k += 1) sum -= values[row + k] * x[k];
      x[i] = sum / values[row + i];
    }
    for (let i = x.length - 1; i >= 0; i -= 1) {
      const row = start[i] - first[i];
      x[i] /= values[row + i];
      for (let k = first[i]; k < i; k += 1) x[k] -= values[row + k] * x[i];
    }
  }
}
