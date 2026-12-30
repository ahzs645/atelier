import { arcToPolyline, threePointArc } from "./arcs";
import { cubicAt, cubicTangentAt, flattenCubic } from "./curves";
import type { CubicSegment } from "./curves";
import { solveDense } from "./homography";
import { simplifyPolyline } from "./polygon";
import { addTo, emptyRows, SkylineCholesky } from "./sparse";
import type { SparseRow } from "./sparse";
import { cross, dist, dot, lerp, normalize, sub } from "./vec2";
import type { Polyline, Vec2 } from "./vec2";

export type PathPiece =
  | { kind: "line"; from: Vec2; to: Vec2 }
  | { kind: "arc"; from: Vec2; mid: Vec2; to: Vec2; center: Vec2; radius: number }
  | { kind: "cubic"; from: Vec2; control1: Vec2; control2: Vec2; to: Vec2 };

export interface FittedPath {
  /** End to end in order. Each piece starts exactly where the one before it stops. */
  pieces: PathPiece[];
  closed: boolean;
  /** Set, and `pieces` left empty, when the whole loop is one circle. */
  circle: { center: Vec2; radius: number } | null;
  /** The furthest the points and the pieces are apart, and where. */
  maxError: number;
  maxErrorAt: Vec2;
}

export interface FitPathOptions {
  /** How far a piece may stray from the points. Smooth joints may take it a tenth further. */
  tolerance: number;
  /** No piece shorter than this. Default twice the tolerance. */
  minLength?: number;
  /** A length over which corners are known to be blurred; points this near a corner do not count against it. */
  cornerBlur?: number;
  /** Turns sharper than this stay corners; anything less is made exactly smooth. Default 14 degrees. */
  smoothDeg?: number;
}

type Line = { kind: "line"; nx: number; ny: number; rho: number };
type Arc = { kind: "arc"; cx: number; cy: number; r: number; turn: 1 | -1 };
type Cubic = { kind: "cubic"; curve: CubicSegment };
type Prim = Line | Arc | Cubic;

// Fewer pieces win; among as many, lines before arcs and arcs before free curves.
const LINE_COST = 1;
const ARC_COST = 1.25;
const CUBIC_COST = 2.9;
/** A curve that swallows a straight stretch has to earn it: two rounded corners are cleaner as they are. */
const CUBIC_OVER_LINE_COST = 3.6;
const MISFIT_COST = 0.3;
const MAX_SWEEP = (300 * Math.PI) / 180;
const MAX_SAMPLES = 3000;
const MAX_NODES = 240;

function resampleRun(points: Polyline, closed: boolean): Polyline {
  const ring = closed ? [...points, points[0]] : points;
  const along = [0];
  for (let i = 1; i < ring.length; i += 1) along.push(along[i - 1] + dist(ring[i - 1], ring[i]));
  const total = along[along.length - 1];
  if (!(total > 0)) return [];
  const count = Math.max(24, Math.min(MAX_SAMPLES, points.length));
  const steps = closed ? count : count - 1;
  const out: Polyline = [];
  let segment = 0;
  for (let i = 0; i < count; i += 1) {
    const target = (total * i) / steps;
    while (segment < ring.length - 2 && along[segment + 1] < target) segment += 1;
    const length = along[segment + 1] - along[segment];
    out.push(lerp(ring[segment], ring[segment + 1], length > 0 ? Math.min(1, (target - along[segment]) / length) : 0));
  }
  return out;
}

function projectOnto(prim: Line | Arc, p: Vec2): Vec2 {
  if (prim.kind === "line") {
    const off = p.x * prim.nx + p.y * prim.ny - prim.rho;
    return { x: p.x - off * prim.nx, y: p.y - off * prim.ny };
  }
  const away = normalize({ x: p.x - prim.cx, y: p.y - prim.cy });
  return { x: prim.cx + away.x * prim.r, y: prim.cy + away.y * prim.r };
}

function distanceToCubic(curve: CubicSegment, p: Vec2, guess: number): { distance: number; t: number } {
  let t = guess;
  for (let i = 0; i < 6; i += 1) {
    const at = cubicAt(curve, t);
    const first = cubicTangentAt(curve, t);
    const size = dot(first, first);
    if (size < 1e-18) break;
    const next = Math.max(0, Math.min(1, t - ((at.x - p.x) * first.x + (at.y - p.y) * first.y) / size));
    if (Math.abs(next - t) < 1e-7) break;
    t = next;
  }
  return { distance: dist(cubicAt(curve, t), p), t };
}

/**
 * One cubic through a run of points from `start` to `end`. A direction pins the
 * curve's tangent there; null leaves it free. Null when no sensible curve fits.
 * With `enough`, only find out whether one comes that close.
 */
function fitCubic(
  points: Polyline,
  start: Vec2,
  end: Vec2,
  startDirection: Vec2 | null,
  endDirection: Vec2 | null,
  enough = 0,
): { curve: CubicSegment; maxError: number } | null {
  const stride = Math.max(1, Math.floor(points.length / (enough > 0 ? 60 : 160)));
  const run = points.filter((_p, index) => index % stride === 0 || index === points.length - 1);
  if (run.length < 4) return null;
  const along = [0];
  for (let i = 1; i < run.length; i += 1) along.push(along[i - 1] + dist(run[i - 1], run[i]));
  const length = along[along.length - 1];
  if (!(length > 0)) return null;
  const at = along.map((value) => value / length);
  // The unknowns: how far each control reaches along its direction, or its x and y.
  const startBasis = startDirection ? [startDirection] : [{ x: 1, y: 0 }, { x: 0, y: 1 }];
  const endBasis = endDirection ? [{ x: -endDirection.x, y: -endDirection.y }] : [{ x: 1, y: 0 }, { x: 0, y: 1 }];
  const size = startBasis.length + endBasis.length;
  let best: { curve: CubicSegment; maxError: number } | null = null;
  let facing: Vec2[] | null = null;
  for (let round = 0; round < 14; round += 1) {
    const matrix = Array.from({ length: size }, () => new Array<number>(size).fill(0));
    const right = new Array<number>(size).fill(0);
    for (let i = 0; i < run.length; i += 1) {
      const t = at[i];
      const s = 1 - t;
      const w0 = s * s * s + 3 * s * s * t;
      const w3 = t * t * t + 3 * s * t * t;
      const rest = { x: run[i].x - w0 * start.x - w3 * end.x, y: run[i].y - w0 * start.y - w3 * end.y };
      const terms = [
        ...startBasis.map((axis) => ({ x: axis.x * 3 * s * s * t, y: axis.y * 3 * s * s * t })),
        ...endBasis.map((axis) => ({ x: axis.x * 3 * s * t * t, y: axis.y * 3 * s * t * t })),
      ];
      // Sliding along the curve costs next to nothing, or the fit creeps to its answer.
      const slide = facing ? 0.01 : 1;
      const across = facing ? facing[i] : { x: 0, y: 0 };
      const offRest = dot(across, rest);
      for (let row = 0; row < size; row += 1) {
        const off = dot(terms[row], across);
        right[row] += slide * dot(terms[row], rest) + off * offRest;
        for (let column = 0; column < size; column += 1) {
          matrix[row][column] += slide * dot(terms[row], terms[column]) + off * dot(terms[column], across);
        }
      }
    }
    const solved = solveDense(matrix, right);
    if (!solved) break;
    const reach = (basis: Vec2[], values: number[], from: Vec2): Vec2 =>
      basis.reduce((sum, axis, i) => ({ x: sum.x + axis.x * values[i], y: sum.y + axis.y * values[i] }), from);
    if (startDirection && !(solved[0] > length * 0.02)) break;
    if (endDirection && !(solved[size - 1] > length * 0.02)) break;
    const curve: CubicSegment = {
      p0: start,
      c0: reach(startBasis, solved.slice(0, startBasis.length), start),
      c1: reach(endBasis, solved.slice(startBasis.length), end),
      p1: end,
    };
    // A control flung far off means a loop or a cusp, not a cleaner line.
    if (dist(curve.c0, start) > length * 1.5 || dist(curve.c1, end) > length * 1.5) break;
    let maxError = 0;
    for (let i = 0; i < run.length; i += 1) {
      const near = distanceToCubic(curve, run[i], at[i]);
      at[i] = near.t;
      maxError = Math.max(maxError, near.distance);
    }
    if (!best || maxError < best.maxError) best = { curve, maxError };
    if (enough > 0 && (maxError <= enough || (round > 4 && maxError > enough * 4) || (round > 8 && maxError > enough * 1.5))) break;
    if (round >= 2) {
      facing = at.map((t) => {
        const along = normalize(cubicTangentAt(curve, t));
        return { x: -along.y, y: along.x };
      });
    }
  }
  return best;
}

/** Fits pieces to a run of evenly spaced points, held at a size near 1 so sums stay accurate. */
class RunFitter {
  readonly count: number;
  /** Running sums of the moments that lines and circles are fitted from. */
  private readonly sums: Float64Array;
  private static readonly WIDTH = 9;

  readonly points: Polyline;
  readonly closed: boolean;
  readonly step: number;
  readonly tolerance: number;
  readonly minSamples: number;
  readonly trim: number;

  constructor(points: Polyline, closed: boolean, step: number, tolerance: number, minSamples: number, trim: number) {
    this.points = points;
    this.closed = closed;
    this.step = step;
    this.tolerance = tolerance;
    this.minSamples = minSamples;
    this.trim = trim;
    this.count = points.length;
    const width = RunFitter.WIDTH;
    const length = closed ? this.count * 2 : this.count;
    this.sums = new Float64Array((length + 1) * width);
    for (let i = 0; i < length; i += 1) {
      const { x, y } = points[i % this.count];
      const z = x * x + y * y;
      const terms = [x, y, x * x, x * y, y * y, z, z * x, z * y, z * z];
      for (let k = 0; k < width; k += 1) this.sums[(i + 1) * width + k] = this.sums[i * width + k] + terms[k];
    }
  }

  at(index: number): Vec2 {
    return this.points[this.closed ? ((index % this.count) + this.count) % this.count : index];
  }

  run(from: number, to: number): Polyline {
    const out: Polyline = [];
    for (let i = from; i <= to; i += 1) out.push(this.at(i));
    return out;
  }

  private moments(from: number, to: number): number[] {
    let shift = 0;
    if (this.closed) shift = Math.floor(from / this.count) * this.count;
    const width = RunFitter.WIDTH;
    const out: number[] = [];
    for (let k = 0; k < width; k += 1) out.push(this.sums[(to - shift + 1) * width + k] - this.sums[(from - shift) * width + k]);
    return out;
  }

  line(from: number, to: number): { prim: Line; sse: number } {
    const n = to - from + 1;
    const [sx, sy, sxx, sxy, syy] = this.moments(from, to);
    const mx = sx / n;
    const my = sy / n;
    const uu = sxx - n * mx * mx;
    const uv = sxy - n * mx * my;
    const vv = syy - n * my * my;
    const angle = 0.5 * Math.atan2(2 * uv, uu - vv);
    let direction = { x: Math.cos(angle), y: Math.sin(angle) };
    if (dot(direction, sub(this.at(to), this.at(from))) < 0) direction = { x: -direction.x, y: -direction.y };
    const nx = -direction.y;
    const ny = direction.x;
    const sse = Math.max(0, nx * nx * uu + 2 * nx * ny * uv + ny * ny * vv);
    return { prim: { kind: "line", nx, ny, rho: mx * nx + my * ny }, sse };
  }

  arc(from: number, to: number): { prim: Arc; sse: number } | null {
    const n = to - from + 1;
    if (n < 5) return null;
    const [sx, sy, sxx, sxy, syy, sz, szx, szy, szz] = this.moments(from, to);
    const mx = sx / n;
    const my = sy / n;
    const mm = mx * mx + my * my;
    const uu = sxx - n * mx * mx;
    const uv = sxy - n * mx * my;
    const vv = syy - n * my * my;
    const w = sz - n * mm;
    const inner = sz - 2 * mx * sx - 2 * my * sy + mm * n;
    const uw = szx - 2 * mx * sxx - 2 * my * sxy + mm * sx - mx * inner;
    const vw = szy - 2 * mx * sxy - 2 * my * syy + mm * sy - my * inner;
    const ww = szz + 4 * mx * mx * sxx + 4 * my * my * syy + n * mm * mm + 8 * mx * my * sxy
      - 4 * mx * szx - 4 * my * szy + 2 * mm * sz - 4 * mm * (mx * sx + my * sy);
    const determinant = uu * vv - uv * uv;
    if (!(determinant > 1e-12 * (uu + vv) * (uu + vv))) return null;
    const a = (uw * vv - vw * uv) / (2 * determinant);
    const b = (vw * uu - uw * uv) / (2 * determinant);
    const r = Math.sqrt(a * a + b * b + w / n);
    if (!Number.isFinite(r) || r <= 0 || r > 60) return null;
    const algebraic = Math.max(0, ww - (w * w) / n - 2 * (a * uw + b * vw));
    const p = this.at(from);
    const q = this.at((from + to) >> 1);
    const s = this.at(to);
    const turn = cross(sub(q, p), sub(s, q)) >= 0 ? 1 : -1;
    return { prim: { kind: "arc", cx: mx + a, cy: my + b, r, turn }, sse: algebraic / (4 * r * r) };
  }

  misfit(prim: Line | Arc, from: number, to: number, giveUpAt = Infinity): number {
    let worst = 0;
    for (let i = from; i <= to; i += 1) {
      const p = this.at(i);
      const off = prim.kind === "line"
        ? Math.abs(p.x * prim.nx + p.y * prim.ny - prim.rho)
        : Math.abs(Math.hypot(p.x - prim.cx, p.y - prim.cy) - prim.r);
      if (off > worst) {
        worst = off;
        if (worst > giveUpAt) return worst;
      }
    }
    return worst;
  }

  /**
   * Which way the run is going at one of its points, from as much of it as one arc
   * can describe: on both sides, or only before or after.
   */
  heading(index: number, before = true, after = true): Vec2 {
    let found: Line | Arc | null = null;
    for (let reach = 5; reach < this.count / 4; reach = Math.ceil(reach * 1.4)) {
      let from = before ? index - reach : index;
      let to = after ? index + reach : index;
      if (!this.closed) {
        from = Math.max(0, from);
        to = Math.min(this.count - 1, to);
      }
      if (to - from < 3) return { x: 0, y: 0 };
      const line = this.line(from, to).prim;
      const next = this.misfit(line, from, to) < this.tolerance * 0.1 ? line : this.arc(from, to)?.prim ?? line;
      if (found && this.misfit(next, from, to) > this.tolerance * 0.35) break;
      found = next;
    }
    return found ? directionAt(found, this.at(index), "end") : { x: 0, y: 0 };
  }

  /** True when the points really go round the arc once, forwards, and not too far. */
  private followsArc(prim: Arc, from: number, to: number): boolean {
    let swept = 0;
    let previous = Math.atan2(this.at(from).y - prim.cy, this.at(from).x - prim.cx);
    for (let k = 1; k <= 8; k += 1) {
      const p = this.at(from + Math.round(((to - from) * k) / 8));
      const angle = Math.atan2(p.y - prim.cy, p.x - prim.cx);
      let delta = (angle - previous) * prim.turn;
      while (delta < -Math.PI) delta += 2 * Math.PI;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      if (delta < -0.02) return false;
      swept += delta;
      previous = angle;
    }
    const length = (to - from) * this.step;
    return swept <= MAX_SWEEP && Math.abs(swept * prim.r - length) < 0.2 * length;
  }

  /** The cheapest single line or arc for a run, or null when neither stays within the tolerance. */
  cheapest(from: number, to: number): { kind: "line" | "arc"; cost: number } | null {
    const trim = Math.min(this.trim, Math.floor((to - from) / 6));
    const a = from + trim;
    const b = to - trim;
    const n = b - a + 1;
    const limit = this.tolerance * this.tolerance;
    const cost = (sse: number): number => (MISFIT_COST * sse) / n / limit;
    const line = this.line(a, b);
    let best: { kind: "line" | "arc"; cost: number } | null = null;
    if (line.sse / n < limit && dist(this.at(a), this.at(b)) > 0.8 * (b - a) * this.step
      && this.misfit(line.prim, a, b, this.tolerance) <= this.tolerance) {
      best = { kind: "line", cost: LINE_COST + cost(line.sse) };
    }
    const arc = this.arc(a, b);
    if (arc && arc.sse / n < limit) {
      const total = ARC_COST + cost(arc.sse);
      if ((!best || total < best.cost) && this.misfit(arc.prim, a, b, this.tolerance) <= this.tolerance
        && this.followsArc(arc.prim, a, b)) {
        best = { kind: "arc", cost: total };
      }
    }
    return best;
  }

  /** Places where a piece may start: where the run bends, and evenly between. */
  nodes(): number[] {
    const { points, count } = this;
    let origin = 0;
    if (this.closed) {
      for (let i = 1; i < count; i += 1) if (dist(points[i], points[0]) > dist(points[origin], points[0])) origin = i;
    }
    const indexOf = new Map(points.map((p, index) => [p, index]));
    const half = this.closed
      ? [points.slice(0, origin + 1), [...points.slice(origin), points[0]]]
      : [points];
    for (let eps = this.tolerance * 0.4; ; eps *= 1.5) {
      const picked = new Set<number>();
      for (const part of half) for (const p of simplifyPolyline(part, eps)) picked.add(indexOf.get(p)!);
      const even = Math.max(this.minSamples, Math.ceil(count / 64));
      const sorted = [...picked].sort((a, b) => a - b);
      const all = new Set(sorted);
      for (let k = 0; k < sorted.length; k += 1) {
        const a = sorted[k];
        const b = k + 1 < sorted.length ? sorted[k + 1] : this.closed ? sorted[0] + count : a;
        const parts = Math.floor((b - a) / even);
        for (let part = 1; part < parts; part += 1) all.add(Math.round(a + ((b - a) * part) / parts) % count);
      }
      if (all.size <= MAX_NODES || eps > this.tolerance * 40) return [...all].sort((a, b) => a - b);
    }
  }

  /** The split into lines and arcs that costs least. Returns where each piece starts, and its kind. */
  split(): { starts: number[]; kinds: Array<"line" | "arc"> } {
    const nodes = this.nodes();
    const size = nodes.length;
    const indexAt = (k: number): number => nodes[k % size] + (k >= size ? this.count : 0);
    type Link = { to: number; kind: "line" | "arc"; cost: number };
    const links: Link[][] = [];
    for (let k = 0; k < size; k += 1) {
      const out: Link[] = [];
      let misses = 0;
      const last = this.closed ? k + size - 1 : size - 1;
      for (let to = k + 1; to <= last; to += 1) {
        const from = indexAt(k);
        const until = indexAt(to);
        const short = until - from < this.minSamples;
        const found = short ? null : this.cheapest(from, until);
        if (found) {
          out.push({ to, ...found });
          misses = 0;
          continue;
        }
        if (short || to === k + 1) {
          // Always leave a way through, at a price nothing sensible pays.
          const line = this.line(from, until).prim;
          out.push({ to, kind: "line", cost: 6 + this.misfit(line, from, until) / this.tolerance });
          continue;
        }
        misses += 1;
        if (misses > 8) break;
      }
      links.push(out);
    }
    const solveFrom = (start: number): { cost: number; path: number[]; kinds: Array<"line" | "arc"> } => {
      const span = this.closed ? size : size - 1;
      const cost = new Array<number>(span + 1).fill(Infinity);
      const from = new Array<number>(span + 1).fill(-1);
      const kind = new Array<"line" | "arc">(span + 1).fill("line");
      cost[0] = 0;
      for (let k = 0; k < span; k += 1) {
        if (cost[k] === Infinity) continue;
        const node = (start + k) % size;
        for (const link of links[node]) {
          const to = k + link.to - node;
          if (to <= span && cost[k] + link.cost < cost[to]) {
            cost[to] = cost[k] + link.cost;
            from[to] = k;
            kind[to] = link.kind;
          }
        }
      }
      const path: number[] = [];
      const kinds: Array<"line" | "arc"> = [];
      for (let k = span; k > 0; k = from[k]) {
        path.unshift(from[k]);
        kinds.unshift(kind[k]);
      }
      return { cost: cost[span], path: path.map((k) => start + k), kinds };
    };
    let best = solveFrom(0);
    if (this.closed) {
      // The best loop has a break somewhere along any one piece, so try each place in the first.
      const until = best.path.length > 1 ? best.path[1] : size;
      for (let start = 1; start <= Math.min(until, size - 1); start += 1) {
        const other = solveFrom(start);
        if (other.cost < best.cost - 1e-9) best = other;
      }
    }
    return { starts: best.path.map(indexAt), kinds: best.kinds };
  }
}

type Piece = { from: number; to: number; prim: Prim };
type Joint = { smooth: boolean; at: Vec2; direction: Vec2 };

function directionAt(prim: Prim, p: Vec2, end: "start" | "end"): Vec2 {
  if (prim.kind === "line") return { x: prim.ny, y: -prim.nx };
  if (prim.kind === "arc") {
    const away = normalize({ x: p.x - prim.cx, y: p.y - prim.cy });
    return { x: -away.y * prim.turn, y: away.x * prim.turn };
  }
  return normalize(cubicTangentAt(prim.curve, end === "start" ? 0 : 1));
}

function crossings(a: Line | Arc, b: Line | Arc): Vec2[] {
  if (a.kind === "line" && b.kind === "line") {
    const determinant = a.nx * b.ny - a.ny * b.nx;
    if (Math.abs(determinant) < 1e-9) return [];
    return [{ x: (a.rho * b.ny - b.rho * a.ny) / determinant, y: (a.nx * b.rho - b.nx * a.rho) / determinant }];
  }
  if (a.kind === "arc" && b.kind === "line") return crossings(b, a);
  if (a.kind === "line" && b.kind === "arc") {
    const off = b.cx * a.nx + b.cy * a.ny - a.rho;
    const half = b.r * b.r - off * off;
    if (half < 0) return [];
    const foot = { x: b.cx - off * a.nx, y: b.cy - off * a.ny };
    const reach = Math.sqrt(half);
    return [-reach, reach].map((s) => ({ x: foot.x + s * a.ny, y: foot.y - s * a.nx }));
  }
  if (a.kind === "arc" && b.kind === "arc") {
    const apart = Math.hypot(b.cx - a.cx, b.cy - a.cy);
    if (apart < 1e-9) return [];
    const along = (a.r * a.r - b.r * b.r + apart * apart) / (2 * apart);
    const half = a.r * a.r - along * along;
    if (half < 0) return [];
    const ux = (b.cx - a.cx) / apart;
    const uy = (b.cy - a.cy) / apart;
    const reach = Math.sqrt(half);
    return [-reach, reach].map((s) => ({ x: a.cx + along * ux - s * uy, y: a.cy + along * uy + s * ux }));
  }
  return [];
}

/** How far two neighbours are from touching without a kink; zero when they do. With its slopes. */
function tangency(a: Line | Arc, b: Line | Arc): { value: number; onA: number[]; onB: number[] } | null {
  if (a.kind === "line" && b.kind === "line") return null;
  if (a.kind === "arc" && b.kind === "line") {
    const other = tangency(b, a);
    return other && { value: other.value, onA: other.onB, onB: other.onA };
  }
  if (a.kind === "line" && b.kind === "arc") {
    const off = b.cx * a.nx + b.cy * a.ny - a.rho;
    const side = off >= 0 ? 1 : -1;
    // Turning the line: its normal moves by (-ny, nx).
    const turning = b.cy * a.nx - b.cx * a.ny;
    return { value: side * off - b.r, onA: [side * turning, -side], onB: [side * a.nx, side * a.ny, -1] };
  }
  if (a.kind === "arc" && b.kind === "arc") {
    const apart = Math.max(1e-9, Math.hypot(b.cx - a.cx, b.cy - a.cy));
    const ux = (b.cx - a.cx) / apart;
    const uy = (b.cy - a.cy) / apart;
    if (a.turn !== b.turn) return { value: apart - a.r - b.r, onA: [-ux, -uy, -1], onB: [ux, uy, -1] };
    const larger = a.r >= b.r ? 1 : -1;
    return { value: apart - larger * (a.r - b.r), onA: [-ux, -uy, -larger], onB: [ux, uy, larger] };
  }
  return null;
}

/** How far along the run two smooth neighbours touch from the place they were split. With its slopes. */
function touchOffset(a: Line | Arc, b: Line | Arc, spot: Vec2): { value: number; onA: number[]; onB: number[] } | null {
  if (a.kind === "line" && b.kind === "line") return null;
  if (a.kind === "arc" && b.kind === "line") {
    const other = touchOffset(b, a, spot);
    return other && { value: other.value, onA: other.onB, onB: other.onA };
  }
  if (a.kind === "line" && b.kind === "arc") {
    const dx = spot.x - b.cx;
    const dy = spot.y - b.cy;
    return { value: dx * a.ny - dy * a.nx, onA: [dx * a.nx + dy * a.ny, 0], onB: [-a.ny, a.nx, 0] };
  }
  if (a.kind === "arc" && b.kind === "arc") {
    const dx = b.cx - a.cx;
    const dy = b.cy - a.cy;
    const apart = Math.max(1e-6, Math.hypot(dx, dy));
    const value = (dx * (spot.y - a.cy) - dy * (spot.x - a.cx)) / apart;
    const ux = dx / apart;
    const uy = dy / apart;
    const onB = [(spot.y - a.cy - value * ux) / apart, (a.cx - spot.x - value * uy) / apart, 0];
    return { value, onA: [-onB[0] + uy, -onB[1] - ux, 0], onB };
  }
  return null;
}

/** Settle all lines and arcs together: closest to the points, and exactly smooth where `smooth` says so. */
function settle(fitter: RunFitter, pieces: Piece[], smooth: boolean[], trim: number): void {
  const offsets: number[] = [];
  let size = 0;
  for (const { prim } of pieces) {
    offsets.push(prim.kind === "cubic" ? -1 : size);
    size += prim.kind === "line" ? 2 : prim.kind === "arc" ? 3 : 0;
  }
  if (size === 0) return;
  const links = pieces.flatMap((piece, k) => {
    const next = (k + 1) % pieces.length;
    return smooth[k] && next !== k && piece.prim.kind !== "cubic" && pieces[next].prim.kind !== "cubic" ? [{ a: k, b: next }] : [];
  });
  const accumulate = (matrix: SparseRow[] | null, right: Float64Array | null): number => {
    let total = 0;
    pieces.forEach(({ from, to, prim }, k) => {
      if (prim.kind === "cubic") return;
      const cut = Math.min(trim, Math.floor((to - from) / 6));
      const base = offsets[k];
      for (let i = from + cut; i <= to - cut; i += 1) {
        const p = fitter.at(i);
        let off: number;
        let slope: number[];
        if (prim.kind === "line") {
          off = p.x * prim.nx + p.y * prim.ny - prim.rho;
          slope = [p.y * prim.nx - p.x * prim.ny, -1];
        } else {
          const away = Math.max(1e-12, Math.hypot(p.x - prim.cx, p.y - prim.cy));
          off = away - prim.r;
          slope = [(prim.cx - p.x) / away, (prim.cy - p.y) / away, -1];
        }
        total += off * off;
        if (!matrix || !right) continue;
        for (let row = 0; row < slope.length; row += 1) {
          right[base + row] -= slope[row] * off;
          for (let column = 0; column < slope.length; column += 1) addTo(matrix, base + row, base + column, slope[row] * slope[column]);
        }
      }
    });
    const weight = 1e4 * fitter.count;
    for (const { a, b } of links) {
      const first = pieces[a].prim as Line | Arc;
      const second = pieces[b].prim as Line | Arc;
      // Touching without a kink is a must; touching at the split is only a leaning, or two
      // arcs of nearly one radius would touch somewhere else altogether.
      const leaning = 0.002 * Math.min(100, pieces[a].to - pieces[a].from, pieces[b].to - pieces[b].from);
      for (const [found, strength] of [
        [tangency(first, second), weight],
        [touchOffset(first, second, fitter.at(pieces[a].to)), leaning],
      ] as const) {
        if (!found) continue;
        total += strength * found.value * found.value;
        if (!matrix || !right) continue;
        const at = [...found.onA.map((_v, i) => offsets[a] + i), ...found.onB.map((_v, i) => offsets[b] + i)];
        const slope = [...found.onA, ...found.onB];
        for (let row = 0; row < slope.length; row += 1) {
          right[at[row]] -= strength * slope[row] * found.value;
          for (let column = 0; column < slope.length; column += 1) addTo(matrix, at[row], at[column], strength * slope[row] * slope[column]);
        }
      }
    }
    return total;
  };
  const moved = (change: Float64Array): Piece[] => pieces.map((piece, k) => {
    const base = offsets[k];
    if (piece.prim.kind === "line") {
      const angle = Math.atan2(piece.prim.ny, piece.prim.nx) + change[base];
      return { ...piece, prim: { kind: "line", nx: Math.cos(angle), ny: Math.sin(angle), rho: piece.prim.rho + change[base + 1] } };
    }
    if (piece.prim.kind === "arc") {
      return { ...piece, prim: { ...piece.prim, cx: piece.prim.cx + change[base], cy: piece.prim.cy + change[base + 1], r: piece.prim.r + change[base + 2] } };
    }
    return piece;
  });
  let damping = 1e-6;
  let current = accumulate(null, null);
  for (let round = 0; round < 40; round += 1) {
    const matrix = emptyRows(size);
    const change = new Float64Array(size);
    accumulate(matrix, change);
    for (let i = 0; i < size; i += 1) addTo(matrix, i, i, damping * Math.max(matrix[i].get(i) ?? 0, 1e-9));
    try {
      // Pieces only know their neighbours, so the matrix is a thin band whatever their number.
      new SkylineCholesky(matrix).solveInPlace(change);
    } catch {
      damping *= 10;
      if (damping > 1e6) return;
      continue;
    }
    const before = pieces.map((piece) => piece.prim);
    moved(change).forEach((piece, k) => { pieces[k].prim = piece.prim; });
    const next = accumulate(null, null);
    const valid = pieces.every(({ prim }) => prim.kind !== "arc" || prim.r > 0);
    if (valid && next <= current) {
      const gained = current - next;
      current = next;
      damping = Math.max(damping / 10, 1e-12);
      if (gained <= current * 1e-9) return;
    } else {
      pieces.forEach((piece, k) => { piece.prim = before[k]; });
      damping *= 10;
      if (damping > 1e6) return;
    }
  }
}

function fitWholeCircle(fitter: RunFitter): { center: Vec2; radius: number; maxError: number; worst: number } | null {
  const found = fitter.arc(0, fitter.count - 1);
  if (!found) return null;
  const piece: Piece = { from: 0, to: fitter.count - 1, prim: found.prim };
  settle(fitter, [piece], [false], 0);
  const { cx, cy, r } = piece.prim as Arc;
  let maxError = 0;
  let worst = 0;
  for (let i = 0; i < fitter.count; i += 1) {
    const p = fitter.at(i);
    const off = Math.abs(Math.hypot(p.x - cx, p.y - cy) - r);
    if (off > maxError) {
      maxError = off;
      worst = i;
    }
  }
  return maxError <= fitter.tolerance ? { center: { x: cx, y: cy }, radius: r, maxError, worst } : null;
}

function distanceToPiece(piece: PathPiece, p: Vec2): number {
  if (piece.kind === "line") {
    const along = sub(piece.to, piece.from);
    const size = dot(along, along);
    const t = size > 0 ? Math.max(0, Math.min(1, dot(sub(p, piece.from), along) / size)) : 0;
    return dist(p, lerp(piece.from, piece.to, t));
  }
  if (piece.kind === "arc") {
    const angle = (q: Vec2): number => Math.atan2(q.y - piece.center.y, q.x - piece.center.x);
    const turn = cross(sub(piece.mid, piece.from), sub(piece.to, piece.mid)) >= 0 ? 1 : -1;
    const round = (value: number): number => ((value % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const start = angle(piece.from);
    const within = round((angle(p) - start) * turn) <= round((angle(piece.to) - start) * turn);
    return within ? Math.abs(dist(p, piece.center) - piece.radius) : Math.min(dist(p, piece.from), dist(p, piece.to));
  }
  const curve = { p0: piece.from, c0: piece.control1, c1: piece.control2, p1: piece.to };
  let best = Infinity;
  for (let k = 0; k <= 8; k += 1) best = Math.min(best, distanceToCubic(curve, p, k / 8).distance);
  return best;
}

/** Points along a piece, close enough together that the chords stray no more than `tolerance`. */
export function pathPiecePoints(piece: PathPiece, tolerance: number): Polyline {
  if (piece.kind === "line") return [piece.from, piece.to];
  if (piece.kind === "cubic") {
    return flattenCubic({ p0: piece.from, c0: piece.control1, c1: piece.control2, p1: piece.to }, tolerance);
  }
  const arc = threePointArc(piece.from, piece.mid, piece.to);
  return arc ? arcToPolyline(arc, tolerance) : [piece.from, piece.mid, piece.to];
}

/** The arc from one point to another on a circle, going the given way round. */
function arcBetween(from: Vec2, to: Vec2, prim: Arc): PathPiece {
  // The ends are fixed by the neighbours; the centre moves the least that puts both on the circle.
  const half = dist(from, to) / 2;
  const middle = lerp(from, to, 0.5);
  const radius = Math.max(prim.r, half);
  const chord = normalize(sub(to, from));
  const side = { x: -chord.y, y: chord.x };
  const reach = Math.sqrt(Math.max(0, radius * radius - half * half));
  const towards = dot({ x: prim.cx - middle.x, y: prim.cy - middle.y }, side) >= 0 ? 1 : -1;
  const center = { x: middle.x + side.x * reach * towards, y: middle.y + side.y * reach * towards };
  const start = Math.atan2(from.y - center.y, from.x - center.x);
  let sweep = (Math.atan2(to.y - center.y, to.x - center.x) - start) * prim.turn;
  while (sweep <= 0) sweep += 2 * Math.PI;
  const angle = start + (prim.turn * sweep) / 2;
  return {
    kind: "arc",
    from,
    to,
    center,
    radius,
    mid: { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) },
  };
}

/**
 * Replace a run of measured points by few clean pieces: straight lines, circular
 * arcs, and a smooth curve where neither will do. Corners stay corners, and where
 * the run is smooth the pieces meet without a kink.
 */
export function fitPath(input: Polyline, closed: boolean, options: FitPathOptions): FittedPath | null {
  let best: FittedPath | null = null;
  // Making joints smooth moves the pieces a little. If that takes one well past the
  // tolerance, ask for a closer fit to begin with; a hair past is not worth more pieces.
  for (const share of [1, 0.75, 0.5]) {
    const found = fitOnce(input, closed, { ...options, minLength: options.minLength ?? options.tolerance * 2, tolerance: options.tolerance * share });
    if (!found) return best;
    if (!best || found.maxError < best.maxError) best = found;
    if (found.maxError <= options.tolerance * 1.1) return found;
  }
  return best;
}

function fitOnce(input: Polyline, closed: boolean, options: FitPathOptions): FittedPath | null {
  const raw = resampleRun(input, closed);
  if (raw.length < 3) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of raw) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const extent = Math.max(maxX - minX, maxY - minY);
  if (!(extent > 0)) return null;
  const middle = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  const points = raw.map((p) => ({ x: (p.x - middle.x) / extent, y: (p.y - middle.y) / extent }));
  const out = (p: Vec2): Vec2 => ({ x: p.x * extent + middle.x, y: p.y * extent + middle.y });
  let step = 0;
  for (let i = 1; i < points.length; i += 1) step += dist(points[i - 1], points[i]);
  step /= points.length - 1;
  const tolerance = Math.max(options.tolerance / extent, 1e-6);
  const minSamples = Math.max(3, Math.ceil((options.minLength ?? options.tolerance * 2) / extent / step));
  const trim = Math.ceil((options.cornerBlur ?? 0) / extent / step);
  const smoothCos = Math.cos(((options.smoothDeg ?? 14) * Math.PI) / 180);
  const fitter = new RunFitter(points, closed, step, tolerance, minSamples, trim);

  if (closed) {
    const circle = fitWholeCircle(fitter);
    if (circle) {
      return {
        pieces: [],
        closed,
        circle: { center: out(circle.center), radius: circle.radius * extent },
        maxError: circle.maxError * extent,
        maxErrorAt: out(fitter.at(circle.worst)),
      };
    }
  }

  const { starts, kinds } = fitter.split();
  const total = starts.length;
  const end = closed ? starts[0] + fitter.count : fitter.count - 1;
  const primFor = (kind: "line" | "arc", from: number, to: number): { prim: Line | Arc; sse: number } =>
    (kind === "arc" ? fitter.arc(from, to) : null) ?? fitter.line(from, to);

  // The split only looked at some places; slide each break to where both sides fit best.
  if (total > 1) {
    const stop = (k: number): number => (k < total ? starts[k] : closed ? starts[k - total] + fitter.count : end);
    for (let round = 0; round < 3; round += 1) {
      for (let k = closed ? 0 : 1; k < total; k += 1) {
        const before = k > 0 ? starts[k - 1] : starts[total - 1] - fitter.count;
        const after = stop(k + 1);
        const left = kinds[(k - 1 + total) % total];
        const right = kinds[k];
        const low = Math.max(before + minSamples, starts[k] - Math.ceil((starts[k] - before) / 3));
        const high = Math.min(after - minSamples, starts[k] + Math.ceil((after - starts[k]) / 3));
        let best = starts[k];
        let bestError = Infinity;
        const stride = Math.max(1, Math.floor((high - low) / 80));
        const scan = (from: number, to: number, by: number): void => {
          for (let at = from; at <= to; at += by) {
            const error = primFor(left, before, at).sse + primFor(right, at, after).sse;
            if (error < bestError) {
              bestError = error;
              best = at;
            }
          }
        };
        scan(low, high, stride);
        if (stride > 1) scan(Math.max(low, best - stride), Math.min(high, best + stride), 1);
        if (Number.isFinite(bestError)) starts[k] = best;
      }
    }
  }
  const last = closed ? starts[0] + fitter.count : end;
  let pieces: Piece[] = starts.map((from, k) => {
    const to = k + 1 < total ? starts[k + 1] : last;
    const cut = Math.min(trim, Math.floor((to - from) / 6));
    return { from, to, prim: primFor(kinds[k], from + cut, to - cut).prim };
  });

  const jointsOf = (list: Piece[]): Joint[] => list.map((piece, k) => {
    const next = list[(k + 1) % list.length];
    const spot = fitter.at(piece.to);
    const project = (prim: Prim, where: "start" | "end"): Vec2 =>
      prim.kind === "cubic" ? (where === "start" ? prim.curve.p0 : prim.curve.p1) : projectOnto(prim, spot);
    const onThis = project(piece.prim, "end");
    const onNext = project(next.prim, "start");
    const leaving = directionAt(piece.prim, onThis, "end");
    const entering = directionAt(next.prim, onNext, "start");
    return {
      smooth: dot(leaving, entering) > smoothCos && !(piece.prim.kind === "line" && next.prim.kind === "line"),
      at: lerp(onThis, onNext, 0.5),
      direction: normalize({ x: leaving.x + entering.x, y: leaving.y + entering.y }),
    };
  });
  const joints = jointsOf(pieces);
  /** The joints a curve ends in, read from the points rather than from the arcs it replaces. */
  const loosen = (joint: Joint, index: number): Joint =>
    (dot(fitter.heading(index, true, false), fitter.heading(index, false, true)) > smoothCos
      ? { smooth: true, at: fitter.at(index), direction: fitter.heading(index) }
      : joint);
  const loose = joints.map((joint, k) => loosen(joint, pieces[k].to));

  // Many little arcs in a row are a curve drawn by hand: try one smooth curve instead.
  if (pieces.length >= 3) {
    const size = pieces.length;
    const costOf = (piece: Piece): number => (piece.prim.kind === "line" ? LINE_COST : ARC_COST);
    let first = 0;
    if (closed) {
      const corner = loose.findIndex((joint) => !joint.smooth);
      first = corner >= 0 ? (corner + 1) % size : 0;
    }
    const at = (k: number): Piece => pieces[(first + k) % size];
    const jointAfter = (k: number): Joint => loose[(first + k) % size];
    const best = new Array<number>(size + 1).fill(Infinity);
    const via: Array<{ from: number; curve: CubicSegment | null }> = new Array(size + 1);
    best[0] = 0;
    for (let k = 0; k < size; k += 1) {
      const single = best[k] + costOf(at(k));
      if (single < best[k + 1]) {
        best[k + 1] = single;
        via[k + 1] = { from: k, curve: null };
      }
      let cost = costOf(at(k));
      for (let to = k + 1; to < Math.min(size, k + 16); to += 1) {
        if (!jointAfter(to - 1).smooth) break;
        cost += costOf(at(to));
        const from = at(k).from;
        const until = at(to).to + (at(to).to < from ? fitter.count : 0);
        const longest = Math.max(...Array.from({ length: to - k + 1 }, (_v, i) =>
          at(k + i).prim.kind === "line" ? at(k + i).to - at(k + i).from : 0));
        const price = longest > 0 ? CUBIC_OVER_LINE_COST : CUBIC_COST;
        if (cost <= price || longest > (until - from) * 0.35) continue;
        if (closed && to - k + 1 === size) break;
        const opensAt = k > 0 || closed ? jointAfter(k - 1 + (k === 0 ? size : 0)) : null;
        const endsAt = to < size - 1 || closed ? jointAfter(to) : null;
        const found = fitCubic(
          fitter.run(from, until),
          opensAt?.at ?? fitter.at(from),
          endsAt?.at ?? fitter.at(until),
          opensAt?.smooth ? opensAt.direction : null,
          endsAt?.smooth ? endsAt.direction : null,
          tolerance * 0.9,
        );
        if (found && found.maxError > tolerance * 25) break;
        if (!found || found.maxError > tolerance * 0.9) continue;
        const sum = best[k] + price;
        if (sum < best[to + 1]) {
          best[to + 1] = sum;
          via[to + 1] = { from: k, curve: found.curve };
        }
      }
    }
    if (via.some((entry) => entry?.curve)) {
      const merged: Piece[] = [];
      for (let k = size; k > 0; k = via[k].from) {
        const { from, curve } = via[k];
        const start = at(from).from;
        let stop = at(k - 1).to;
        if (stop < start) stop += fitter.count;
        merged.unshift(curve ? { from: start, to: stop, prim: { kind: "cubic", curve } } : at(from));
      }
      pieces = merged;
      joints.splice(0, joints.length, ...jointsOf(pieces).map((joint, k) => {
        const curves = [pieces[k], pieces[(k + 1) % pieces.length]].filter((piece) => piece.prim.kind === "cubic").length;
        return curves === 2 ? loosen(joint, pieces[k].to) : joint;
      }));
    }
  }
  if (!closed && pieces.length > 0) joints[pieces.length - 1] = { ...joints[pieces.length - 1], smooth: false };

  // Two smooth joints may ask more of a short arc than the points allow. Let go where they do.
  const smooth = joints.map((joint) => joint.smooth);
  const initial = pieces.map((piece) => piece.prim);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    pieces.forEach((piece, k) => { piece.prim = initial[k]; });
    settle(fitter, pieces, smooth, trim);
    let released = false;
    pieces.forEach(({ prim, from, to }, k) => {
      if (prim.kind === "cubic") return;
      const cut = Math.min(trim, Math.floor((to - from) / 6));
      const reached = fitter.misfit(prim, from + cut, to - cut);
      const before = fitter.misfit(initial[k] as Line | Arc, from + cut, to - cut);
      if (reached <= Math.max(tolerance * 1.05, before * 1.05)) return;
      const previous = (k - 1 + pieces.length) % pieces.length;
      if (smooth[k] || smooth[previous]) released = true;
      smooth[k] = false;
      smooth[previous] = false;
    });
    if (!released) break;
  }

  // Where each piece meets the next.
  const limit = Math.max(tolerance * 3, step * 6);
  const meeting = pieces.map((piece, k): Vec2 => {
    const next = pieces[(k + 1) % pieces.length];
    const spot = fitter.at(piece.to);
    if (!closed && k === pieces.length - 1) return piece.prim.kind === "cubic" ? piece.prim.curve.p1 : projectOnto(piece.prim, spot);
    const a = piece.prim;
    const b = next.prim;
    if (a.kind === "cubic" && b.kind === "cubic") return joints[k].at;
    if (a.kind === "cubic") return projectOnto(b as Line | Arc, spot);
    if (b.kind === "cubic") return projectOnto(a, spot);
    if (smooth[k]) {
      if (a.kind === "line" && b.kind === "arc") return projectOnto(a, { x: b.cx, y: b.cy });
      if (b.kind === "line" && a.kind === "arc") return projectOnto(b, { x: a.cx, y: a.cy });
      if (a.kind === "arc" && b.kind === "arc" && Math.hypot(a.cx - b.cx, a.cy - b.cy) > 1e-6) {
        const away = normalize({ x: b.cx - a.cx, y: b.cy - a.cy });
        const towards = a.turn !== b.turn || a.r >= b.r ? 1 : -1;
        const touch = { x: a.cx + towards * away.x * a.r, y: a.cy + towards * away.y * a.r };
        if (dist(touch, spot) < Math.max(limit, (piece.to - piece.from) * step * 0.5)) return touch;
      }
    } else {
      const candidates = crossings(a, b);
      const near = candidates.reduce<Vec2 | null>((found, p) => (!found || dist(p, spot) < dist(found, spot) ? p : found), null);
      if (near && dist(near, spot) <= limit) return near;
    }
    return lerp(projectOnto(a, spot), projectOnto(b, spot), 0.5);
  });

  const scaled: PathPiece[] = pieces.map((piece, k) => {
    const { prim } = piece;
    const from = k > 0 ? meeting[k - 1] : closed ? meeting[pieces.length - 1]
      : prim.kind === "cubic" ? prim.curve.p0 : projectOnto(prim, fitter.at(piece.from));
    const to = meeting[k];
    if (prim.kind === "line") return { kind: "line", from, to };
    if (prim.kind === "arc") return arcBetween(from, to, prim);
    const before = pieces[(k - 1 + pieces.length) % pieces.length].prim;
    const after = pieces[(k + 1) % pieces.length].prim;
    const pinned = (joint: number, neighbour: Prim, p: Vec2): Vec2 | null => {
      if (!joints[joint].smooth) return null;
      return neighbour.kind === "cubic" ? joints[joint].direction : directionAt(neighbour, p, "start");
    };
    const opening = k > 0 || closed ? pinned((k - 1 + pieces.length) % pieces.length, before, from) : null;
    const closing = k < pieces.length - 1 || closed ? pinned(k, after, to) : null;
    const { curve } = fitCubic(fitter.run(piece.from, piece.to), from, to, opening, closing) ?? prim;
    return { kind: "cubic", from, control1: curve.c0, control2: curve.c1, to };
  });

  // How far apart the two really are, both ways round: a point may lie off the
  // pieces, and a corner may stand proud of the points. Points in the blur of a
  // corner do not show where it is, so they do not count.
  let maxError = 0;
  let worst = fitter.at(0);
  pieces.forEach((piece, k) => {
    const previous = (k - 1 + pieces.length) % pieces.length;
    const cut = Math.floor((piece.to - piece.from) / 3);
    const opens = (closed || k > 0) && !smooth[previous] ? Math.min(trim, cut) : 0;
    const closes = (closed || k < pieces.length - 1) && !smooth[k] ? Math.min(trim, cut) : 0;
    const near = [scaled[k], scaled[(k + 1) % scaled.length], scaled[previous]];
    for (let i = piece.from + opens; i <= piece.to - closes; i += 1) {
      const p = fitter.at(i);
      let off = distanceToPiece(near[0], p);
      if (off > maxError) off = Math.min(off, distanceToPiece(near[1], p), distanceToPiece(near[2], p));
      if (off > maxError) {
        maxError = off;
        worst = p;
      }
    }
    if (!closed && k === pieces.length - 1) return;
    let nearest = Infinity;
    const reach = Math.ceil(limit / step) * 2;
    for (let i = piece.to - reach; i <= piece.to + reach; i += 1) {
      if (!closed && (i < 0 || i >= fitter.count)) continue;
      nearest = Math.min(nearest, dist(fitter.at(i), meeting[k]));
    }
    if (nearest - trim * step > maxError) {
      maxError = nearest - trim * step;
      worst = meeting[k];
    }
  });

  return {
    pieces: scaled.map((piece) => {
      if (piece.kind === "line") return { kind: "line", from: out(piece.from), to: out(piece.to) };
      if (piece.kind === "arc") {
        return { kind: "arc", from: out(piece.from), mid: out(piece.mid), to: out(piece.to), center: out(piece.center), radius: piece.radius * extent };
      }
      return { kind: "cubic", from: out(piece.from), control1: out(piece.control1), control2: out(piece.control2), to: out(piece.to) };
    }),
    closed,
    circle: null,
    maxError: maxError * extent,
    maxErrorAt: out(worst),
  };
}
