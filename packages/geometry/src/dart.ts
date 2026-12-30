import type { MeasuredPath } from "./measuredPath";
import type { Vec2 } from "./vec2";
import { dist } from "./vec2";

export interface DartOptions {
  /** Middle of the dart, as a distance along the outline. */
  at: number;
  /** Length of edge the dart takes out. */
  width: number;
  /** From the edge to where the two sides would meet in a point. */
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
  /** Where the two sides would meet. */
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
  const apex = { x: middle.x + down.x * drop, y: middle.y + down.y * drop };
  const side = Math.hypot(mouth / 2, drop);
  const [sin, cos] = [mouth / 2 / side, drop / side];
  if (tip === "point" || tipRadius <= 0) return { from, to, legs: [[a, apex], [apex, b]], tip: null, apex };
  // Along each side from the apex: to where a bend touches it, or to the rim of the hole.
  const short = tip === "round" ? (tipRadius * cos) / sin : tipRadius;
  if (short > side * 0.9) return null;
  const on = (end: Vec2): Vec2 => ({ x: apex.x + ((end.x - apex.x) * short) / side, y: apex.y + ((end.y - apex.y) * short) / side });
  const lowest = tip === "round" ? tipRadius / sin - tipRadius : -tipRadius;
  const mid = { x: apex.x - down.x * lowest, y: apex.y - down.y * lowest };
  const [start, end] = [on(a), on(b)];
  return { from, to, legs: [[a, start], [end, b]], tip: { start, mid, end }, apex };
}
