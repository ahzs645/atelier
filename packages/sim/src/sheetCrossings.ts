/**
 * Pairs of triangles that pass through each other.
 *
 * Neighbours are not counted, and nor are two triangles on the same seam: those
 * meet there by design, and a mesh of chords crosses itself a little where two
 * curves are pulled together.
 */
export function countSheetCrossings(input: {
  /** xyz per vertex. */
  positions: ArrayLike<number>;
  triangles: ArrayLike<number>;
  /** For each seam, the vertices of the triangles along it. */
  joined?: ReadonlyArray<readonly number[]>;
}): number {
  const { positions, triangles, joined = [] } = input;
  const count = triangles.length / 3;
  if (count === 0) return 0;
  const near = new Map<number, Set<number>>();
  joined.forEach((vertices, seam) => {
    for (const vertex of vertices) {
      const seams = near.get(vertex) ?? new Set();
      near.set(vertex, seams.add(seam));
    }
  });
  const seamsOf = (triangle: number) => {
    const seams = new Set<number>();
    for (let corner = 0; corner < 3; corner += 1) {
      for (const seam of near.get(triangles[triangle * 3 + corner]) ?? []) seams.add(seam);
    }
    return seams;
  };

  const low = new Float64Array(count * 3);
  const high = new Float64Array(count * 3);
  let size = 0;
  for (let t = 0; t < count; t += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      const values = [0, 1, 2].map((corner) => positions[triangles[t * 3 + corner] * 3 + axis]);
      low[t * 3 + axis] = Math.min(...values);
      high[t * 3 + axis] = Math.max(...values);
      size += (high[t * 3 + axis] - low[t * 3 + axis]) / (count * 3);
    }
  }
  // Sweep along x, and across y and z by cell, so only boxes that touch are compared.
  const cell = Math.max(size * 3, 1e-9);
  const cells = new Map<string, number[]>();
  const tested = new Set<number>();
  let crossings = 0;
  for (let t = 0; t < count; t += 1) {
    const range = [0, 1, 2].map((axis) =>
      [Math.floor(low[t * 3 + axis] / cell), Math.floor(high[t * 3 + axis] / cell)]);
    for (let i = range[0][0]; i <= range[0][1]; i += 1) {
      for (let j = range[1][0]; j <= range[1][1]; j += 1) {
        for (let k = range[2][0]; k <= range[2][1]; k += 1) {
          const key = `${i},${j},${k}`;
          const others = cells.get(key);
          if (!others) {
            cells.set(key, [t]);
            continue;
          }
          for (const other of others) {
            const pair = other * count + t;
            if (tested.has(pair) || !boxesTouch(low, high, other, t)) continue;
            tested.add(pair);
            if (sharesVertex(triangles, other, t) || !trianglesCross(positions, triangles, other, t)) continue;
            const seams = seamsOf(other);
            if ([...seamsOf(t)].some((seam) => seams.has(seam))) continue;
            crossings += 1;
          }
          others.push(t);
        }
      }
    }
  }
  return crossings;
}

function boxesTouch(low: Float64Array, high: Float64Array, a: number, b: number): boolean {
  for (let axis = 0; axis < 3; axis += 1) {
    if (low[a * 3 + axis] > high[b * 3 + axis] || low[b * 3 + axis] > high[a * 3 + axis]) return false;
  }
  return true;
}

function sharesVertex(triangles: ArrayLike<number>, a: number, b: number): boolean {
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) if (triangles[a * 3 + i] === triangles[b * 3 + j]) return true;
  }
  return false;
}

/** Two triangles cross when an edge of one passes through the other. */
function trianglesCross(positions: ArrayLike<number>, triangles: ArrayLike<number>, a: number, b: number): boolean {
  const corner = (triangle: number, index: number) => triangles[triangle * 3 + (index % 3)] * 3;
  for (const [edges, face] of [[a, b], [b, a]]) {
    for (let i = 0; i < 3; i += 1) {
      if (edgeThroughFace(positions, corner(edges, i), corner(edges, i + 1), corner(face, 0), corner(face, 1), corner(face, 2))) {
        return true;
      }
    }
  }
  return false;
}

function edgeThroughFace(p: ArrayLike<number>, from: number, to: number, a: number, b: number, c: number): boolean {
  const side = volume(p, a, b, c, from);
  const farSide = volume(p, a, b, c, to);
  if (!(side * farSide < 0)) return false;
  const [u, v, w] = [volume(p, from, to, a, b), volume(p, from, to, b, c), volume(p, from, to, c, a)];
  return (u > 0 && v > 0 && w > 0) || (u < 0 && v < 0 && w < 0);
}

/** Six times the signed volume of a tetrahedron. */
function volume(p: ArrayLike<number>, a: number, b: number, c: number, d: number): number {
  const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
  const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
  const [wx, wy, wz] = [p[d] - p[a], p[d + 1] - p[a + 1], p[d + 2] - p[a + 2]];
  return ux * (vy * wz - vz * wy) - uy * (vx * wz - vz * wx) + uz * (vx * wy - vy * wx);
}
