import type { MeasuredPath } from "./measuredPath";
import type { Vec2 } from "./vec2";
import { dist } from "./vec2";

export interface DartOptions {
  /** Middle of the dart, as a distance along the outline. */
  at: number;
  /** Length of edge the dart takes out. */
  width: number;
  /** From the edge to the bottom of a point or a bend, or to the middle of a drilled hole. */
  depth: number;
  /** `point` as cut; `round` a small bend between the sides; `drilled` a hole the sides run into. */
  tip: "point" | "round" | "drilled";
  /** Radius of the bend or of the hole. */
  tipRadius: number;
}

export interface Dart {
  /** Where it leaves and joins the outline again, as distances along it. */
  from: number;
  to: number;
  /** Down one side, as walked along the outline, and up the other. Equally long. */
  legs: [[Vec2, Vec2], [Vec2, Vec2]];
  /** Joins the two sides at the bottom; null for a point. */
  tip: { start: Vec2; mid: Vec2; end: Vec2 } | null;
  /** Where the two sides would meet. Past the bottom of a bend. */
  apex: Vec2;
}

/** A V cut into an outline from its edge, both sides equally long, or null when its tip does not fit. */
export function dartInto(path: MeasuredPath, { at, width, depth, tip, tipRadius }: DartOptions): Dart | null {
  const [from, to] = [at - width / 2, at + width / 2];
  const [a, b] = [path.at(from), path.at(to)];
  const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const mouth = dist(a, b);
  if (mouth < 1e-6 || depth <= 0) return null;
  // Square to the mouth, so both sides come out the same length on a curved edge too.
  const inside = path.inward(at);
  const across = { x: (b.x - a.x) / mouth, y: (b.y - a.y) / mouth };
  const sign = -across.y * inside.x + across.x * inside.y >= 0 ? 1 : -1;
  const down = { x: -across.y * sign, y: across.x * sign };
  const edge = path.at(at);
  const drop = depth + (edge.x - middle.x) * down.x + (edge.y - middle.y) * down.y;
  const point = (over: number, under: number): Vec2 =>
    ({ x: middle.x + across.x * over + down.x * under, y: middle.y + across.y * over + down.y * under });
  const half = mouth / 2;
  if (tip === "point" || tipRadius <= 0) {
    const apex = point(0, drop);
    return { from, to, legs: [[a, apex], [apex, b]], tip: null, apex };
  }
  if (tip === "drilled") {
    // The sides run at the middle of the hole and stop at its rim.
    const side = Math.hypot(half, drop);
    if (tipRadius > side * 0.9) return null;
    const [over, under] = [(half * tipRadius) / side, drop * (1 - tipRadius / side)];
    const [start, end] = [point(-over, under), point(over, under)];
    return { from, to, legs: [[a, start], [end, b]], tip: { start, mid: point(0, drop + tipRadius), end }, apex: point(0, drop) };
  }
  // The sides touch a circle standing on the bottom, so it is as deep as asked however narrow.
  const centre = drop - tipRadius;
  if (half <= tipRadius || centre <= 0) return null;
  const reach = Math.hypot(half, centre);
  const touch = Math.sqrt(reach * reach - tipRadius * tipRadius);
  const inward = (half * touch - centre * tipRadius) / (reach * reach);
  const under = (centre * touch + half * tipRadius) / (reach * reach);
  const [start, end] = [point(-half + inward * touch, under * touch), point(half - inward * touch, under * touch)];
  return { from, to, legs: [[a, start], [end, b]], tip: { start, mid: point(0, drop), end }, apex: point(0, (half * under) / inward) };
}
