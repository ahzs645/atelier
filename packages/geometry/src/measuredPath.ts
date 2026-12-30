import { polygonArea } from "./polygon";
import { cross, dist, dot, sub } from "./vec2";
import type { Polyline, Vec2 } from "./vec2";

/**
 * One curve of an outline, walked from 0 to 1. Only its points are asked for, so a
 * caller can cut an outline of lines, arcs and any other curve without turning one
 * kind into another.
 */
export interface PathCurve {
  at(t: number): Vec2;
  /** Points between the ends add nothing. */
  straight?: boolean;
}

/** Part of one curve, in its own 0 to 1. */
export interface CurveSpan {
  curve: number;
  from: number;
  to: number;
}

export interface PathCrossing {
  /** Distance along the path. */
  s: number;
  point: Vec2;
  /** Signed distance along the line, from its first point towards its second. */
  along: number;
}

const SAMPLES = 128;
/** Curves meeting at more than this form a corner. */
const CORNER_RAD = (10 * Math.PI) / 180;

type Row = { t: number; s: number; point: Vec2 };

/** Curves joined end to end, measured by distance along them. */
export class MeasuredPath {
  readonly curves: readonly PathCurve[];
  readonly closed: boolean;
  readonly length: number;
  /** Where each curve starts, and at the end the whole length. */
  readonly starts: number[];
  /** Distances at which the direction changes sharply, among them the ends of an open path. */
  readonly corners: number[];
  private readonly rows: Row[][];
  private side = 0;

  constructor(curves: readonly PathCurve[], closed: boolean) {
    this.curves = curves;
    this.closed = closed;
    let s = 0;
    this.starts = [];
    this.rows = curves.map((curve) => {
      this.starts.push(s);
      const count = curve.straight ? 1 : SAMPLES;
      let previous = curve.at(0);
      const rows: Row[] = [{ t: 0, s, point: previous }];
      for (let index = 1; index <= count; index += 1) {
        const point = curve.at(index / count);
        s += dist(previous, point);
        rows.push({ t: index / count, s, point });
        previous = point;
      }
      return rows;
    });
    this.starts.push(s);
    this.length = s;
    const joints = closed ? curves.map((_, index) => index) : curves.map((_, index) => index).slice(1);
    this.corners = joints
      .filter((index) => {
        const before = this.curveDirection((index + curves.length - 1) % curves.length, 1);
        return Math.abs(turnBetween(before, this.curveDirection(index, 0))) > CORNER_RAD;
      })
      .map((index) => this.starts[index]);
    if (!closed) this.corners.push(0, s);
    this.corners.sort((a, b) => a - b);
  }

  /** A distance brought into the path: round again when it is closed, else held at its ends. */
  wrap(s: number): number {
    if (!this.closed) return Math.max(0, Math.min(this.length, s));
    const inside = s % this.length;
    return inside < 0 ? inside + this.length : inside;
  }

  /** The curve at a distance. On a joint, `before` picks the curve that ends there. */
  locate(s: number, before = false): { curve: number; t: number } {
    let at = this.wrap(s);
    if (before && at < 1e-9 && this.closed) at = this.length;
    let curve = 0;
    while (
      curve < this.curves.length - 1 &&
      (before ? this.starts[curve + 1] < at - 1e-9 : this.starts[curve + 1] <= at + 1e-9)
    ) curve += 1;
    const rows = this.rows[curve];
    let low = 0;
    let high = rows.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (rows[middle].s <= at) low = middle;
      else high = middle;
    }
    const [a, b] = [rows[low], rows[high]];
    const share = b.s - a.s < 1e-12 ? 0 : Math.max(0, Math.min(1, (at - a.s) / (b.s - a.s)));
    return { curve, t: a.t + (b.t - a.t) * share };
  }

  at(s: number): Vec2 {
    const { curve, t } = this.locate(s);
    return this.curves[curve].at(t);
  }

  /** Unit direction of travel just after a distance, or just before it. */
  direction(s: number, before = false): Vec2 {
    const { curve, t } = this.locate(s, before);
    return this.curveDirection(curve, t);
  }

  distanceAt(curve: number, t: number): number {
    const rows = this.rows[curve];
    const index = Math.min(rows.length - 2, Math.max(0, Math.floor(t * (rows.length - 1))));
    const [a, b] = [rows[index], rows[index + 1]];
    return a.s + ((b.s - a.s) * (t - a.t)) / (b.t - a.t);
  }

  /** The curves between two distances, at most once round. On a closed path they may lie on any lap. */
  spans(begin: number, finish: number): CurveSpan[] {
    const spans: CurveSpan[] = [];
    const from = this.closed ? this.wrap(begin) : begin;
    const to = from + finish - begin;
    const laps = this.closed ? [0, this.length] : [0];
    for (const lap of laps) {
      this.curves.forEach((_, curve) => {
        const start = Math.max(from, this.starts[curve] + lap);
        const end = Math.min(to, this.starts[curve + 1] + lap);
        if (end - start < 1e-7) return;
        const [first, last] = [this.starts[curve] + lap, this.starts[curve + 1] + lap];
        spans.push({
          curve,
          from: start - first < 1e-7 ? 0 : this.locate(start - lap).t,
          to: last - end < 1e-7 ? 1 : this.locate(end - lap, true).t,
        });
      });
    }
    return spans;
  }

  nearest(target: Vec2): { s: number; point: Vec2; distance: number } {
    let best = { s: 0, point: this.curves[0].at(0), distance: Infinity };
    this.rows.forEach((rows, curve) => {
      for (let index = 1; index < rows.length; index += 1) {
        const [a, b] = [rows[index - 1], rows[index]];
        const step = sub(b.point, a.point);
        const lengthSq = dot(step, step);
        const share = lengthSq < 1e-18 ? 0 : Math.max(0, Math.min(1, dot(sub(target, a.point), step) / lengthSq));
        const chord = { x: a.point.x + step.x * share, y: a.point.y + step.y * share };
        if (dist(chord, target) > best.distance + 0.01) continue;
        const point = this.curves[curve].at(a.t + (b.t - a.t) * share);
        const distance = dist(point, target);
        if (distance < best.distance - 1e-9) best = { s: a.s + (b.s - a.s) * share, point, distance };
      }
    });
    return best;
  }

  /** Where the path crosses the endless line through `a` and `b`, in path order. */
  crossings(a: Vec2, b: Vec2): PathCrossing[] {
    const length = dist(a, b) || 1;
    const along = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
    const side = (point: Vec2): number => cross(along, sub(point, a));
    const found: PathCrossing[] = [];
    const add = (s: number, point: Vec2): void => {
      const last = found[found.length - 1];
      const known = (other: PathCrossing | undefined): boolean =>
        other !== undefined && dist(other.point, point) < 1e-6 &&
        (Math.abs(other.s - s) < 1e-3 || (this.closed && Math.abs(Math.abs(other.s - s) - this.length) < 1e-3));
      if (!known(last) && !known(found[0])) found.push({ s, point, along: dot(along, sub(point, a)) });
    };
    this.rows.forEach((rows, curve) => {
      for (let index = 1; index < rows.length; index += 1) {
        const [low, high] = [rows[index - 1], rows[index]];
        const [atLow, atHigh] = [side(low.point), side(high.point)];
        if (Math.abs(atLow) < 1e-9) add(low.s, low.point);
        if (Math.abs(atHigh) < 1e-9) add(high.s, high.point);
        if (Math.abs(atLow) < 1e-9 || Math.abs(atHigh) < 1e-9 || atLow > 0 === atHigh > 0) continue;
        let [from, to] = [low.t, high.t];
        for (let step = 0; step < 60; step += 1) {
          const middle = (from + to) / 2;
          if (side(this.curves[curve].at(middle)) > 0 === atLow > 0) from = middle;
          else to = middle;
        }
        const t = (from + to) / 2;
        add(low.s + ((high.s - low.s) * (t - low.t)) / (high.t - low.t), this.curves[curve].at(t));
      }
    });
    return found.sort((first, second) => first.s - second.s);
  }

  /** Points along the path, dense enough on curves to test against. */
  polyline(from = 0, to = this.length, perCurve = 32): Polyline {
    return this.spans(from, to).flatMap(({ curve, from: start, to: end }, index) => {
      const steps = this.curves[curve].straight ? 1 : Math.max(2, Math.ceil(perCurve * (end - start)));
      const points = Array.from({ length: steps + 1 }, (_, step) => this.curves[curve].at(start + ((end - start) * step) / steps));
      return index === 0 ? points : points.slice(1);
    });
  }

  /** Unit direction into the area a closed path goes round, square to it. */
  inward(s: number): Vec2 {
    const { x, y } = this.direction(s);
    this.side ||= polygonArea(this.polyline()) >= 0 ? 1 : -1;
    return { x: -y * this.side, y: x * this.side };
  }

  /** How far the path runs on from here before a corner. */
  roomBeforeCorner(s: number, backwards: boolean): number {
    const at = this.wrap(s);
    let room = this.closed ? this.length : backwards ? at : this.length - at;
    for (const corner of this.corners) {
      let gap = backwards ? at - corner : corner - at;
      if (this.closed && gap < 0) gap += this.length;
      if (gap >= 0) room = Math.min(room, gap);
    }
    return room;
  }

  private curveDirection(curve: number, t: number): Vec2 {
    const h = 1e-5;
    const [a, b] = [this.curves[curve].at(Math.max(0, t - h)), this.curves[curve].at(Math.min(1, t + h))];
    const length = dist(a, b) || 1;
    return { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
  }
}

/** Signed turn from one direction to another. */
export function turnBetween(from: Vec2, to: Vec2): number {
  return Math.atan2(cross(from, to), dot(from, to));
}

function segmentsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const [ab, cd] = [sub(b, a), sub(d, c)];
  const denominator = cross(ab, cd);
  if (Math.abs(denominator) < 1e-12) return null;
  const t = cross(sub(c, a), cd) / denominator;
  const u = cross(sub(c, a), ab) / denominator;
  // Touching is not crossing.
  const [slackT, slackU] = [1e-6 / (Math.hypot(ab.x, ab.y) || 1), 1e-6 / (Math.hypot(cd.x, cd.y) || 1)];
  if (t <= slackT || t >= 1 - slackT || u <= slackU || u >= 1 - slackU) return null;
  return { x: a.x + ab.x * t, y: a.y + ab.y * t };
}

const apart = (a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean =>
  Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x) ||
  Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y);

/** The first place a line runs through itself, or null. Touching does not count. */
export function selfCrossing(points: Polyline, closed: boolean): Vec2 | null {
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i += 1) {
    const [a, b] = [points[i], points[(i + 1) % points.length]];
    for (let j = i + 2; j < count; j += 1) {
      if (closed && i === 0 && j === count - 1) continue;
      const [c, d] = [points[j], points[(j + 1) % points.length]];
      if (apart(a, b, c, d)) continue;
      const point = segmentsCross(a, b, c, d);
      if (point) return point;
    }
  }
  return null;
}

/** The first place two closed lines cross, or null. */
export function outlinesCross(first: Polyline, second: Polyline): Vec2 | null {
  for (let i = 0; i < first.length; i += 1) {
    const [a, b] = [first[i], first[(i + 1) % first.length]];
    for (let j = 0; j < second.length; j += 1) {
      const [c, d] = [second[j], second[(j + 1) % second.length]];
      if (apart(a, b, c, d)) continue;
      const point = segmentsCross(a, b, c, d);
      if (point) return point;
    }
  }
  return null;
}
