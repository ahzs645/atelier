import type { Vec2 } from "./vec2";

/** A circle; a radius of 0 is a point, so tangents from a point need no case of their own. */
export interface TangentCircle {
  center: Vec2;
  radius: number;
}

/** An endless straight line through two points. */
export interface TangentLine {
  a: Vec2;
  b: Vec2;
}

export type TangentTarget = TangentCircle | TangentLine;

export interface TangentSegment {
  start: Vec2;
  end: Vec2;
  /** Inner tangents cross between the two circles. */
  inner: boolean;
}

export interface TouchingCircle extends TangentCircle {
  /** Where it touches each target, in the order the targets were given. */
  touches: Vec2[];
}

const EPS = 1e-9;

export function isTangentCircle(target: TangentTarget): target is TangentCircle {
  return "center" in target;
}

const samePoint = (a: Vec2, b: Vec2, gap: number): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= gap;

/**
 * Straight lines touching both circles, from the touch point on `first` to the one on
 * `second`: four when the circles are apart, two when they cross, none when one holds
 * the other. A tangent whose two touch points coincide has no direction and is left out.
 */
export function commonTangents(first: TangentCircle, second: TangentCircle): TangentSegment[] {
  const dx = second.center.x - first.center.x;
  const dy = second.center.y - first.center.y;
  const gap = Math.hypot(dx, dy);
  if (gap < EPS) return [];
  const found: TangentSegment[] = [];
  for (const inner of [false, true]) {
    // The line's normal n satisfies n·d = r1 ∓ r2: both circles on one side, or one on each.
    const along = (first.radius - (inner ? -1 : 1) * second.radius) / gap;
    if (Math.abs(along) > 1 + EPS) continue;
    const across = Math.sqrt(Math.max(0, 1 - along * along));
    for (const side of [1, -1]) {
      const nx = (dx * along - side * dy * across) / gap;
      const ny = (dy * along + side * dx * across) / gap;
      const far = (inner ? -1 : 1) * second.radius;
      const segment = {
        start: { x: first.center.x + nx * first.radius, y: first.center.y + ny * first.radius },
        end: { x: second.center.x + nx * far, y: second.center.y + ny * far },
        inner,
      };
      if (samePoint(segment.start, segment.end, 1e-7)) continue;
      if (found.some((other) => samePoint(other.start, segment.start, 1e-7) && samePoint(other.end, segment.end, 1e-7))) continue;
      found.push(segment);
    }
  }
  return found;
}

type NormalForm = { nx: number; ny: number; d: number };

function normalForm(line: TangentLine): NormalForm | null {
  const dx = line.b.x - line.a.x;
  const dy = line.b.y - line.a.y;
  const length = Math.hypot(dx, dy);
  if (length < EPS) return null;
  const nx = -dy / length;
  const ny = dx / length;
  return { nx, ny, d: nx * line.a.x + ny * line.a.y };
}

function touchPoint(target: TangentTarget, center: Vec2): Vec2 {
  if (!isTangentCircle(target)) {
    const n = normalForm(target);
    if (!n) return target.a;
    const off = n.nx * center.x + n.ny * center.y - n.d;
    return { x: center.x - n.nx * off, y: center.y - n.ny * off };
  }
  const dx = center.x - target.center.x;
  const dy = center.y - target.center.y;
  const length = Math.hypot(dx, dy);
  if (length < EPS) return target.center;
  return { x: target.center.x + (dx / length) * target.radius, y: target.center.y + (dy / length) * target.radius };
}

function touchError(target: TangentTarget, circle: TangentCircle): number {
  if (!isTangentCircle(target)) {
    const n = normalForm(target);
    return n ? Math.abs(Math.abs(n.nx * circle.center.x + n.ny * circle.center.y - n.d) - circle.radius) : Infinity;
  }
  const gap = Math.hypot(circle.center.x - target.center.x, circle.center.y - target.center.y);
  return Math.min(Math.abs(gap - circle.radius - target.radius), Math.abs(gap - Math.abs(circle.radius - target.radius)));
}

function collect(circles: TangentCircle[], targets: TangentTarget[]): TouchingCircle[] {
  const kept: TouchingCircle[] = [];
  for (const circle of circles) {
    if (!(circle.radius > 1e-6) || !Number.isFinite(circle.radius + circle.center.x + circle.center.y)) continue;
    const slack = 1e-6 * Math.max(1, circle.radius);
    if (targets.some((target) => touchError(target, circle) > slack)) continue;
    // The target itself always fits; it is not an answer.
    if (targets.some((target) => isTangentCircle(target) && Math.abs(target.radius - circle.radius) < slack && samePoint(target.center, circle.center, slack))) continue;
    if (kept.some((other) => Math.abs(other.radius - circle.radius) < slack && samePoint(other.center, circle.center, slack))) continue;
    kept.push({ ...circle, touches: targets.map((target) => touchPoint(target, circle.center)) });
  }
  return kept;
}

type Locus = NormalForm | TangentCircle;
const isCircle = (locus: Locus): locus is TangentCircle => "center" in locus;

/** Everywhere the centre may lie for a circle of this radius to touch the target. */
function centreLoci(target: TangentTarget, radius: number): Locus[] {
  if (isTangentCircle(target)) {
    const radii = [target.radius + radius, Math.abs(target.radius - radius)];
    return radii.filter((value) => value > EPS).map((value) => ({ center: target.center, radius: value }));
  }
  const n = normalForm(target);
  return n ? [{ ...n, d: n.d + radius }, { ...n, d: n.d - radius }] : [];
}

function crossings(a: Locus, b: Locus): Vec2[] {
  if (!isCircle(a) && !isCircle(b)) {
    const det = a.nx * b.ny - a.ny * b.nx;
    if (Math.abs(det) < EPS) return [];
    return [{ x: (a.d * b.ny - b.d * a.ny) / det, y: (a.nx * b.d - b.nx * a.d) / det }];
  }
  if (isCircle(a) && isCircle(b)) {
    const dx = b.center.x - a.center.x;
    const dy = b.center.y - a.center.y;
    const gap = Math.hypot(dx, dy);
    if (gap < EPS) return [];
    // Where the two circles cross, both also lie on this line.
    const along = (gap * gap + a.radius * a.radius - b.radius * b.radius) / (2 * gap);
    return crossings({ nx: dx / gap, ny: dy / gap, d: (dx * a.center.x + dy * a.center.y) / gap + along }, a);
  }
  const line = (isCircle(a) ? b : a) as NormalForm;
  const circle = (isCircle(a) ? a : b) as TangentCircle;
  const off = line.d - line.nx * circle.center.x - line.ny * circle.center.y;
  const half = circle.radius * circle.radius - off * off;
  if (half < -1e-9 * Math.max(1, circle.radius * circle.radius)) return [];
  const reach = Math.sqrt(Math.max(0, half));
  const foot = { x: circle.center.x + line.nx * off, y: circle.center.y + line.ny * off };
  return [1, -1].map((side) => ({ x: foot.x - side * line.ny * reach, y: foot.y + side * line.nx * reach }));
}

/** Circles of a set radius touching both targets (lines count as endless). */
export function circlesTouchingTwo(first: TangentTarget, second: TangentTarget, radius: number): TouchingCircle[] {
  if (!(radius > 0)) return [];
  const circles = centreLoci(first, radius).flatMap((a) =>
    centreLoci(second, radius).flatMap((b) => crossings(a, b).map((center) => ({ center, radius }))),
  );
  return collect(circles, [first, second]);
}

type Row = [number, number, number, number];

/** Meeting points of two planes ax + by + cr = d with the cone |p - c| = |r + s|. */
function solvePair(p: Row, q: Row, circle: TangentCircle, sign: number): TangentCircle[] {
  const direction = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
  const size = Math.hypot(direction[0], direction[1], direction[2]);
  const scale = Math.hypot(p[0], p[1], p[2]) * Math.hypot(q[0], q[1], q[2]);
  if (size < 1e-10 * Math.max(scale, EPS)) return [];
  const [ux, uy, ur] = direction.map((value) => value / size);
  // The point of the line nearest the origin: ((p.d q - q.d p) × u) / |p × q|.
  const mx = p[3] * q[0] - q[3] * p[0];
  const my = p[3] * q[1] - q[3] * p[1];
  const mr = p[3] * q[2] - q[3] * p[2];
  const x0 = (my * ur - mr * uy) / size;
  const y0 = (mr * ux - mx * ur) / size;
  const r0 = (mx * uy - my * ux) / size;
  const ex = x0 - circle.center.x;
  const ey = y0 - circle.center.y;
  const er = r0 + sign * circle.radius;
  const a = ux * ux + uy * uy - ur * ur;
  const b = 2 * (ex * ux + ey * uy - er * ur);
  const c = ex * ex + ey * ey - er * er;
  const roots: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) roots.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc < -1e-9 * Math.max(1, b * b)) return [];
    const root = Math.sqrt(Math.max(0, disc));
    roots.push((-b + root) / (2 * a), (-b - root) / (2 * a));
  }
  return roots.map((t) => ({ center: { x: x0 + ux * t, y: y0 + uy * t }, radius: r0 + ur * t }));
}

/**
 * Circles touching all three targets, in any mix of lines, circles and points
 * (Apollonius' problem): up to 8 for circles, 4 for lines.
 */
export function circlesTouchingThree(targets: [TangentTarget, TangentTarget, TangentTarget]): TouchingCircle[] {
  const circles = targets.filter(isTangentCircle);
  const lines = targets.filter((target): target is TangentLine => !isTangentCircle(target)).map(normalForm);
  if (lines.some((line) => !line)) return [];
  // Working near the origin keeps the squares small.
  const origin = isTangentCircle(targets[0]) ? targets[0].center : targets[0].a;
  const local = circles.map((circle) => ({ center: { x: circle.center.x - origin.x, y: circle.center.y - origin.y }, radius: circle.radius }));
  const planes = (lines as NormalForm[]).map((line) => ({ ...line, d: line.d - line.nx * origin.x - line.ny * origin.y }));
  const found: TangentCircle[] = [];
  for (let mask = 0; mask < 8; mask += 1) {
    const sign = (index: number): number => (mask & (1 << index) ? -1 : 1);
    const rows: Row[] = planes.map((line, index) => [line.nx, line.ny, -sign(local.length + index), line.d]);
    if (local.length === 0) {
      const [p, q, s] = rows as [Row, Row, Row];
      const det = (m: number[][]): number =>
        m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) -
        m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) +
        m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);
      const all = [p, q, s];
      const whole = det(all);
      if (Math.abs(whole) < 1e-10) continue;
      const column = (index: number): number => det(all.map((row) => row.slice(0, 3).map((value, at) => (at === index ? row[3] : value)))) / whole;
      found.push({ center: { x: column(0), y: column(1) }, radius: column(2) });
      continue;
    }
    // Taking the first circle's equation from the others leaves planes.
    const base = local[0]!;
    const s0 = sign(0);
    for (let index = 1; index < local.length; index += 1) {
      const other = local[index]!;
      const s1 = sign(index);
      const square = (circle: TangentCircle): number => circle.center.x ** 2 + circle.center.y ** 2 - circle.radius ** 2;
      rows.push([
        2 * (other.center.x - base.center.x),
        2 * (other.center.y - base.center.y),
        2 * (s1 * other.radius - s0 * base.radius),
        square(other) - square(base),
      ]);
    }
    found.push(...solvePair(rows[0]!, rows[1]!, base, s0));
  }
  return collect(found.map((circle) => ({ center: { x: circle.center.x + origin.x, y: circle.center.y + origin.y }, radius: circle.radius })), targets);
}
