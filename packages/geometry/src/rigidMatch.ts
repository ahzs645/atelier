import { cross, dist, sub } from "./vec2";
import type { Polyline, Transform2, Vec2 } from "./vec2";

export interface RigidMatch {
  /** Turns and shifts, and mirrors if it has to. Never resizes. */
  transform: Transform2;
  /** Indexes `[from, to]` of the lines that fall on each other. */
  pairs: [number, number][];
}

/** The longest lines are tried first: they give the steadiest direction. */
const LINES_TRIED = 8;
const PARTNERS_TRIED = 24;

function farthest(line: Polyline): { index: number; length: number } {
  let index = 0;
  let length = 0;
  line.forEach((point, at) => {
    const reach = dist(line[0], point);
    if (reach > length) {
      index = at;
      length = reach;
    }
  });
  return { index, length };
}

function motion(a: Vec2, a2: Vec2, b: Vec2, b2: Vec2, mirrored: boolean): Transform2 {
  const u = sub(a2, a);
  const v = sub(b2, b);
  const flip = mirrored ? -1 : 1;
  const size = Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y);
  const cos = (u.x * v.x + flip * u.y * v.y) / size;
  const sin = (u.x * v.y - flip * u.y * v.x) / size;
  return (p) => {
    const x = p.x - a.x;
    const y = (p.y - a.y) * flip;
    return { x: b.x + x * cos - y * sin, y: b.y + x * sin + y * cos };
  };
}

/**
 * Finds a set of lines again after it was moved, turned or mirrored as a whole,
 * even when some of its lines have been changed, removed or added since.
 *
 * Returns the motion that brings the most `from` lines onto a line of `to`,
 * point for point. Lines at the same index win a tie. Null when nothing fits.
 */
export function matchRigid(from: Polyline[], to: Polyline[], tolerance = 1e-3): RigidMatch | null {
  const cell = Math.max(tolerance * 4, 1e-9);
  const key = (x: number, y: number) => `${x},${y}`;
  const byStart = new Map<string, number[]>();
  to.forEach((line, index) => {
    if (line.length === 0) return;
    const at = key(Math.floor(line[0].x / cell), Math.floor(line[0].y / cell));
    const there = byStart.get(at);
    if (there) there.push(index);
    else byStart.set(at, [index]);
  });

  const pairsUnder = (transform: Transform2) => {
    const pairs: [number, number][] = [];
    const taken = new Set<number>();
    from.forEach((line, index) => {
      if (line.length === 0) return;
      const moved = line.map(transform);
      const cx = Math.floor(moved[0].x / cell);
      const cy = Math.floor(moved[0].y / cell);
      let found = -1;
      for (let x = cx - 1; x <= cx + 1; x += 1) {
        for (let y = cy - 1; y <= cy + 1; y += 1) {
          for (const other of byStart.get(key(x, y)) ?? []) {
            if (taken.has(other) || to[other].length !== moved.length || found === index) continue;
            if (moved.every((point, i) => dist(point, to[other][i]) <= tolerance) && (found < 0 || other === index)) found = other;
          }
        }
      }
      if (found >= 0) {
        taken.add(found);
        pairs.push([index, found]);
      }
    });
    return pairs;
  };

  const longest = from
    .map((line, index) => ({ index, reach: farthest(line) }))
    .filter((entry) => entry.reach.length > tolerance)
    .sort((a, b) => b.reach.length - a.reach.length)
    .slice(0, LINES_TRIED);

  let best: RigidMatch | null = null;
  for (const { index, reach } of longest) {
    const line = from[index];
    const start = line[0];
    const end = line[reach.index];
    const fits = (other: Polyline) =>
      other.length === line.length &&
      line.every((point, i) => Math.abs(dist(start, point) - dist(other[0], other[i])) <= tolerance && Math.abs(dist(end, point) - dist(other[reach.index], other[i])) <= tolerance);
    const partners = to.flatMap((other, at) => (fits(other) ? [at] : []));
    partners.sort((a, b) => Number(b === index) - Number(a === index));
    for (const at of partners.slice(0, PARTNERS_TRIED)) {
      const other = to[at];
      const side = (points: Polyline) => {
        const along = sub(points[reach.index], points[0]);
        return points.map((point) => cross(along, sub(point, points[0]))).find((area) => Math.abs(area) > tolerance * reach.length) ?? 0;
      };
      const turn = Math.sign(side(line)) * Math.sign(side(other));
      // A straight line fits both ways round.
      for (const mirrored of turn === 0 ? [false, true] : [turn < 0]) {
        const transform = motion(start, end, other[0], other[reach.index], mirrored);
        const pairs = pairsUnder(transform);
        if (pairs.length > (best?.pairs.length ?? 0)) best = { transform, pairs };
        if (best && best.pairs.length === from.length) return best;
      }
    }
  }
  return best;
}
