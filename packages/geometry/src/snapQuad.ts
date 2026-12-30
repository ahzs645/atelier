import type { RgbaImage } from "./raster";
import type { Vec2 } from "./vec2";

export interface SnappedQuad {
  corners: Vec2[];
  /** Which sides had a clear straight edge to go by; side k runs from corner k to the next. */
  found: boolean[];
}

interface Side {
  /** A point on the side and its direction. */
  at: Vec2;
  along: Vec2;
}

const SAMPLES = 90;
/** How far to either side of the edge its two sides are read, in half pixels. */
const NEAR = 10;
/** How much light each stored brightness stands for. */
const LIGHT = Float32Array.from({ length: 256 }, (_v, i) => (i / 255) ** 2.2);

/**
 * Move four corners picked by eye onto the sheet they were meant for: along each side
 * the straight edge nearby is found from many places at once, and the corners are where
 * those edges meet. That is far finer than a corner can be pointed at, and does not mind
 * a rounded or folded corner. A side without a clear edge stays as it was picked.
 */
export function snapQuad(image: RgbaImage, quad: readonly Vec2[], reach: number): SnappedQuad {
  const sides = quad.map((from, k) => snapSide(image, from, quad[(k + 1) % 4], reach));
  const straight = quad.map((from, k): Side => {
    const to = quad[(k + 1) % 4];
    return sides[k] ?? { at: from, along: { x: to.x - from.x, y: to.y - from.y } };
  });
  const corners = quad.map((picked, k) => {
    const met = meet(straight[(k + 3) % 4], straight[k]);
    return met && Math.hypot(met.x - picked.x, met.y - picked.y) < reach * 2 ? met : picked;
  });
  return { corners, found: sides.map((side) => side !== null) };
}

function meet(a: Side, b: Side): Vec2 | null {
  const cross = a.along.x * b.along.y - a.along.y * b.along.x;
  if (Math.abs(cross) < 1e-6 * Math.hypot(a.along.x, a.along.y) * Math.hypot(b.along.x, b.along.y)) return null;
  const t = ((b.at.x - a.at.x) * b.along.y - (b.at.y - a.at.y) * b.along.x) / cross;
  return { x: a.at.x + a.along.x * t, y: a.at.y + a.along.y * t };
}

function snapSide(image: RgbaImage, from: Vec2, to: Vec2, reach: number): Side | null {
  const { width, height, data } = image;
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (length < 20) return null;
  const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
  const normal = { x: -along.y, y: along.x };
  const half = Math.ceil(reach);
  const span = half * 2 + 1;
  const margin = 3;
  const read = (x: number, y: number): number => {
    const sx = x - 0.5;
    const sy = y - 0.5;
    if (!(sx >= 0 && sy >= 0 && sx < width - 1 && sy < height - 1)) return NaN;
    const ix = Math.floor(sx);
    const iy = Math.floor(sy);
    const at = (iy * width + ix) * 4;
    const below = at + width * 4;
    const grey = (i: number): number => LIGHT[data[i]] * 0.3 + LIGHT[data[i + 1]] * 0.59 + LIGHT[data[i + 2]] * 0.11;
    return (grey(at) * (1 - sx + ix) + grey(at + 4) * (sx - ix)) * (1 - sy + iy) + (grey(below) * (1 - sx + ix) + grey(below + 4) * (sx - ix)) * (sy - iy);
  };

  // How much the picture steps up across the side, at each place along it and each distance off it.
  const steps = new Float32Array(SAMPLES * span);
  const profile = new Float64Array(span + margin * 2);
  const place = (i: number): number => 0.06 + (0.88 * (i + 0.5)) / SAMPLES;
  for (let i = 0; i < SAMPLES; i += 1) {
    const s = place(i) * length;
    for (let k = 0; k < profile.length; k += 1) {
      const off = k - half - margin;
      profile[k] = 255 * Math.sqrt(read(from.x + along.x * s + normal.x * off, from.y + along.y * s + normal.y * off));
    }
    for (let k = 0; k < span; k += 1) {
      const here = k + margin;
      const step = (profile[here + 1] + profile[here + 2] + profile[here + 3] - profile[here - 1] - profile[here - 2] - profile[here - 3]) / 3;
      // Capped, so that one bright mark does not outvote the whole side.
      steps[i * span + k] = Number.isNaN(step) ? 0 : Math.max(-40, Math.min(40, step));
    }
  }

  // The straight line most of the side agrees on, with light and dark the same way round all along it.
  let best = 0;
  let first = 0;
  let last = 0;
  for (let a = 0; a < span; a += 1) {
    for (let b = 0; b < span; b += 1) {
      let sum = 0;
      for (let i = 0; i < SAMPLES; i += 1) sum += steps[i * span + Math.round(a + (b - a) * place(i))];
      if (Math.abs(sum) > Math.abs(best)) {
        best = sum;
        first = a;
        last = b;
      }
    }
  }
  if (Math.abs(best) / SAMPLES < 5) return null;

  // Then each place's own edge, where the light is half way between the two sides, and a
  // line through those. Stored brightness is not light: half way in it lies too far out.
  let spots: Vec2[] = [];
  let guess = { offset: first - half, slope: last - first };
  for (let round = 0; round < 2; round += 1) {
    spots = [];
    for (let i = 0; i < SAMPLES; i += 1) {
      const s = place(i) * length;
      const middle = guess.offset + guess.slope * place(i);
      const light: number[] = [];
      for (let k = -NEAR; k <= NEAR; k += 1) {
        const off = middle + k / 2;
        light.push(read(from.x + along.x * s + normal.x * off, from.y + along.y * s + normal.y * off));
      }
      const one = (light[0] + light[1] + light[2]) / 3;
      const two = (light[NEAR * 2] + light[NEAR * 2 - 1] + light[NEAR * 2 - 2]) / 3;
      if (!(Math.abs(two - one) > 0.02) || Math.sign(two - one) !== Math.sign(best)) continue;
      let crossing = NaN;
      for (let k = 1; k < light.length; k += 1) {
        const before = (light[k - 1] - one) / (two - one) - 0.5;
        const after = (light[k] - one) / (two - one) - 0.5;
        if (before > 0 === after > 0) continue;
        const at = (k - 1 + before / (before - after) - NEAR) / 2;
        if (!(Math.abs(at) >= Math.abs(crossing))) crossing = at;
      }
      if (!Number.isNaN(crossing)) spots.push({ x: s, y: middle + crossing });
    }
    const found = lineThrough(spots);
    if (!found) return null;
    guess = { offset: found.offset, slope: found.slope * length };
  }
  let line = lineThrough(spots);
  for (let round = 0; round < 3 && line; round += 1) {
    const { offset, slope } = line;
    const off = (p: Vec2): number => Math.abs(p.y - offset - slope * p.x);
    const usual = spots.map(off).sort((a, b) => a - b)[spots.length >> 1];
    spots = spots.filter((p) => off(p) <= Math.max(0.3, usual * 3));
    line = lineThrough(spots);
  }
  if (!line || spots.length < SAMPLES * 0.4) return null;
  return {
    at: { x: from.x + normal.x * line.offset, y: from.y + normal.y * line.offset },
    along: { x: along.x + normal.x * line.slope, y: along.y + normal.y * line.slope },
  };
}

function lineThrough(points: readonly Vec2[]): { offset: number; slope: number } | null {
  if (points.length < 8) return null;
  const mx = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const my = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  let xx = 0;
  let xy = 0;
  for (const p of points) {
    xx += (p.x - mx) ** 2;
    xy += (p.x - mx) * (p.y - my);
  }
  const slope = xx > 0 ? xy / xx : 0;
  return { offset: my - slope * mx, slope };
}
