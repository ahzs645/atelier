import { polygonArea } from "./polygon";
import type { Polyline, Vec2 } from "./vec2";

export type PlanarLine = { id: string; points: Polyline };

export type PlanarRegion = {
  /** Counter-clockwise in a y-up frame (positive `polygonArea`), without a repeated last point. */
  polygon: Vec2[];
  /** `sources[i]` is the id of the line that edge `i` → `i + 1` lies on. */
  sources: string[];
  area: number;
};

export type PlanarRegionOptions = {
  /** Points this close are one; a line that stops this short of another still meets it. Default 0.01. */
  tolerance?: number;
  /** Regions smaller than this are dropped. Default `tolerance²`. */
  minArea?: number;
};

type Segment = { a: Vec2; b: Vec2; source: string; cuts: number[] };

const EPSILON = 1e-12;

/** Where `point` falls along a segment, when it is within reach of it. */
function parameterOn(segment: Segment, point: Vec2, reach: number): number | null {
  const dx = segment.b.x - segment.a.x;
  const dy = segment.b.y - segment.a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < EPSILON) return null;
  const t = Math.min(1, Math.max(0, ((point.x - segment.a.x) * dx + (point.y - segment.a.y) * dy) / lengthSquared));
  return Math.hypot(segment.a.x + dx * t - point.x, segment.a.y + dy * t - point.y) <= reach ? t : null;
}

function cutEachOther(first: Segment, second: Segment, reach: number) {
  for (const point of [second.a, second.b]) {
    const t = parameterOn(first, point, reach);
    if (t !== null) first.cuts.push(t);
  }
  for (const point of [first.a, first.b]) {
    const t = parameterOn(second, point, reach);
    if (t !== null) second.cuts.push(t);
  }
  const rx = first.b.x - first.a.x;
  const ry = first.b.y - first.a.y;
  const sx = second.b.x - second.a.x;
  const sy = second.b.y - second.a.y;
  const denominator = rx * sy - ry * sx;
  // Parallel ones meet only where the ends above say they do.
  if (Math.abs(denominator) <= 1e-9 * Math.hypot(rx, ry) * Math.hypot(sx, sy)) return;
  const qx = second.a.x - first.a.x;
  const qy = second.a.y - first.a.y;
  const t = (qx * sy - qy * sx) / denominator;
  const u = (qx * ry - qy * rx) / denominator;
  if (t > 0 && t < 1 && u > 0 && u < 1) {
    first.cuts.push(t);
    second.cuts.push(u);
  }
}

/** Calls back once for every pair of segments whose boxes come within reach, by sweeping along x. */
function forNearbyPairs(segments: Segment[], reach: number, visit: (first: Segment, second: Segment) => void) {
  const boxes = segments
    .map((segment) => ({
      segment,
      minX: Math.min(segment.a.x, segment.b.x) - reach,
      maxX: Math.max(segment.a.x, segment.b.x) + reach,
      minY: Math.min(segment.a.y, segment.b.y) - reach,
      maxY: Math.max(segment.a.y, segment.b.y) + reach,
    }))
    .sort((left, right) => left.minX - right.minX);
  let active: typeof boxes = [];
  for (const box of boxes) {
    active = active.filter((other) => other.maxX >= box.minX);
    for (const other of active) {
      if (other.minY <= box.maxY && other.maxY >= box.minY) visit(other.segment, box.segment);
    }
    active.push(box);
  }
}

/** Gives points within reach of each other the same index. */
function pointIndexer(reach: number) {
  const points: Vec2[] = [];
  const cells = new Map<string, number[]>();
  const indexOf = (point: Vec2) => {
    const cx = Math.floor(point.x / reach);
    const cy = Math.floor(point.y / reach);
    let best = -1;
    let bestDistance = reach;
    for (let x = cx - 1; x <= cx + 1; x += 1) {
      for (let y = cy - 1; y <= cy + 1; y += 1) {
        for (const index of cells.get(`${x},${y}`) ?? []) {
          const distance = Math.hypot(points[index].x - point.x, points[index].y - point.y);
          if (distance <= bestDistance) {
            best = index;
            bestDistance = distance;
          }
        }
      }
    }
    if (best >= 0) return best;
    const index = points.push({ x: point.x, y: point.y }) - 1;
    const key = `${cx},${cy}`;
    const cell = cells.get(key);
    if (cell) cell.push(index);
    else cells.set(key, [index]);
    return index;
  };
  return { points, indexOf };
}

type Edge = { from: number; to: number; source: string };

/**
 * Walks every face of the graph. Half-edge `2i` runs along edge `i`, `2i + 1`
 * back. `faceOf` says which walk each half-edge belongs to.
 */
function walkFaces(edges: Edge[], points: Vec2[]) {
  const tail = (half: number) => (half % 2 === 0 ? edges[half >> 1].from : edges[half >> 1].to);
  const head = (half: number) => tail(half ^ 1);
  const leaving = new Map<number, Array<{ half: number; angle: number }>>();
  for (let half = 0; half < edges.length * 2; half += 1) {
    const from = points[tail(half)];
    const to = points[head(half)];
    const entry = { half, angle: Math.atan2(to.y - from.y, to.x - from.x) };
    const list = leaving.get(tail(half));
    if (list) list.push(entry);
    else leaving.set(tail(half), [entry]);
  }
  const next = new Array<number>(edges.length * 2);
  for (const list of leaving.values()) {
    list.sort((left, right) => left.angle - right.angle);
    // Arriving on the twin of `list[i]`, the tightest left-hand face leaves by the one clockwise of it.
    list.forEach((entry, index) => {
      next[entry.half ^ 1] = list[(index + list.length - 1) % list.length].half;
    });
  }
  const faceOf = new Array<number>(edges.length * 2).fill(-1);
  const faces: number[][] = [];
  for (let start = 0; start < faceOf.length; start += 1) {
    if (faceOf[start] >= 0) continue;
    const face: number[] = [];
    for (let half = start; faceOf[half] < 0; half = next[half]) {
      faceOf[half] = faces.length;
      face.push(half);
    }
    faces.push(face);
  }
  return { faces, faceOf, tail };
}

/**
 * Every area the lines enclose, whether they were drawn end to end or only
 * cross. Lines that lead nowhere, and lines joining two otherwise separate
 * loops, bound nothing and are left out.
 *
 * An area with a separate loop inside it is returned whole, hole included; the
 * loop is returned as an area of its own.
 */
export function planarRegions(lines: readonly PlanarLine[], options: PlanarRegionOptions = {}): PlanarRegion[] {
  const reach = options.tolerance ?? 0.01;
  const minArea = options.minArea ?? reach * reach;
  const segments: Segment[] = [];
  for (const line of lines) {
    for (let index = 1; index < line.points.length; index += 1) {
      const a = line.points[index - 1];
      const b = line.points[index];
      if (Math.hypot(b.x - a.x, b.y - a.y) > EPSILON) segments.push({ a, b, source: line.id, cuts: [0, 1] });
    }
  }
  forNearbyPairs(segments, reach, (first, second) => cutEachOther(first, second, reach));

  const { points, indexOf } = pointIndexer(reach);
  // Ends come first, so that corners stay exactly where they were drawn.
  for (const segment of segments) {
    indexOf(segment.a);
    indexOf(segment.b);
  }
  const edgesByEnds = new Map<string, Edge>();
  for (const { a, b, source, cuts } of segments) {
    cuts.sort((left, right) => left - right);
    let previous = indexOf(a);
    for (const t of cuts) {
      const index = indexOf({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      if (index === previous) continue;
      const key = index < previous ? `${index},${previous}` : `${previous},${index}`;
      // Two lines on top of each other are one edge.
      if (!edgesByEnds.has(key)) edgesByEnds.set(key, { from: previous, to: index, source });
      previous = index;
    }
  }

  // An edge with the same face on both sides separates nothing.
  let edges = [...edgesByEnds.values()];
  let walked = walkFaces(edges, points);
  for (;;) {
    const kept = edges.filter((_, index) => walked.faceOf[index * 2] !== walked.faceOf[index * 2 + 1]);
    if (kept.length === edges.length) break;
    edges = kept;
    walked = walkFaces(edges, points);
  }

  return walked.faces
    .map((face) => {
      const polygon = face.map((half) => ({ ...points[walked.tail(half)] }));
      return { polygon, sources: face.map((half) => edges[half >> 1].source), area: polygonArea(polygon) };
    })
    .filter((region) => region.polygon.length > 2 && region.area > minArea);
}
