import { triangulate } from "./triangulate";
import type { Polyline, Vec2 } from "./vec2";
import type { Vec3 } from "./surfaceMap";

/** One stretch of a bend. `length` 0 is a sharp crease. */
export interface BendSpan {
  length: number;
  /** Turn over the stretch, in radians. Positive turns towards the front side. */
  turn: number;
}

/**
 * A sheet curved in one direction only, the way stiff sheet rolls: straight
 * along its rulings and unstretched across them.
 */
export interface SheetBend {
  /** The flat point that stays where it is, and level on the side towards `angle`. */
  origin: Vec2;
  /** Direction across the rulings, in radians from +x towards +y. */
  angle: number;
  /** Where the first span begins, measured from `origin` along `angle`. */
  start: number;
  /** Consecutive stretches. The sheet is flat before the first and after the last. */
  spans: readonly BendSpan[];
}

export interface BentPoint {
  /** x, height above the flat sheet, y. */
  position: Vec3;
  /** Unit normal of the front side. On a crease, halfway between its two sides. */
  normal: Vec3;
}

export interface BentSheetMesh {
  /** Flat vertices, xy per vertex. */
  rest: Float64Array;
  triangles: number[];
  /** x, height, y per vertex. */
  positions: Float64Array;
  normals: Float64Array;
  /**
   * How far along the normal a skin stands off, over what it stands off a flat
   * sheet. Above 1 only on a crease, where the two skins meet in a mitre.
   */
  offsetScale: Float64Array;
  /** The outline first, then each hole. */
  boundaryLoops: number[][];
}

const SAME_STATION = 1e-6;

/** The section of the bend: a plane curve carrying the sheet's flat distance. */
export class BendCurve {
  /** Distances at which the curvature changes, in order. */
  readonly stations: readonly number[];
  private readonly spans: readonly BendSpan[];
  private readonly nodes: Array<{ s: number; x: number; h: number; heading: number }>;

  constructor(start: number, spans: readonly BendSpan[]) {
    this.spans = spans.map(({ length, turn }) => ({ length: Math.max(0, length), turn }));
    const nodes = [{ s: start, x: 0, h: 0, heading: 0 }];
    for (const span of this.spans) nodes.push(advance(nodes[nodes.length - 1], span, span.length));
    this.nodes = nodes;
    // Stand the curve on its zero: flat distance 0 stays at 0 and level.
    const { x, h, heading } = this.raw(0);
    const [cos, sin] = [Math.cos(heading), Math.sin(heading)];
    for (const node of nodes) {
      const [dx, dh] = [node.x - x, node.h - h];
      node.x = dx * cos + dh * sin;
      node.h = dh * cos - dx * sin;
      node.heading -= heading;
    }
    this.stations = nodes.map((node) => node.s);
  }

  /** Position in the section and the direction of travel there. */
  at(s: number): { x: number; height: number; heading: number } {
    const { x, h, heading } = this.raw(s);
    return { x, height: h, heading };
  }

  /** Turn of the crease at `s`, or 0. */
  creaseAt(s: number): number {
    let turn = 0;
    this.spans.forEach((span, index) => {
      if (span.length === 0 && Math.abs(this.nodes[index].s - s) <= SAME_STATION) turn += span.turn;
    });
    return turn;
  }

  /** Distances to cut the sheet at so that no chord turns by more than `maxTurn`. */
  cuts(maxTurn: number): number[] {
    const cuts: number[] = [];
    this.spans.forEach((span, index) => {
      const from = this.nodes[index].s;
      const steps = span.length === 0 ? 1 : Math.max(1, Math.ceil(Math.abs(span.turn) / maxTurn));
      for (let step = 0; step <= steps; step += 1) cuts.push(from + (span.length * step) / steps);
    });
    return cuts.sort((left, right) => left - right).filter((s, i, all) => i === 0 || s - all[i - 1] > 1e-9);
  }

  private raw(distance: number) {
    // A point computed onto a station can fall a rounding error short of it, and
    // on a crease that would read the wrong side.
    const s = this.nodes.find((node) => Math.abs(node.s - distance) <= SAME_STATION)?.s ?? distance;
    const first = this.nodes[0];
    if (s < first.s) return advance(first, { length: 0, turn: 0 }, s - first.s);
    for (let index = 0; index < this.spans.length; index += 1) {
      if (s < this.nodes[index + 1].s) {
        return advance(this.nodes[index], this.spans[index], s - this.nodes[index].s);
      }
    }
    const last = this.nodes[this.nodes.length - 1];
    return advance(last, { length: 0, turn: 0 }, s - last.s);
  }
}

function advance(node: { s: number; x: number; h: number; heading: number }, span: BendSpan, distance: number) {
  const curvature = span.length > 0 ? span.turn / span.length : 0;
  const turned = span.length > 0 ? curvature * distance : span.turn;
  const middle = node.heading + (span.length > 0 ? turned / 2 : span.turn);
  const half = span.length > 0 ? turned / 2 : 0;
  // A chord is shorter than its arc by sin(x)/x, which also holds at zero.
  const chord = distance * (Math.abs(half) < 1e-6 ? 1 - (half * half) / 6 : Math.sin(half) / half);
  return {
    s: node.s + distance,
    x: node.x + Math.cos(middle) * chord,
    h: node.h + Math.sin(middle) * chord,
    heading: node.heading + turned,
  };
}

/** Where a bend carries any flat point, on the sheet or beside it. */
export function bentSheet(bend: SheetBend) {
  const curve = new BendCurve(bend.start, bend.spans);
  const across = { x: Math.cos(bend.angle), y: Math.sin(bend.angle) };
  /** Flat distance of a point across the rulings. */
  const distance = (point: Vec2) =>
    (point.x - bend.origin.x) * across.x + (point.y - bend.origin.y) * across.y;
  const place = (point: Vec2, lift = 0): BentPoint => {
    const s = distance(point);
    const along = (point.y - bend.origin.y) * across.x - (point.x - bend.origin.x) * across.y;
    const { x, height, heading } = curve.at(s);
    const facing = heading - curve.creaseAt(s) / 2;
    const normal: Vec3 = [-Math.sin(facing) * across.x, Math.cos(facing), -Math.sin(facing) * across.y];
    return {
      position: [
        bend.origin.x + across.x * x - across.y * along + normal[0] * lift,
        height + normal[1] * lift,
        bend.origin.y + across.y * x + across.x * along + normal[2] * lift,
      ],
      normal,
    };
  };
  return { curve, distance, place };
}

/** Mesh a bent sheet, cut along its rulings so that every facet is flat. */
export function meshBentSheet(input: {
  outer: Polyline;
  holes?: Polyline[];
  bend: SheetBend;
  /** Largest turn between neighbouring facets, in radians. Default 5 degrees. */
  maxTurn?: number;
  /** Extra cuts this far either side of each crease, to keep its shading local. */
  creaseMargin?: number;
}): BentSheetMesh {
  const { outer, holes = [], bend, maxTurn = Math.PI / 36, creaseMargin = 0 } = input;
  const { curve, distance, place } = bentSheet(bend);
  const cuts = curve.cuts(maxTurn);
  if (creaseMargin > 0) {
    for (const s of [...cuts]) {
      if (curve.creaseAt(s) !== 0) cuts.push(s - creaseMargin, s + creaseMargin);
    }
    cuts.sort((left, right) => left - right);
  }

  const flat = triangulate({ outer, holes });
  const vertices: Vec2[] = [];
  const indexByKey = new Map<string, number>();
  const vertex = (point: Vec2) => {
    const key = `${Math.round(point.x * 1e6)},${Math.round(point.y * 1e6)}`;
    const found = indexByKey.get(key);
    if (found !== undefined) return found;
    indexByKey.set(key, vertices.length);
    vertices.push(point);
    return vertices.length - 1;
  };
  // Cut from the lower end whichever way an edge is walked, so both triangles on
  // an edge, and the outline, get the very same point.
  const crossing = (a: Vec2, b: Vec2, s: number): Vec2 => {
    const [from, to] = a.x < b.x || (a.x === b.x && a.y < b.y) ? [a, b] : [b, a];
    const t = (s - distance(from)) / (distance(to) - distance(from));
    return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
  };

  const triangles: number[] = [];
  for (let offset = 0; offset < flat.triangles.length; offset += 3) {
    let rest: Polyline = [0, 1, 2].map((corner) => flat.points[flat.triangles[offset + corner]]);
    const reach = rest.map(distance);
    for (const s of cuts) {
      if (s <= Math.min(...reach) + 1e-7 || s >= Math.max(...reach) - 1e-7) continue;
      const [below, above] = splitConvex(rest, s, distance, crossing);
      addFan(below, vertex, triangles);
      rest = above;
    }
    addFan(rest, vertex, triangles);
  }

  const boundaryLoops = [outer, ...holes].map((loop) => {
    const indices: number[] = [];
    const push = (point: Vec2) => {
      const index = vertex(point);
      if (indices[indices.length - 1] !== index) indices.push(index);
    };
    loop.forEach((point, index) => {
      push(point);
      const next = loop[(index + 1) % loop.length];
      const [from, to] = [distance(point), distance(next)];
      const between = cuts.filter((s) => s > Math.min(from, to) + 1e-7 && s < Math.max(from, to) - 1e-7);
      if (to < from) between.reverse();
      for (const s of between) push(crossing(point, next, s));
    });
    if (indices.length > 1 && indices[0] === indices[indices.length - 1]) indices.pop();
    return indices;
  });

  const rest = new Float64Array(vertices.length * 2);
  const positions = new Float64Array(vertices.length * 3);
  const normals = new Float64Array(vertices.length * 3);
  const offsetScale = new Float64Array(vertices.length);
  vertices.forEach((point, index) => {
    const placed = place(point);
    rest.set([point.x, point.y], index * 2);
    positions.set(placed.position, index * 3);
    normals.set(placed.normal, index * 3);
    // Past a right angle and a half the mitre runs away; the skins just meet.
    const half = Math.min(Math.abs(curve.creaseAt(distance(point))) / 2, (Math.PI * 3) / 8);
    offsetScale[index] = 1 / Math.cos(half);
  });
  return { rest, triangles, positions, normals, offsetScale, boundaryLoops };
}

function splitConvex(
  polygon: Polyline,
  s: number,
  distance: (point: Vec2) => number,
  crossing: (a: Vec2, b: Vec2, s: number) => Vec2,
): [Polyline, Polyline] {
  const below: Vec2[] = [];
  const above: Vec2[] = [];
  polygon.forEach((point, index) => {
    const next = polygon[(index + 1) % polygon.length];
    const [here, there] = [distance(point) - s, distance(next) - s];
    if (here <= 1e-7) below.push(point);
    if (here >= -1e-7) above.push(point);
    if ((here < -1e-7 && there > 1e-7) || (here > 1e-7 && there < -1e-7)) {
      const cut = crossing(point, next, s);
      below.push(cut);
      above.push(cut);
    }
  });
  return [below, above];
}

function addFan(polygon: Polyline, vertex: (point: Vec2) => number, triangles: number[]): void {
  const indices = polygon.map(vertex);
  for (let index = 1; index + 1 < indices.length; index += 1) {
    const [a, b, c] = [indices[0], indices[index], indices[index + 1]];
    if (a !== b && b !== c && c !== a) triangles.push(a, b, c);
  }
}
