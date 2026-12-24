/**
 * Triangle self-collision for the CPU XPBD cloth: a counting-sort spatial
 * hash over triangle centroids, a per-particle near-triangle gather, and an
 * edge + face contact resolve. A CPU port of Seamer's GPU self-collision
 * pipeline, which is itself the original SeamScape engine's.
 *
 * Everything collides through one collider: cloth against itself, and cloth
 * against anything rigid, because a rigid obstacle is just triangles over
 * pinned particles (inverse mass 0) in the same arrays. Contacts still read
 * those particles' positions; they simply never move.
 *
 * Two filters keep a cloth from colliding with itself where it must not.
 *
 * The topological one is exact and always on: a particle never collides with a
 * triangle in its own closed one-ring — the triangles it is a corner of, and
 * every triangle holding a vertex it shares an edge with. Without it the
 * collider will hold the two ends of one mesh edge a thickness apart, which
 * silently stretches any mesh cut finer than the surface is thick. Adjacency
 * comes from the triangle list, so a separate body's triangles — an obstacle,
 * another island — share no vertices and go on colliding normally.
 *
 * The rest-space one is a tunable extra: a triangle is skipped when any of its
 * vertices sits within `restMinDistance` of the particle in rest space, which
 * widens the exclusion past the one-ring for cloth that would otherwise chatter
 * against its own neighbourhood. Bodies that should always collide (obstacles)
 * get rest positions far from the cloth's.
 */

import { length3 } from "./length3";
import type { XpbdClothState, XpbdCollider } from "./xpbdCloth";

export interface TriangleCollisionConfig {
  /** Contact offset for face contacts — how far a particle stays off a face. */
  thickness: number;
  /** Contact offset around triangle edges. Defaults to `thickness`. */
  edgeThickness?: number;
  /** Coulomb-style friction on contact corrections. Default 0. */
  friction?: number;
  /** Spatial-hash cell size. Defaults to 4 × thickness. */
  cellSpacing?: number;
  /** Gather radius around each particle. Defaults to 2 × thickness. */
  searchRadius?: number;
  /**
   * Rest-space neighbourhood exclusion. Defaults to 3 × the search radius;
   * 0 disables the filter entirely.
   */
  restMinDistance?: number;
  /** Candidate triangles kept per particle. Default 16. */
  maxContactsPerParticle?: number;
  /**
   * What a particle with more candidates in reach than that keeps: the first
   * ones the cells yield (the default), or the nearest. Against a mesh finer
   * than the search radius, "first" can leave out the very face the particle
   * is touching; "nearest" ranks them, and costs time only where a list
   * overflows. Opt-in because it changes how deep a forced contact settles.
   */
  keepContacts?: "first" | "nearest";
  /** Hash table size = multiplier × triangle count + 1. Default 5. */
  hashTableMultiplier?: number;
}

export interface TriangleCollisionParams {
  /**
   * The triangles never move (a posed body, a table), so their hash is built
   * once and reused. Particle contacts are still gathered every substep.
   */
  staticTriangles?: boolean;
  /** Vertex index triplets over the state's particles. */
  triangles: ArrayLike<number>;
  /**
   * xy per particle, rest space, for the neighbourhood filter. Omit to
   * disable the filter (every non-incident triangle is a candidate).
   */
  restPositions?: ArrayLike<number>;
  /** Collision layer per particle; a particle ignores higher-layer triangles. */
  particleLayers?: ArrayLike<number>;
  /** Collision layer per triangle. Default: all 0. */
  triangleLayers?: ArrayLike<number>;
  /** +1/−1 per triangle: outward face sign for cross-layer contacts. */
  triangleOutsideSign?: ArrayLike<number>;
  /** Exclude a particle from gathering contacts (e.g. seam-welded ones). */
  skipParticle?: (index: number) => boolean;
  config: TriangleCollisionConfig;
}

const EPSILON = 1e-9;

function hashCoords(xi: number, yi: number, zi: number, size: number): number {
  const h =
    (Math.imul(xi, 92837111) ^ Math.imul(yi, 689287499) ^ Math.imul(zi, 283923481)) | 0;
  return Math.abs(h) % size;
}

/**
 * Closest point on triangle (p0, p1, p2) to `point` — Eberly's region walk.
 *
 * Note the difference vector is `p0 − point`, the way Eberly's derivation
 * needs it. Seamer's WGSL port flipped it to `point − p0` while keeping the
 * rest, which negates the interior solve and sends centre-of-face queries to
 * a vertex; this port restores the original.
 *
 * Exported for tests only: every branch of a region walk needs a query aimed
 * at it, and driving them through a settle cannot do that.
 */
export function closestPointOnTriangle(
  p0x: number, p0y: number, p0z: number,
  p1x: number, p1y: number, p1z: number,
  p2x: number, p2y: number, p2z: number,
  px: number, py: number, pz: number,
  out: Float64Array,
): void {
  const e0x = p1x - p0x, e0y = p1y - p0y, e0z = p1z - p0z;
  const e1x = p2x - p0x, e1y = p2y - p0y, e1z = p2z - p0z;
  const v0x = p0x - px, v0y = p0y - py, v0z = p0z - pz;
  const a = e0x * e0x + e0y * e0y + e0z * e0z;
  const b = e0x * e1x + e0y * e1y + e0z * e1z;
  const c = e1x * e1x + e1y * e1y + e1z * e1z;
  const d = e0x * v0x + e0y * v0y + e0z * v0z;
  const e = e1x * v0x + e1y * v0y + e1z * v0z;
  const det = a * c - b * b;
  let s = b * e - c * d;
  let t = b * d - a * e;
  const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
  if (s + t < det) {
    if (s < 0) {
      if (t < 0) {
        if (d < 0) {
          s = clamp01(-d / a);
          t = 0;
        } else {
          s = 0;
          t = clamp01(-e / c);
        }
      } else {
        s = 0;
        t = clamp01(-e / c);
      }
    } else if (t < 0) {
      s = clamp01(-d / a);
      t = 0;
    } else {
      const invDet = 1 / det;
      s *= invDet;
      t *= invDet;
    }
  } else if (s < 0) {
    const tmp0 = b + d;
    const tmp1 = c + e;
    if (tmp1 > tmp0) {
      s = clamp01((tmp1 - tmp0) / (a - 2 * b + c));
      t = 1 - s;
    } else {
      t = clamp01(-e / c);
      s = 0;
    }
  } else if (t < 0) {
    if (a + d > b + e) {
      s = clamp01((c + e - b - d) / (a - 2 * b + c));
      t = 1 - s;
    } else {
      // Collapsing onto the t = 0 edge, which runs along edge0, so the
      // minimiser is edge0's: -d/a. Eberly's region 6. The kernel this was
      // ported from uses -e/c here, edge1's minimiser, in both of its copies
      // — for a query past p1 that clamps to 0 and returns p0, the far vertex
      // of the wrong edge. It is masked upstream by the negated v0 that makes
      // this region all but unreachable, which is why the port inherited it
      // while fixing the negation.
      s = clamp01(-d / a);
      t = 0;
    }
  } else {
    s = clamp01((c + e - b - d) / (a - 2 * b + c));
    t = 1 - s;
  }
  out[0] = p0x + s * e0x + t * e1x;
  out[1] = p0y + s * e0y + t * e1y;
  out[2] = p0z + s * e0z + t * e1z;
}

interface OneRings {
  /** CSR offsets into `vertices`, one entry per vertex plus a terminator. */
  start: Int32Array;
  /** Closed one-ring per vertex: itself, and every vertex it shares a triangle with. */
  vertices: Int32Array;
  vertexCount: number;
}

/**
 * Closed one-rings for every vertex the triangle list mentions, built once.
 *
 * Two linear passes over the incidence lists — count, then fill — so the
 * storage is exact: sum of ring sizes, about seven vertices each on a
 * triangulated surface. `seen` stamps a vertex with the ring being built so a
 * shared vertex is counted once without a nested search.
 */
function buildOneRings(triangles: Uint32Array): OneRings {
  const triangleCount = Math.floor(triangles.length / 3);
  let vertexCount = 0;
  for (let i = 0; i < triangleCount * 3; i += 1) {
    if (triangles[i] + 1 > vertexCount) vertexCount = triangles[i] + 1;
  }
  if (vertexCount === 0) {
    return { start: new Int32Array(1), vertices: new Int32Array(0), vertexCount: 0 };
  }

  // Incident triangles per vertex, CSR.
  const incidentStart = new Int32Array(vertexCount + 1);
  for (let i = 0; i < triangleCount * 3; i += 1) incidentStart[triangles[i] + 1] += 1;
  for (let v = 0; v < vertexCount; v += 1) incidentStart[v + 1] += incidentStart[v];
  const incident = new Int32Array(triangleCount * 3);
  const cursor = Int32Array.from(incidentStart.subarray(0, vertexCount));
  for (let t = 0; t < triangleCount; t += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const v = triangles[t * 3 + corner];
      incident[cursor[v]] = t;
      cursor[v] += 1;
    }
  }

  const seen = new Int32Array(vertexCount).fill(-1);
  const start = new Int32Array(vertexCount + 1);
  for (let v = 0; v < vertexCount; v += 1) {
    let size = 0;
    for (let slot = incidentStart[v]; slot < incidentStart[v + 1]; slot += 1) {
      const t = incident[slot];
      for (let corner = 0; corner < 3; corner += 1) {
        const w = triangles[t * 3 + corner];
        if (seen[w] === v) continue;
        seen[w] = v;
        size += 1;
      }
    }
    start[v + 1] = start[v] + size;
  }

  seen.fill(-1);
  const vertices = new Int32Array(start[vertexCount]);
  for (let v = 0; v < vertexCount; v += 1) {
    let write = start[v];
    for (let slot = incidentStart[v]; slot < incidentStart[v + 1]; slot += 1) {
      const t = incident[slot];
      for (let corner = 0; corner < 3; corner += 1) {
        const w = triangles[t * 3 + corner];
        if (seen[w] === v) continue;
        seen[w] = v;
        vertices[write] = w;
        write += 1;
      }
    }
  }

  return { start, vertices, vertexCount };
}

export function createTriangleCollider(params: TriangleCollisionParams): XpbdCollider {
  const triangles = Uint32Array.from(params.triangles as ArrayLike<number>);
  const triangleCount = Math.floor(triangles.length / 3);
  const config = params.config;
  const thickness = config.thickness;
  const edgeThickness = config.edgeThickness ?? thickness;
  const friction = config.friction ?? 0;
  const cellSpacing = config.cellSpacing ?? thickness * 4;
  const searchRadius = config.searchRadius ?? thickness * 2;
  const restMinDistance = config.restMinDistance ?? searchRadius * 3;
  const maxContacts = Math.max(1, config.maxContactsPerParticle ?? 16);
  const keepNearest = config.keepContacts === "nearest";
  const hashTableSize = Math.max(
    1,
    Math.floor((config.hashTableMultiplier ?? 5) * triangleCount) + 1,
  );
  const restPositions = params.restPositions
    ? Float32Array.from(params.restPositions as ArrayLike<number>)
    : null;
  const particleLayers = params.particleLayers
    ? Uint32Array.from(params.particleLayers as ArrayLike<number>)
    : null;
  const triangleLayers = params.triangleLayers
    ? Uint32Array.from(params.triangleLayers as ArrayLike<number>)
    : null;
  const outsideSign = params.triangleOutsideSign
    ? Float32Array.from(params.triangleOutsideSign as ArrayLike<number>)
    : null;
  const skipParticle = params.skipParticle;
  let hashBuilt = false;

  // Triangle AABBs, xyz min then xyz max. Hashing the whole box — not the
  // centroid, as the GPU original does — is what lets one large rigid face
  // collide correctly; a centroid hash only ever finds triangles about the
  // size of a cell.
  const triangleBounds = new Float32Array(triangleCount * 6);
  const cellStart = new Int32Array(hashTableSize + 1);
  const cellCursor = new Int32Array(hashTableSize);
  let sortedTriangles = new Int32Array(0);
  // Near list per particle: 0 = empty, ±(triangleIndex + 2); the sign is the
  // side of the face the particle was on at gather time.
  let nearTriangles = new Int32Array(0);
  let corrections = new Float32Array(0);
  const closest = new Float64Array(3);
  // Squared distance to each kept candidate, filled only once a particle has
  // more candidates than room.
  const nearGaps = new Float64Array(maxContacts);

  // Topology, built once from the triangle list: `neighbourStamp[v] === p + 1`
  // means v is in particle p's closed one-ring. Each particle rewrites its own
  // ring before gathering, and only particle p ever writes p + 1, so the marks
  // never need clearing and a candidate is rejected in three reads.
  const oneRings = buildOneRings(triangles);
  const neighbourStamp = new Int32Array(oneRings.vertexCount);

  const cellIndex = (coord: number): number => Math.floor(coord / cellSpacing);
  const restFar = (particle: number, vertex: number): boolean => {
    if (!restPositions || restMinDistance <= 0) return true;
    const dx = restPositions[vertex * 2] - restPositions[particle * 2];
    const dy = restPositions[vertex * 2 + 1] - restPositions[particle * 2 + 1];
    return dx * dx + dy * dy >= restMinDistance * restMinDistance;
  };

  const squaredGap = (positions: Float32Array, particle: number, tri: number): number => {
    const v0 = triangles[tri * 3] * 3;
    const v1 = triangles[tri * 3 + 1] * 3;
    const v2 = triangles[tri * 3 + 2] * 3;
    const px = positions[particle * 3];
    const py = positions[particle * 3 + 1];
    const pz = positions[particle * 3 + 2];
    closestPointOnTriangle(
      positions[v0], positions[v0 + 1], positions[v0 + 2],
      positions[v1], positions[v1 + 1], positions[v1 + 2],
      positions[v2], positions[v2 + 1], positions[v2 + 2],
      px, py, pz,
      closest,
    );
    const dx = px - closest[0], dy = py - closest[1], dz = pz - closest[2];
    return dx * dx + dy * dy + dz * dz;
  };

  const gather = (state: XpbdClothState): void => {
    const { positions, inverseMasses, count } = state;
    if (nearTriangles.length !== count * maxContacts) {
      nearTriangles = new Int32Array(count * maxContacts);
      corrections = new Float32Array(count * 3);
    }
    nearTriangles.fill(0);
    if (triangleCount === 0) return;

    if (!params.staticTriangles || !hashBuilt) {
      for (let t = 0; t < triangleCount; t += 1) {
        const a = triangles[t * 3] * 3;
        const b = triangles[t * 3 + 1] * 3;
        const c = triangles[t * 3 + 2] * 3;
        for (let axis = 0; axis < 3; axis += 1) {
          triangleBounds[t * 6 + axis] = Math.min(
            positions[a + axis],
            positions[b + axis],
            positions[c + axis],
          );
          triangleBounds[t * 6 + 3 + axis] = Math.max(
            positions[a + axis],
            positions[b + axis],
            positions[c + axis],
          );
        }
      }

      // Counting sort of (triangle, cell) entries over every cell each
      // triangle's box overlaps.
      cellStart.fill(0);
      let entryCount = 0;
      for (let t = 0; t < triangleCount; t += 1) {
        const x0 = cellIndex(triangleBounds[t * 6]);
        const y0 = cellIndex(triangleBounds[t * 6 + 1]);
        const z0 = cellIndex(triangleBounds[t * 6 + 2]);
        const x1 = cellIndex(triangleBounds[t * 6 + 3]);
        const y1 = cellIndex(triangleBounds[t * 6 + 4]);
        const z1 = cellIndex(triangleBounds[t * 6 + 5]);
        for (let xi = x0; xi <= x1; xi += 1) {
          for (let yi = y0; yi <= y1; yi += 1) {
            for (let zi = z0; zi <= z1; zi += 1) {
              cellStart[hashCoords(xi, yi, zi, hashTableSize) + 1] += 1;
              entryCount += 1;
            }
          }
        }
      }
      for (let i = 0; i < hashTableSize; i += 1) cellStart[i + 1] += cellStart[i];
      for (let i = 0; i < hashTableSize; i += 1) cellCursor[i] = cellStart[i];
      if (sortedTriangles.length < entryCount) sortedTriangles = new Int32Array(entryCount);
      for (let t = 0; t < triangleCount; t += 1) {
        const x0 = cellIndex(triangleBounds[t * 6]);
        const y0 = cellIndex(triangleBounds[t * 6 + 1]);
        const z0 = cellIndex(triangleBounds[t * 6 + 2]);
        const x1 = cellIndex(triangleBounds[t * 6 + 3]);
        const y1 = cellIndex(triangleBounds[t * 6 + 4]);
        const z1 = cellIndex(triangleBounds[t * 6 + 5]);
        for (let xi = x0; xi <= x1; xi += 1) {
          for (let yi = y0; yi <= y1; yi += 1) {
            for (let zi = z0; zi <= z1; zi += 1) {
              const h = hashCoords(xi, yi, zi, hashTableSize);
              sortedTriangles[cellCursor[h]] = t;
              cellCursor[h] += 1;
            }
          }
        }
      }

      hashBuilt = true;
    }

    for (let index = 0; index < count; index += 1) {
      // `apply` never moves a pinned particle, so it needs no contacts.
      if (inverseMasses[index] <= 0 || skipParticle?.(index)) continue;
      if (index < oneRings.vertexCount) {
        for (
          let slot = oneRings.start[index];
          slot < oneRings.start[index + 1];
          slot += 1
        ) {
          neighbourStamp[oneRings.vertices[slot]] = index + 1;
        }
      }
      const px = positions[index * 3];
      const py = positions[index * 3 + 1];
      const pz = positions[index * 3 + 2];
      const x0 = cellIndex(px - searchRadius);
      const y0 = cellIndex(py - searchRadius);
      const z0 = cellIndex(pz - searchRadius);
      const x1 = cellIndex(px + searchRadius);
      const y1 = cellIndex(py + searchRadius);
      const z1 = cellIndex(pz + searchRadius);
      let found = 0;
      let ranked = false;
      outer: for (let xi = x0; xi <= x1; xi += 1) {
        for (let yi = y0; yi <= y1; yi += 1) {
          for (let zi = z0; zi <= z1; zi += 1) {
            const h = hashCoords(xi, yi, zi, hashTableSize);
            for (let slot = cellStart[h]; slot < cellStart[h + 1]; slot += 1) {
              const tri = sortedTriangles[slot];
              if (
                px < triangleBounds[tri * 6] - searchRadius ||
                py < triangleBounds[tri * 6 + 1] - searchRadius ||
                pz < triangleBounds[tri * 6 + 2] - searchRadius ||
                px > triangleBounds[tri * 6 + 3] + searchRadius ||
                py > triangleBounds[tri * 6 + 4] + searchRadius ||
                pz > triangleBounds[tri * 6 + 5] + searchRadius
              ) {
                continue;
              }
              const v0 = triangles[tri * 3];
              const v1 = triangles[tri * 3 + 1];
              const v2 = triangles[tri * 3 + 2];
              // Topological neighbours: the triangles this particle is a
              // corner of, and every triangle sharing a vertex with one of
              // them. Holding those a thickness apart would fight the
              // distance constraints that own the same edges.
              const stamp = index + 1;
              if (
                neighbourStamp[v0] === stamp ||
                neighbourStamp[v1] === stamp ||
                neighbourStamp[v2] === stamp
              ) {
                continue;
              }
              // Different cells can alias to one hash bucket, so the same
              // triangle can come around again — a duplicate contact would
              // double its correction.
              let duplicate = false;
              for (let seen = 0; seen < found; seen += 1) {
                const entry = nearTriangles[index * maxContacts + seen];
                if (entry === tri + 2 || entry === -(tri + 2)) {
                  duplicate = true;
                  break;
                }
              }
              if (duplicate) continue;
              if (!restFar(index, v0) || !restFar(index, v1) || !restFar(index, v2)) {
                continue;
              }
              // Only `keepContacts: "nearest"` gets here with a full list.
              let write = found;
              if (found === maxContacts) {
                if (!ranked) {
                  ranked = true;
                  for (let k = 0; k < maxContacts; k += 1) {
                    const kept = Math.abs(nearTriangles[index * maxContacts + k]) - 2;
                    nearGaps[k] = squaredGap(positions, index, kept);
                  }
                }
                write = 0;
                for (let k = 1; k < maxContacts; k += 1) {
                  if (nearGaps[k] > nearGaps[write]) write = k;
                }
                const gap = squaredGap(positions, index, tri);
                if (gap >= nearGaps[write]) continue;
                nearGaps[write] = gap;
              }
              const nx =
                (positions[v1 * 3 + 1] - positions[v0 * 3 + 1]) *
                  (positions[v2 * 3 + 2] - positions[v0 * 3 + 2]) -
                (positions[v1 * 3 + 2] - positions[v0 * 3 + 2]) *
                  (positions[v2 * 3 + 1] - positions[v0 * 3 + 1]);
              const ny =
                (positions[v1 * 3 + 2] - positions[v0 * 3 + 2]) *
                  (positions[v2 * 3] - positions[v0 * 3]) -
                (positions[v1 * 3] - positions[v0 * 3]) *
                  (positions[v2 * 3 + 2] - positions[v0 * 3 + 2]);
              const nz =
                (positions[v1 * 3] - positions[v0 * 3]) *
                  (positions[v2 * 3 + 1] - positions[v0 * 3 + 1]) -
                (positions[v1 * 3 + 1] - positions[v0 * 3 + 1]) *
                  (positions[v2 * 3] - positions[v0 * 3]);
              const side =
                (px - positions[v0 * 3]) * nx +
                (py - positions[v0 * 3 + 1]) * ny +
                (pz - positions[v0 * 3 + 2]) * nz;
              nearTriangles[index * maxContacts + write] =
                side < 0 ? -(tri + 2) : tri + 2;
              if (found < maxContacts) found += 1;
              if (!keepNearest && found >= maxContacts) break outer;
            }
          }
        }
      }
    }
  };

  const applyFriction = (
    correction: Float64Array,
    normalX: number, normalY: number, normalZ: number,
    penetration: number,
    particleDeltaX: number, particleDeltaY: number, particleDeltaZ: number,
    surfaceDeltaX: number, surfaceDeltaY: number, surfaceDeltaZ: number,
  ): void => {
    if (friction <= 0 || penetration <= 0) return;
    const relX = particleDeltaX - surfaceDeltaX;
    const relY = particleDeltaY - surfaceDeltaY;
    const relZ = particleDeltaZ - surfaceDeltaZ;
    const normalDot = relX * normalX + relY * normalY + relZ * normalZ;
    const tx = relX - normalX * normalDot;
    const ty = relY - normalY * normalDot;
    const tz = relZ - normalZ * normalDot;
    const tLen = length3(tx, ty, tz);
    if (tLen <= 1e-6) return;
    const maxF = friction * penetration;
    const scale = -Math.min(tLen, maxF) / tLen;
    correction[0] += tx * scale;
    correction[1] += ty * scale;
    correction[2] += tz * scale;
  };

  const apply = (state: XpbdClothState): void => {
    const { positions, prevPositions, inverseMasses, count } = state;
    if (nearTriangles.length !== count * maxContacts || triangleCount === 0) return;
    corrections.fill(0);
    const correction = new Float64Array(3);

    for (let index = 0; index < count; index += 1) {
      if (inverseMasses[index] <= 0) continue;
      const px = positions[index * 3];
      const py = positions[index * 3 + 1];
      const pz = positions[index * 3 + 2];
      const pdx = px - prevPositions[index * 3];
      const pdy = py - prevPositions[index * 3 + 1];
      const pdz = pz - prevPositions[index * 3 + 2];
      const particleLayer = particleLayers ? particleLayers[index] : 0;

      for (let slot = 0; slot < maxContacts; slot += 1) {
        let encoded = nearTriangles[index * maxContacts + slot];
        if (encoded === 0) break;
        let sideness = 1;
        if (encoded < 0) {
          encoded = -encoded;
          sideness = -1;
        }
        const tri = encoded - 2;
        const triangleLayer = triangleLayers ? triangleLayers[tri] : 0;
        if (particleLayer < triangleLayer) continue;
        const sameLayer = particleLayer === triangleLayer;
        const v0 = triangles[tri * 3];
        const v1 = triangles[tri * 3 + 1];
        const v2 = triangles[tri * 3 + 2];
        const p0x = positions[v0 * 3], p0y = positions[v0 * 3 + 1], p0z = positions[v0 * 3 + 2];
        const p1x = positions[v1 * 3], p1y = positions[v1 * 3 + 1], p1z = positions[v1 * 3 + 2];
        const p2x = positions[v2 * 3], p2y = positions[v2 * 3 + 1], p2z = positions[v2 * 3 + 2];
        const d0x = p0x - prevPositions[v0 * 3];
        const d0y = p0y - prevPositions[v0 * 3 + 1];
        const d0z = p0z - prevPositions[v0 * 3 + 2];
        const d1x = p1x - prevPositions[v1 * 3];
        const d1y = p1y - prevPositions[v1 * 3 + 1];
        const d1z = p1z - prevPositions[v1 * 3 + 2];
        const d2x = p2x - prevPositions[v2 * 3];
        const d2y = p2y - prevPositions[v2 * 3 + 1];
        const d2z = p2z - prevPositions[v2 * 3 + 2];

        // Edge contacts: keep the particle `edgeThickness` off each edge.
        const edge = (
          ax: number, ay: number, az: number,
          bx: number, by: number, bz: number,
          adx: number, ady: number, adz: number,
          bdx: number, bdy: number, bdz: number,
        ): void => {
          const ex = bx - ax, ey = by - ay, ez = bz - az;
          const lenSq = ex * ex + ey * ey + ez * ez;
          if (lenSq < EPSILON) return;
          const len = Math.sqrt(lenSq);
          const projection = ((px - ax) * ex + (py - ay) * ey + (pz - az) * ez) / len;
          const clamped = Math.min(len, Math.max(0, projection));
          const cx = ax + (ex / len) * clamped;
          const cy = ay + (ey / len) * clamped;
          const cz = az + (ez / len) * clamped;
          const dx = px - cx, dy = py - cy, dz = pz - cz;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq >= edgeThickness * edgeThickness) return;
          const dist = Math.sqrt(distSq);
          if (dist < EPSILON) return;
          const penetration = edgeThickness - dist;
          if (penetration <= 0) return;
          const nx = dx / dist, ny = dy / dist, nz = dz / dist;
          correction[0] = nx * 0.5 * penetration;
          correction[1] = ny * 0.5 * penetration;
          correction[2] = nz * 0.5 * penetration;
          const tt = clamped / len;
          applyFriction(
            correction,
            nx, ny, nz,
            penetration,
            pdx, pdy, pdz,
            adx * (1 - tt) + bdx * tt,
            ady * (1 - tt) + bdy * tt,
            adz * (1 - tt) + bdz * tt,
          );
          corrections[index * 3] += correction[0];
          corrections[index * 3 + 1] += correction[1];
          corrections[index * 3 + 2] += correction[2];
        };
        edge(p0x, p0y, p0z, p1x, p1y, p1z, d0x, d0y, d0z, d1x, d1y, d1z);
        edge(p1x, p1y, p1z, p2x, p2y, p2z, d1x, d1y, d1z, d2x, d2y, d2z);
        edge(p2x, p2y, p2z, p0x, p0y, p0z, d2x, d2y, d2z, d0x, d0y, d0z);

        // Face contact: keep the particle `thickness` off the face, on the
        // side it was gathered on (same layer) or the outward side (layers).
        const normalFactor = sameLayer ? sideness : (outsideSign ? outsideSign[tri] : 1);
        let nx =
          (p1y - p0y) * (p2z - p0z) - (p1z - p0z) * (p2y - p0y);
        let ny =
          (p1z - p0z) * (p2x - p0x) - (p1x - p0x) * (p2z - p0z);
        let nz =
          (p1x - p0x) * (p2y - p0y) - (p1y - p0y) * (p2x - p0x);
        const nLen = length3(nx, ny, nz);
        // Degenerate relative to its own edges, so metres work like centimetres.
        const edgeSq =
          (p1x - p0x) ** 2 + (p1y - p0y) ** 2 + (p1z - p0z) ** 2 +
          (p2x - p0x) ** 2 + (p2y - p0y) ** 2 + (p2z - p0z) ** 2;
        if (nLen <= 1e-5 * edgeSq) continue;
        nx = (nx / nLen) * normalFactor;
        ny = (ny / nLen) * normalFactor;
        nz = (nz / nLen) * normalFactor;
        const planeDist = (px - p0x) * nx + (py - p0y) * ny + (pz - p0z) * nz;
        if (planeDist >= thickness) continue;
        closestPointOnTriangle(p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, px, py, pz, closest);
        const dx = px - closest[0], dy = py - closest[1], dz = pz - closest[2];
        const distSq = dx * dx + dy * dy + dz * dz;
        let dirX: number;
        let dirY: number;
        let dirZ: number;
        let penetration: number;
        if (planeDist < 0 && distSq <= planeDist * planeDist * 1.0001 + EPSILON) {
          // The particle is through the face, on the wrong side of the plane
          // for where it was gathered. Pushing away from the closest point —
          // the only move Seamer's shader knows — would push it deeper; the
          // gathered side is the memory of where it came from, so push it
          // back through along the face normal.
          penetration = thickness - planeDist;
          dirX = nx;
          dirY = ny;
          dirZ = nz;
        } else {
          if (distSq >= thickness * thickness) continue;
          const dist = Math.sqrt(distSq);
          if (dist < EPSILON) continue;
          penetration = thickness - dist;
          if (penetration <= 0) continue;
          dirX = dx / dist;
          dirY = dy / dist;
          dirZ = dz / dist;
        }
        correction[0] = dirX * 0.5 * penetration;
        correction[1] = dirY * 0.5 * penetration;
        correction[2] = dirZ * 0.5 * penetration;
        if (friction > 0) {
          // Barycentric surface velocity at the contact point.
          const e0x = p1x - p0x, e0y = p1y - p0y, e0z = p1z - p0z;
          const e1x = p2x - p0x, e1y = p2y - p0y, e1z = p2z - p0z;
          const wx = closest[0] - p0x, wy = closest[1] - p0y, wz = closest[2] - p0z;
          const d00 = e0x * e0x + e0y * e0y + e0z * e0z;
          const d01 = e0x * e1x + e0y * e1y + e0z * e1z;
          const d11 = e1x * e1x + e1y * e1y + e1z * e1z;
          const d20 = wx * e0x + wy * e0y + wz * e0z;
          const d21 = wx * e1x + wy * e1y + wz * e1z;
          const denom = d00 * d11 - d01 * d01;
          let bv = 0;
          let bw = 0;
          if (Math.abs(denom) > 1e-8) {
            bv = (d11 * d20 - d01 * d21) / denom;
            bw = (d00 * d21 - d01 * d20) / denom;
          }
          const bu = 1 - bv - bw;
          applyFriction(
            correction,
            dirX, dirY, dirZ,
            penetration,
            pdx, pdy, pdz,
            d0x * bu + d1x * bv + d2x * bw,
            d0y * bu + d1y * bv + d2y * bw,
            d0z * bu + d1z * bv + d2z * bw,
          );
        }
        corrections[index * 3] += correction[0];
        corrections[index * 3 + 1] += correction[1];
        corrections[index * 3 + 2] += correction[2];
      }
    }

    for (let index = 0; index < count; index += 1) {
      if (inverseMasses[index] <= 0) continue;
      positions[index * 3] += corrections[index * 3];
      positions[index * 3 + 1] += corrections[index * 3 + 1];
      positions[index * 3 + 2] += corrections[index * 3 + 2];
    }
  };

  return { gather, apply };
}
