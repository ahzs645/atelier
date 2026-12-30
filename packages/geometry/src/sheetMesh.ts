import Delaunator from "delaunator";
import { pointInPolygon } from "./polygon";
import type { Polyline, Vec2 } from "./vec2";

export interface SheetMeshInput {
  outer: Polyline;
  holes?: Polyline[];
  /** Lines the mesh must follow, such as creases. They may cross; the parts off the sheet are ignored. */
  lines?: ReadonlyArray<readonly [Vec2, Vec2]>;
  /** Length of a typical edge. */
  spacing: number;
  /** How far the mesh may cut across a sampled curve of the outline. Default spacing / 80. */
  tolerance?: number;
}

export interface SheetMesh {
  /** Flat vertices, xy per vertex. */
  rest: Float64Array;
  /** Wound anticlockwise in x right, y up. */
  triangles: Uint32Array;
  /** The outline first, then each hole, in the direction they were given. */
  boundaryLoops: number[][];
  /** For each input line, the mesh edges that lie on it, end to end. */
  lines: Array<Array<[number, number]>>;
}

/** Splits of a constrained edge before the outline is called unmeshable. */
const MAX_ROUNDS = 24;

/**
 * Mesh a flat sheet evenly enough to be bent: near-equilateral triangles inside,
 * an outline kept to a tolerance, and an unbroken run of edges along each line.
 */
export function meshSheet(input: SheetMeshInput): SheetMesh {
  const { outer, holes = [], spacing } = input;
  if (!(spacing > 0)) throw new Error("meshSheet: spacing must be positive");
  const tolerance = input.tolerance ?? spacing / 80;
  // Edges this short keep the lattice, which stays 0.6 clear, out of their circles.
  const pitch = spacing * 0.8;

  const points: Vec2[] = [];
  const indexByKey = new Map<string, number>();
  const add = (point: Vec2): number => {
    const [column, row] = [Math.round(point.x * 1e6), Math.round(point.y * 1e6)];
    // One point worked out two ways may round to either side, and must not become two.
    for (const dx of [0, -1, 1]) {
      for (const dy of [0, -1, 1]) {
        const found = indexByKey.get(`${column + dx},${row + dy}`);
        if (found !== undefined) return found;
      }
    }
    const index = points.length;
    indexByKey.set(`${column},${row}`, index);
    points.push({ x: point.x, y: point.y });
    return index;
  };
  const between = (a: Vec2, b: Vec2, t: number): Vec2 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const chain = (corners: Vec2[]): number[] => {
    const indices = [add(corners[0])];
    for (let i = 1; i < corners.length; i += 1) {
      const steps = Math.max(1, Math.ceil(distance(corners[i - 1], corners[i]) / pitch));
      for (let step = 1; step <= steps; step += 1) {
        const index = add(step === steps ? corners[i] : between(corners[i - 1], corners[i], step / steps));
        if (index !== indices[indices.length - 1]) indices.push(index);
      }
    }
    return indices;
  };

  const inside = (point: Vec2) => pointInPolygon(point, outer) && !holes.some((hole) => pointInPolygon(point, hole));
  const loops = [outer, ...holes];
  const spans = (input.lines ?? []).map((line) => spansInside(line, loops, inside));
  // Where a line meets the outline the outline needs a vertex.
  const joints = spans.flat(2);
  const chains = [
    ...loops.map((loop) => chain(simplifyLoop(withPoints(loop, joints), joints, tolerance, pitch))),
    ...spans.flatMap((parts, line) => parts.map((part) =>
      chain(withCrossings(part, spans.filter((_, other) => other !== line).flat())))),
  ];

  const lattice = latticePoints(outer, spacing).filter((point) => inside(point) &&
    chains.every((indices) => indices.every((index, i) =>
      distance(points[index], point) >= spacing * 0.6 &&
      (i === 0 || distanceToSegment(point, points[indices[i - 1]], points[index]) >= spacing * 0.45))));
  for (const point of lattice) add(point);

  let mesh = delaunay(points);
  for (let round = 0; ; round += 1) {
    let missing = false;
    for (const indices of chains) {
      for (let i = indices.length - 1; i > 0; i -= 1) {
        const [a, b] = [indices[i - 1], indices[i]];
        if (mesh.edges.has(edgeKey(a, b))) continue;
        missing = true;
        const middle = add(between(points[a], points[b], 0.5));
        if (middle !== a && middle !== b) indices.splice(i, 0, middle);
      }
    }
    if (!missing) break;
    if (round >= MAX_ROUNDS) throw new Error("meshSheet: the outline crosses itself or is too fine to mesh");
    mesh = delaunay(points);
  }

  const kept: number[] = [];
  for (let i = 0; i < mesh.triangles.length; i += 3) {
    const [a, b, c] = [mesh.triangles[i], mesh.triangles[i + 1], mesh.triangles[i + 2]];
    const [p, q, r] = [points[a], points[b], points[c]];
    if (!inside({ x: (p.x + q.x + r.x) / 3, y: (p.y + q.y + r.y) / 3 })) continue;
    const area = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    if (Math.abs(area) < 1e-9 * spacing * spacing) continue;
    if (area > 0) kept.push(a, b, c);
    else kept.push(a, c, b);
  }

  const renumbered = new Int32Array(points.length).fill(-1);
  const rest: number[] = [];
  const vertex = (index: number) => {
    if (renumbered[index] === -1) {
      renumbered[index] = rest.length / 2;
      rest.push(points[index].x, points[index].y);
    }
    return renumbered[index];
  };
  const triangles = Uint32Array.from(kept, vertex);
  let at = loops.length;
  return {
    rest: Float64Array.from(rest),
    triangles,
    boundaryLoops: chains.slice(0, loops.length).map((indices) => {
      const loop = indices.map(vertex);
      if (loop[0] === loop[loop.length - 1]) loop.pop();
      return loop;
    }),
    lines: spans.map((parts) => parts.flatMap(() => {
      const indices = chains[at];
      at += 1;
      return indices.slice(1).map((index, i): [number, number] => [vertex(indices[i]), vertex(index)]);
    })),
  };
}

function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distanceToSegment(point: Vec2, a: Vec2, b: Vec2): number {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const length = dx * dx + dy * dy;
  const t = length > 0 ? Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
  return Math.hypot(point.x - a.x - dx * t, point.y - a.y - dy * t);
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function delaunay(points: Vec2[]) {
  const coordinates = new Float64Array(points.length * 2);
  points.forEach((point, index) => coordinates.set([point.x, point.y], index * 2));
  const { triangles } = new Delaunator(coordinates);
  const edges = new Set<string>();
  for (let i = 0; i < triangles.length; i += 3) {
    for (let corner = 0; corner < 3; corner += 1) {
      edges.add(edgeKey(triangles[i + corner], triangles[i + ((corner + 1) % 3)]));
    }
  }
  return { triangles, edges };
}

/** The stretches of a line that lie on the sheet. */
function spansInside(line: readonly [Vec2, Vec2], loops: Polyline[], inside: (point: Vec2) => boolean) {
  const [from, to] = line;
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return [];
  const cuts = [0, 1];
  for (const loop of loops) {
    loop.forEach((a, index) => {
      const b = loop[(index + 1) % loop.length];
      const [ex, ey] = [b.x - a.x, b.y - a.y];
      const cross = dx * ey - dy * ex;
      if (Math.abs(cross) < 1e-12) return;
      const t = ((a.x - from.x) * ey - (a.y - from.y) * ex) / cross;
      const u = ((a.x - from.x) * dy - (a.y - from.y) * dx) / cross;
      if (t > 0 && t < 1 && u > -1e-9 && u < 1 + 1e-9) cuts.push(t);
    });
  }
  cuts.sort((a, b) => a - b);
  const at = (t: number): Vec2 => ({ x: from.x + dx * t, y: from.y + dy * t });
  const spans: Array<[Vec2, Vec2]> = [];
  for (let i = 1; i < cuts.length; i += 1) {
    if ((cuts[i] - cuts[i - 1]) * length < 1e-6 || !inside(at((cuts[i] + cuts[i - 1]) / 2))) continue;
    const last = spans[spans.length - 1];
    if (last && distance(last[1], at(cuts[i - 1])) < 1e-9) last[1] = at(cuts[i]);
    else spans.push([at(cuts[i - 1]), at(cuts[i])]);
  }
  return spans;
}

/** A straight run with a corner wherever another cuts it. */
function withCrossings([from, to]: readonly [Vec2, Vec2], others: ReadonlyArray<readonly [Vec2, Vec2]>): Vec2[] {
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  const cuts = others.flatMap(([a, b]) => {
    const [ex, ey] = [b.x - a.x, b.y - a.y];
    const cross = dx * ey - dy * ex;
    if (Math.abs(cross) < 1e-12) return [];
    const t = ((a.x - from.x) * ey - (a.y - from.y) * ex) / cross;
    const u = ((a.x - from.x) * dy - (a.y - from.y) * dx) / cross;
    return t > 1e-6 && t < 1 - 1e-6 && u > -1e-6 && u < 1 + 1e-6 ? [t] : [];
  });
  return [from, ...cuts.sort((a, b) => a - b).map((t) => ({ x: from.x + dx * t, y: from.y + dy * t })), to];
}

/** A loop with a corner wherever one of the points lies on it. */
function withPoints(loop: Polyline, points: Vec2[]): Vec2[] {
  return loop.flatMap((corner, index) => {
    const next = loop[(index + 1) % loop.length];
    const on = points
      .filter((point) => distanceToSegment(point, corner, next) < 1e-6 &&
        distance(point, corner) > 1e-6 && distance(point, next) > 1e-6)
      .sort((a, b) => distance(a, corner) - distance(b, corner));
    return [corner, ...on];
  });
}

/** Drop the samples of a curve that a chord stands in for, keeping corners. Closed: ends where it starts. */
function simplifyLoop(loop: Vec2[], keep: Vec2[], tolerance: number, pitch: number): Vec2[] {
  const count = loop.length;
  const fixed = loop.map((point, index) => {
    const [before, after] = [loop[(index + count - 1) % count], loop[(index + 1) % count]];
    const turn = Math.atan2(
      (point.x - before.x) * (after.y - point.y) - (point.y - before.y) * (after.x - point.x),
      (point.x - before.x) * (after.x - point.x) + (point.y - before.y) * (after.y - point.y),
    );
    return Math.abs(turn) > Math.PI / 12 || keep.some((other) => distance(other, point) < 1e-6);
  });
  let first = fixed.indexOf(true);
  if (first === -1) {
    // A smooth loop has no corner to start from; any three points hold it open.
    first = 0;
    for (const third of [0, 1, 2]) fixed[Math.floor((third * count) / 3)] = true;
  }
  const result = [loop[first]];
  let from = first;
  for (let step = 1; step <= count; step += 1) {
    if (!fixed[(first + step) % count]) continue;
    const run = Array.from({ length: first + step - from + 1 }, (_, i) => loop[(from + i) % count]);
    result.push(...simplifyRun(run, tolerance, pitch).slice(1));
    from = first + step;
  }
  return result;
}

/** Take chords as long as the tolerance and the pitch allow, one after another. */
function simplifyRun(run: Vec2[], tolerance: number, pitch: number): Vec2[] {
  const result = [run[0]];
  let from = 0;
  while (from < run.length - 1) {
    let to = from + 1;
    while (
      to + 1 < run.length && distance(run[from], run[to + 1]) <= pitch &&
      run.slice(from + 1, to + 1).every((point) => distanceToSegment(point, run[from], run[to + 1]) <= tolerance)
    ) to += 1;
    result.push(run[to]);
    from = to;
  }
  return result;
}

/** Corners of an equilateral lattice centred on the outline's box. */
function latticePoints(outer: Polyline, spacing: number): Vec2[] {
  const xs = outer.map((point) => point.x);
  const ys = outer.map((point) => point.y);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const rise = (spacing * Math.sqrt(3)) / 2;
  const rows = Math.floor((maxY - minY) / rise);
  const columns = Math.floor((maxX - minX) / spacing);
  const [startX, startY] = [(minX + maxX - columns * spacing) / 2, (minY + maxY - rows * rise) / 2];
  const points: Vec2[] = [];
  for (let row = 0; row <= rows; row += 1) {
    for (let column = -1; column <= columns; column += 1) {
      points.push({ x: startX + (column + (row % 2) / 2) * spacing, y: startY + row * rise });
    }
  }
  return points;
}
