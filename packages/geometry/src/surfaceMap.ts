import type { Polyline, Vec2 } from "./vec2";

export type Vec3 = [number, number, number];

/** A place on a sheet that does not depend on how the sheet is posed. */
export interface SurfaceAddress {
  /** Triangle number, not an offset into the index array. */
  triangle: number;
  bary: Vec3;
}

export interface SurfaceFrame {
  address: SurfaceAddress;
  position: Vec3;
  /** Unit normal of the front side, whichever side was asked for. */
  normal: Vec3;
  /** Change of position per document unit in x and in y. */
  du: Vec3;
  dv: Vec3;
}

export interface SurfaceMapInput {
  /** Flat vertices, xy per vertex, in document units. */
  rest: ArrayLike<number>;
  triangles: ArrayLike<number>;
  /** Posed vertices, xyz per vertex, in any one length unit. */
  positions: ArrayLike<number>;
  /** Unit vertex normals. Computed from the pose when left out. */
  normals?: ArrayLike<number>;
  /** Full thickness, in the unit of `positions`; one value or one per vertex. */
  thickness?: number | ArrayLike<number>;
}

export interface SurfaceSideOptions {
  /** 1 front skin, 0 mid-surface (default), -1 back skin. */
  side?: number;
  /** Distance to stand clear of the chosen skin, away from the sheet. */
  lift?: number;
}

export interface DrapedLine {
  /** xyz pairs, one straight piece per triangle crossed. */
  segments: Float32Array;
  /** For each piece, the segment of the input line it came from. */
  source: Uint32Array;
}

const INSIDE_TOLERANCE = 1e-7;

/**
 * A flat sheet and one pose of it, linked both ways.
 *
 * The flat vertices anchor every lookup, so it holds however far the sheet is
 * folded, and a change of pose costs only {@link setPose}. Skins are the ones a
 * renderer draws, each vertex moved along its own normal, so a point asked for
 * here lies on the triangles on screen.
 */
export class SurfaceMap {
  readonly rest: Float64Array;
  readonly triangles: Uint32Array;
  readonly positions: Float64Array;
  readonly normals: Float64Array;

  private readonly halfThickness: Float64Array;
  private readonly visited: Uint32Array;
  private visit = 0;

  private cellSize = 1;
  private minX = 0;
  private minY = 0;
  private columns = 1;
  private rows = 1;
  /** Triangles by grid cell: those of cell c are cellItems[cellStart[c]..cellStart[c + 1]]. */
  private cellStart = new Uint32Array(0);
  private cellItems = new Uint32Array(0);

  constructor(input: SurfaceMapInput) {
    const { thickness = 0 } = input;
    this.rest = Float64Array.from(input.rest);
    this.triangles = Uint32Array.from(input.triangles);
    const vertexCount = this.rest.length / 2;
    if (input.positions.length !== vertexCount * 3) {
      throw new Error("SurfaceMap: rest and positions describe different vertex counts");
    }
    this.halfThickness = Float64Array.from({ length: vertexCount }, (_, i) =>
      (typeof thickness === "number" ? thickness : thickness[i]) / 2);
    this.positions = new Float64Array(vertexCount * 3);
    this.normals = new Float64Array(vertexCount * 3);
    this.visited = new Uint32Array(this.triangles.length / 3);
    this.setPose(input.positions, input.normals);
    this.buildGrid();
  }

  /** Move the sheet. The flat side and its index are untouched. */
  setPose(positions: ArrayLike<number>, normals?: ArrayLike<number>): void {
    if (positions.length !== this.positions.length) {
      throw new Error("SurfaceMap: a pose must keep the vertex count");
    }
    this.positions.set(positions);
    if (normals) this.normals.set(normals);
    else this.computeNormals();
  }

  /** The triangle covering a document point, or null when it is off the sheet. */
  locate(point: Vec2): SurfaceAddress | null {
    const cell = this.row(point.y) * this.columns + this.column(point.x);
    let best: SurfaceAddress | null = null;
    let bestInside = -INSIDE_TOLERANCE;
    for (let i = this.cellStart[cell]; i < this.cellStart[cell + 1]; i += 1) {
      const triangle = this.cellItems[i];
      const bary = this.barycentric(triangle, point);
      if (!bary) continue;
      const inside = Math.min(bary[0], bary[1], bary[2]);
      if (inside >= 0) return { triangle, bary };
      if (inside > bestInside) {
        bestInside = inside;
        best = { triangle, bary };
      }
    }
    return best;
  }

  /**
   * Like {@link locate}, but a point off the sheet continues the triangle it is
   * least outside of. Null only when the sheet has no usable triangle. Off the
   * sheet this reads every triangle.
   */
  locateNearest(point: Vec2): SurfaceAddress | null {
    const found = this.locate(point);
    if (found) return found;
    let best: SurfaceAddress | null = null;
    let bestInside = -Infinity;
    for (let triangle = 0; triangle < this.triangles.length / 3; triangle += 1) {
      const bary = this.barycentric(triangle, point);
      if (!bary) continue;
      const inside = Math.min(bary[0], bary[1], bary[2]);
      if (inside > bestInside) {
        bestInside = inside;
        best = { triangle, bary };
      }
    }
    return best;
  }

  /** Document point to position, normal and local axes. Null off the sheet. */
  frameAt(point: Vec2, options?: SurfaceSideOptions): SurfaceFrame | null {
    const address = this.locate(point);
    return address && this.frame(address, options);
  }

  frame(address: SurfaceAddress, options: SurfaceSideOptions = {}): SurfaceFrame {
    const { side = 0, lift = 0 } = options;
    const offset = address.triangle * 3;
    const vertices = [this.triangles[offset], this.triangles[offset + 1], this.triangles[offset + 2]];
    // Offset the vertices and then interpolate, as a drawn skin does.
    const corners = vertices.map((vertex) => {
      const height = side * this.halfThickness[vertex] + (side < 0 ? -lift : lift);
      return [0, 1, 2].map((axis) =>
        this.positions[vertex * 3 + axis] + this.normals[vertex * 3 + axis] * height);
    });
    const position: Vec3 = [0, 0, 0];
    const normal: Vec3 = [0, 0, 0];
    for (let corner = 0; corner < 3; corner += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        position[axis] += corners[corner][axis] * address.bary[corner];
        normal[axis] += this.normals[vertices[corner] * 3 + axis] * address.bary[corner];
      }
    }
    normalizeInPlace(normal);

    const [a, b, c] = vertices.map((vertex) => vertex * 2);
    const ax = this.rest[b] - this.rest[a];
    const ay = this.rest[b + 1] - this.rest[a + 1];
    const bx = this.rest[c] - this.rest[a];
    const by = this.rest[c + 1] - this.rest[a + 1];
    const determinant = ax * by - bx * ay;
    const du: Vec3 = [0, 0, 0];
    const dv: Vec3 = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      const first = corners[1][axis] - corners[0][axis];
      const second = corners[2][axis] - corners[0][axis];
      du[axis] = (first * by - second * ay) / determinant;
      dv[axis] = (second * ax - first * bx) / determinant;
    }
    return { address, position, normal, du, dv };
  }

  /**
   * A ray hit back to the document. `triangle` and `bary` are what three.js
   * reports as `faceIndex` and `barycoord` for a mesh drawn from `triangles`.
   */
  docAt(triangle: number, bary: ArrayLike<number>): Vec2 {
    let x = 0;
    let y = 0;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = this.triangles[triangle * 3 + corner] * 2;
      x += this.rest[vertex] * bary[corner];
      y += this.rest[vertex + 1] * bary[corner];
    }
    return { x, y };
  }

  /**
   * Lay a document line on the sheet, split wherever it crosses a mesh edge.
   * Sampling the line instead would cut through the material at every bend.
   * Parts of the line that are off the sheet are left out.
   */
  drape(line: Polyline, options?: SurfaceSideOptions): DrapedLine {
    const segments: number[] = [];
    const source: number[] = [];
    for (let index = 0; index + 1 < line.length; index += 1) {
      const from = line[index];
      const to = line[index + 1];
      const at = (t: number): Vec2 => ({
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t,
      });
      let covered = 0;
      for (const [start, end, triangle] of this.crossings(from, to)) {
        // A run along a shared edge is reported by both triangles.
        const begin = Math.max(start, covered);
        if (end - begin < 1e-9) continue;
        for (const t of [begin, end]) {
          const bary = this.barycentric(triangle, at(t));
          if (bary) segments.push(...this.frame({ triangle, bary }, options).position);
        }
        source.push(index);
        covered = end;
      }
    }
    return { segments: Float32Array.from(segments), source: Uint32Array.from(source) };
  }

  /** Read a per-vertex result, such as strain or a gap, at a document point. */
  sample(field: ArrayLike<number>, point: Vec2): number | null {
    const address = this.locate(point);
    if (!address) return null;
    let value = 0;
    for (let corner = 0; corner < 3; corner += 1) {
      value += field[this.triangles[address.triangle * 3 + corner]] * address.bary[corner];
    }
    return value;
  }

  /**
   * Posed length over flat length in the two principal directions of every
   * triangle, larger first. Both are 1 where the sheet is only bent.
   */
  principalStretch(): Float32Array {
    const count = this.triangles.length / 3;
    const stretch = new Float32Array(count * 2);
    const bary: Vec3 = [1 / 3, 1 / 3, 1 / 3];
    for (let triangle = 0; triangle < count; triangle += 1) {
      const { du, dv } = this.frame({ triangle, bary });
      const [large, small] = principalStretches(dot3(du, du), dot3(du, dv), dot3(dv, dv));
      stretch[triangle * 2] = large;
      stretch[triangle * 2 + 1] = small;
    }
    return stretch;
  }

  private crossings(from: Vec2, to: Vec2): Array<[number, number, number]> {
    const found: Array<[number, number, number]> = [];
    this.visit += 1;
    const lastRow = this.row(Math.max(from.y, to.y));
    const lastColumn = this.column(Math.max(from.x, to.x));
    for (let row = this.row(Math.min(from.y, to.y)); row <= lastRow; row += 1) {
      for (let column = this.column(Math.min(from.x, to.x)); column <= lastColumn; column += 1) {
        const cell = row * this.columns + column;
        for (let i = this.cellStart[cell]; i < this.cellStart[cell + 1]; i += 1) {
          const triangle = this.cellItems[i];
          if (this.visited[triangle] === this.visit) continue;
          this.visited[triangle] = this.visit;
          const first = this.barycentric(triangle, from);
          const last = this.barycentric(triangle, to);
          if (!first || !last) continue;
          let start = 0;
          let end = 1;
          for (let corner = 0; corner < 3; corner += 1) {
            const change = last[corner] - first[corner];
            if (Math.abs(change) < 1e-14) {
              if (first[corner] < -1e-9) end = -1;
            } else if (change > 0) {
              start = Math.max(start, -first[corner] / change);
            } else {
              end = Math.min(end, -first[corner] / change);
            }
          }
          if (end - start > 1e-9) found.push([start, end, triangle]);
        }
      }
    }
    return found.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  }

  private barycentric(triangle: number, point: Vec2): Vec3 | null {
    const a = this.triangles[triangle * 3] * 2;
    const b = this.triangles[triangle * 3 + 1] * 2;
    const c = this.triangles[triangle * 3 + 2] * 2;
    const ax = this.rest[b] - this.rest[a];
    const ay = this.rest[b + 1] - this.rest[a + 1];
    const bx = this.rest[c] - this.rest[a];
    const by = this.rest[c + 1] - this.rest[a + 1];
    const px = point.x - this.rest[a];
    const py = point.y - this.rest[a + 1];
    const determinant = ax * by - bx * ay;
    if (Math.abs(determinant) < 1e-12) return null;
    const v = (px * by - bx * py) / determinant;
    const w = (ax * py - px * ay) / determinant;
    return [1 - v - w, v, w];
  }

  private computeNormals(): void {
    const { normals, positions, triangles } = this;
    normals.fill(0);
    for (let offset = 0; offset < triangles.length; offset += 3) {
      const a = triangles[offset] * 3;
      const b = triangles[offset + 1] * 3;
      const c = triangles[offset + 2] * 3;
      const normal = cross3(
        [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]],
        [positions[c] - positions[a], positions[c + 1] - positions[a + 1], positions[c + 2] - positions[a + 2]],
      );
      for (const vertex of [a, b, c]) {
        for (let axis = 0; axis < 3; axis += 1) normals[vertex + axis] += normal[axis];
      }
    }
    for (let i = 0; i < normals.length; i += 3) {
      const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
      for (let axis = 0; axis < 3; axis += 1) normals[i + axis] /= length;
    }
  }

  private buildGrid(): void {
    const { rest, triangles } = this;
    let maxX = -Infinity;
    let maxY = -Infinity;
    this.minX = Infinity;
    this.minY = Infinity;
    for (let i = 0; i < rest.length; i += 2) {
      this.minX = Math.min(this.minX, rest[i]);
      maxX = Math.max(maxX, rest[i]);
      this.minY = Math.min(this.minY, rest[i + 1]);
      maxY = Math.max(maxY, rest[i + 1]);
    }
    const count = triangles.length / 3;
    const width = Math.max(0, maxX - this.minX);
    const height = Math.max(0, maxY - this.minY);
    this.cellSize = Math.max(1e-6, Math.sqrt((width * height) / Math.max(1, count)) * 1.5);
    this.columns = Math.max(1, Math.ceil(width / this.cellSize));
    this.rows = Math.max(1, Math.ceil(height / this.cellSize));

    const forEachCell = (visit: (cell: number, triangle: number) => void) => {
      for (let triangle = 0; triangle < count; triangle += 1) {
        const corners = [0, 1, 2].map((corner) => triangles[triangle * 3 + corner] * 2);
        const xs = corners.map((vertex) => rest[vertex]);
        const ys = corners.map((vertex) => rest[vertex + 1]);
        const lastColumn = this.column(Math.max(...xs));
        const lastRow = this.row(Math.max(...ys));
        for (let row = this.row(Math.min(...ys)); row <= lastRow; row += 1) {
          for (let column = this.column(Math.min(...xs)); column <= lastColumn; column += 1) {
            visit(row * this.columns + column, triangle);
          }
        }
      }
    };
    const start = new Uint32Array(this.columns * this.rows + 1);
    forEachCell((cell) => { start[cell + 1] += 1; });
    for (let cell = 1; cell < start.length; cell += 1) start[cell] += start[cell - 1];
    const items = new Uint32Array(start[start.length - 1]);
    const next = start.slice();
    forEachCell((cell, triangle) => {
      items[next[cell]] = triangle;
      next[cell] += 1;
    });
    this.cellStart = start;
    this.cellItems = items;
  }

  private column(x: number): number {
    return Math.min(this.columns - 1, Math.max(0, Math.floor((x - this.minX) / this.cellSize)));
  }

  private row(y: number): number {
    return Math.min(this.rows - 1, Math.max(0, Math.floor((y - this.minY) / this.cellSize)));
  }
}

/** Singular values of a 2D-to-3D map from its metric [E F; F G], larger first. */
export function principalStretches(e: number, f: number, g: number): [number, number] {
  const mean = (e + g) / 2;
  const spread = Math.hypot((e - g) / 2, f);
  return [Math.sqrt(mean + spread), Math.sqrt(Math.max(0, mean - spread))];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalizeInPlace(vector: Vec3): void {
  const length = Math.hypot(vector[0], vector[1], vector[2]) || 1;
  vector[0] /= length;
  vector[1] /= length;
  vector[2] /= length;
}
