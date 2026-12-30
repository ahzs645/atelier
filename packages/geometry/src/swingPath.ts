import { type CurveSpan, type MeasuredPath, turnBetween } from "./measuredPath";
import { cubicAt, cubicLength, type CubicSegment } from "./curves";
import { dist, dot, sub } from "./vec2";
import type { Vec2 } from "./vec2";

/**
 * Slash and spread: a sheet is cut, one side is swung about a point of the cut, and
 * every line the cut went through is joined up again smoothly. Beyond the pivot the
 * two sides close up instead of opening, and there the lines are trimmed back.
 */

export type JoinCurve =
  | { kind: "line"; start: Vec2; end: Vec2 }
  | { kind: "arc"; start: Vec2; mid: Vec2; end: Vec2 }
  | { kind: "cubic"; segment: CubicSegment };

export interface PathJoin {
  curve: JoinCurve;
  length: number;
  /** Taken off the path on either side to make room for the join. */
  trimBefore: number;
  trimAfter: number;
  /** How much longer the path is for it; below 0 when it closes. */
  gain: number;
}

export type SwungPathPart =
  | (CurveSpan & { kind: "kept"; swung: boolean })
  /** `at` is where the cut was, as a distance along the path. */
  | { kind: "join"; join: PathJoin; at: number };

/**
 * `corner`: two sides meeting at a corner cannot close. `room`: too close to a corner to
 * close this far. `slant`: the cut runs so much along the path that no turn changes its
 * length that far.
 */
export type SwingProblem = "corner" | "room" | "slant";

/** Whether a place on a path moves, told by where it is and how far along the path. */
export type IsSwung = (point: Vec2, s: number) => boolean;

export interface Swing {
  pivot: Vec2;
  /** Radians, positive from +x towards +y. */
  angle: number;
}

const SAME_POINT = 1e-4;
/** What is left of a curve below this is not worth keeping. */
const SLIVER = 1e-3;
/** Closer to a corner than this is at the corner. */
const AT_CORNER = 0.02;
/** A step to the side is spread over this many times its height at each end. */
const STEP_REACH = 1.5;

export function swingPoint(point: Vec2, { pivot, angle }: Swing): Vec2 {
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const [x, y] = [point.x - pivot.x, point.y - pivot.y];
  return { x: pivot.x + x * cos - y * sin, y: pivot.y + x * sin + y * cos };
}

export function joinCurveAt(curve: JoinCurve, t: number): Vec2 {
  if (curve.kind === "cubic") return cubicAt(curve.segment, t);
  const { start, end } = curve;
  if (curve.kind === "line") return { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t };
  // Twice the angle between the chord and a line to the middle is half the sweep.
  const half = 2 * turnBetween(sub(end, start), sub(curve.mid, start));
  const chord = dist(start, end);
  const radius = chord / (2 * Math.sin(half));
  const center = {
    x: (start.x + end.x) / 2 + ((end.y - start.y) / chord) * radius * Math.cos(half),
    y: (start.y + end.y) / 2 - ((end.x - start.x) / chord) * radius * Math.cos(half),
  };
  return swingPoint(start, { pivot: center, angle: -2 * half * t });
}

/** A curve from one end to another that leaves and arrives in the given directions. */
export function smoothJoin(start: Vec2, leaving: Vec2, end: Vec2, arriving: Vec2): { curve: JoinCurve; length: number } {
  const chord = sub(end, start);
  const length = Math.hypot(chord.x, chord.y);
  const [first, second] = [turnBetween(leaving, chord), turnBetween(chord, arriving)];
  if (Math.abs(first) < 1e-6 && Math.abs(second) < 1e-6) return { curve: { kind: "line", start, end }, length };
  if (Math.abs(first - second) < 4e-3 && Math.abs(first) < Math.PI / 2) {
    // The same turn at both ends is an arc.
    const turn = (first + second) / 2;
    const rise = Math.tan(turn / 2) / 2;
    const mid = { x: (start.x + end.x) / 2 + chord.y * rise, y: (start.y + end.y) / 2 - chord.x * rise };
    return { curve: { kind: "arc", start, mid, end }, length: (length * turn) / Math.sin(turn) };
  }
  const reach = length / 3;
  const segment = {
    p0: start,
    c0: { x: start.x + leaving.x * reach, y: start.y + leaving.y * reach },
    c1: { x: end.x - arriving.x * reach, y: end.y - arriving.y * reach },
    p1: end,
  };
  return { curve: { kind: "cubic", segment }, length: cubicLength(segment, 256) };
}

/** Joins the path at one cut, with the part before it, the part after it, or neither swung. */
function joinAt(
  path: MeasuredPath,
  s: number,
  swing: Swing,
  swungBefore: boolean,
  swungAfter: boolean,
  roomBefore: number,
  roomAfter: number,
): PathJoin | null | SwingProblem {
  const place = (swung: boolean) => (point: Vec2): Vec2 => (swung ? swingPoint(point, swing) : point);
  const turn = (swung: boolean) => (direction: Vec2): Vec2 =>
    swung ? swingPoint(direction, { pivot: { x: 0, y: 0 }, angle: swing.angle }) : direction;
  const corner = path.at(s);
  const [end, start] = [place(swungBefore)(corner), place(swungAfter)(corner)];
  const gap = dist(end, start);
  if (gap < SAME_POINT) return null;
  const [leaving, arriving] = [turn(swungBefore)(path.direction(s, true)), turn(swungAfter)(path.direction(s))];
  const step = sub(start, end);
  const middle = { x: leaving.x + arriving.x, y: leaving.y + arriving.y };
  const forward = dot(step, middle) / (Math.hypot(middle.x, middle.y) || 1);
  if (roomBefore < AT_CORNER || roomAfter < AT_CORNER) {
    // A gap between two sides that met at a corner becomes a short side of its own.
    return forward > 0
      ? { curve: { kind: "line", start: end, end: start }, length: gap, trimBefore: 0, trimAfter: 0, gain: gap }
      : "corner";
  }
  if (forward > 0) {
    const plain = smoothJoin(end, leaving, start, arriving);
    if (plain.curve.kind !== "cubic") return { ...plain, trimBefore: 0, trimAfter: 0, gain: plain.length };
  }
  const overlap = Math.max(0, -forward);
  const sideways = Math.sqrt(Math.max(0, gap * gap - forward * forward));
  const wanted = Math.max(overlap, STEP_REACH * sideways, 0.01);
  const trim = Math.min(wanted, 0.95 * roomBefore, 0.95 * roomAfter);
  if (trim < 0.6 * overlap) return "room";
  const { curve, length } = smoothJoin(
    place(swungBefore)(path.at(s - trim)),
    turn(swungBefore)(path.direction(s - trim)),
    place(swungAfter)(path.at(s + trim)),
    turn(swungAfter)(path.direction(s + trim)),
  );
  return { curve, length, trimBefore: trim, trimAfter: trim, gain: length - 2 * trim };
}

type Section = { from: number; to: number; swung: boolean };

/** The path between its cuts, starting at the first cut when it is closed. */
function sectionsOf(path: MeasuredPath, cuts: readonly number[], isSwung: IsSwung): Section[] {
  const sorted = cuts.map((s) => path.wrap(s)).sort((a, b) => a - b);
  const stops = path.closed ? [...sorted, sorted[0] + path.length] : [0, ...sorted, path.length];
  const sections: Section[] = [];
  for (let index = 1; index < stops.length; index += 1) {
    const [from, to] = [stops[index - 1], stops[index]];
    if (to - from < 1e-6) continue;
    const swung = isSwung(path.at((from + to) / 2), path.wrap((from + to) / 2));
    const previous = sections[sections.length - 1];
    // The cut only touched the line here.
    if (previous && previous.swung === swung) previous.to = to;
    else sections.push({ from, to, swung });
  }
  return sections;
}

function room(path: MeasuredPath, s: number, section: Section, backwards: boolean, shared: boolean): number {
  const span = section.to - section.from;
  return Math.min(path.roomBeforeCorner(s, backwards), shared ? span / 2 : span);
}

/**
 * Swings the parts of a path for which `isSwung` holds and joins it up at the cuts.
 * The parts come back in the order the path is walked.
 */
export function swingPath(
  path: MeasuredPath,
  cuts: readonly number[],
  isSwung: IsSwung,
  swing: Swing,
): { parts: SwungPathPart[] } | { problem: SwingProblem } {
  if (cuts.length === 0) {
    const swung = isSwung(path.at(path.length / 2), path.length / 2);
    return { parts: path.spans(0, path.length).map((span) => ({ kind: "kept", ...span, swung })) };
  }
  const sections = sectionsOf(path, cuts, isSwung);
  const cyclic = path.closed && sections.length > 1 && sections[0].swung !== sections[sections.length - 1].swung;
  const joins: Array<PathJoin | null> = [];
  for (let index = 0; index < sections.length; index += 1) {
    const next = sections[index + 1] ?? (cyclic ? sections[0] : null);
    if (!next) break;
    const section = sections[index];
    const joinedTwice = path.closed || sections.length > 2;
    const result = joinAt(path, section.to, swing, section.swung, next.swung,
      room(path, section.to, section, true, joinedTwice), room(path, section.to, next, false, joinedTwice));
    if (typeof result === "string") return { problem: result };
    joins.push(result);
  }
  const parts: SwungPathPart[] = [];
  sections.forEach(({ from, to, swung }, index) => {
    const before = index > 0 ? joins[index - 1] : cyclic ? joins[joins.length - 1] : null;
    const after = joins[index] ?? null;
    for (const span of path.spans(from + (before?.trimAfter ?? 0), to - (after?.trimBefore ?? 0))) {
      if (path.distanceAt(span.curve, span.to) - path.distanceAt(span.curve, span.from) < SLIVER) continue;
      parts.push({ kind: "kept", ...span, swung });
    }
    if (after) parts.push({ kind: "join", join: after, at: path.wrap(to) });
  });
  return { parts };
}

/**
 * The turn that makes a path longer at one cut by exactly `gain`, or shorter when it is
 * below 0. The other cuts are where the path is cut besides.
 */
export function swingForGain(
  path: MeasuredPath,
  cut: number,
  cuts: readonly number[],
  isSwung: IsSwung,
  pivot: Vec2,
  gain: number,
): { angle: number } | { problem: SwingProblem } {
  const reach = dist(pivot, path.at(cut));
  const measure = (angle: number): number | SwingProblem => {
    const result = swingPath(path, cuts, isSwung, { pivot, angle });
    if ("problem" in result) return result.problem;
    return result.parts.reduce((sum, part) =>
      sum + (part.kind === "join" && Math.abs(part.at - path.wrap(cut)) < 1e-6 ? part.join.gain : 0), 0);
  };
  if (gain === 0 || reach < 1e-6) return { angle: 0 };
  const sign = Math.sign(gain) * (isSwung(path.at(cut + 1e-3), path.wrap(cut + 1e-3)) ? 1 : -1) * openingTurn(path, cut, pivot);
  const reached = (got: number) => got * Math.sign(gain) >= Math.abs(gain);
  // Both ends of the search stay where the join can be made.
  let low = 0;
  let high = 0;
  for (let size = Math.min(Math.abs(gain) / reach, 3); ; size *= 1.3) {
    const got = measure(sign * Math.min(size, 3.1));
    if (typeof got === "string") return { problem: got };
    high = Math.min(size, 3.1);
    if (reached(got)) break;
    if (high >= 3.1) return { problem: "slant" };
    low = high;
  }
  for (let step = 0; step < 60 && high - low > 1e-13; step += 1) {
    const middle = (low + high) / 2;
    const got = measure(sign * middle);
    if (typeof got === "string" || reached(got)) high = middle;
    else low = middle;
  }
  const last = measure(sign * high);
  return typeof last === "string" ? { problem: last } : { angle: sign * high };
}

/** 1 when turning the part after the cut by a positive angle opens it, else -1. */
function openingTurn(path: MeasuredPath, cut: number, pivot: Vec2): 1 | -1 {
  const arm = sub(path.at(cut), pivot);
  return dot({ x: -arm.y, y: arm.x }, path.direction(cut)) >= 0 ? 1 : -1;
}
