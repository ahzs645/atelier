import { arcToPolyline } from "./arcs";
import { flattenCubic } from "./curves";
import { applyHomography } from "./homography";
import type { Homography } from "./homography";
import { pathPiecePoints } from "./fitPath";
import type { TracedPath } from "./tracePicture";
import type { RgbaImage } from "./raster";
import { dist, lerp } from "./vec2";
import type { Polyline, Vec2 } from "./vec2";

/**
 * Photos of shapes whose true size is known, drawn here rather than taken, so that a
 * traced outline can be compared with the truth in millimetres. Tests only.
 */

export type Colour = readonly [number, number, number];
export type Surface = Colour | ((x: number, y: number) => Colour);
export interface SceneShape {
  /** Outline first, then openings. */
  loops: Polyline[];
  colour: Surface;
}

export interface Scene {
  width: number;
  height: number;
  /** From millimetres on the table to photo pixels. */
  toPhoto: Homography;
  ground: Surface;
  shapes: SceneShape[];
  /** Light at a place on the table, 1 for full. */
  light?: (x: number, y: number) => number;
  /** Lens blur, in photo pixels. */
  blur?: number;
  /** Sensor noise, in 255ths. */
  noise?: number;
}

export function randomFrom(seed: number): () => number {
  let state = seed % 2147483647 || 1;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

const encode = (light: number): number => {
  const v = Math.max(0, Math.min(1, light));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
};
const decode = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);

/** The share of each pixel that lies inside the loops (even-odd). */
export function coverage(loops: readonly Polyline[], width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  const rows = 4;
  const edges = loops.flatMap((loop) => loop.map((p, i) => [p, loop[(i + 1) % loop.length]] as const));
  const crossings: number[][] = Array.from({ length: height * rows }, () => []);
  for (const [a, b] of edges) {
    const top = Math.max(0, Math.ceil(Math.min(a.y, b.y) * rows - 0.5));
    const bottom = Math.min(height * rows - 1, Math.ceil(Math.max(a.y, b.y) * rows - 0.5) - 1);
    for (let row = top; row <= bottom; row += 1) crossings[row].push(a.x + ((b.x - a.x) * ((row + 0.5) / rows - a.y)) / (b.y - a.y));
  }
  crossings.forEach((xs, row) => {
    xs.sort((p, q) => p - q);
    const base = Math.floor(row / rows) * width;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, xs[k]);
      const to = Math.min(width, xs[k + 1]);
      for (let x = Math.floor(from); x < to; x += 1) out[base + x] += (Math.min(to, x + 1) - Math.max(from, x)) / rows;
    }
  });
  return out;
}

export function renderScene(scene: Scene, seed = 11): RgbaImage {
  const { width, height, toPhoto } = scene;
  const count = width * height;
  const channels = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
  const [a, b, c, d, e, f, g, h, i] = toPhoto;
  // Its own inverse, up to scale, is all that places need.
  const back = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  const covers = scene.shapes.map((shape) => coverage(shape.loops.map((loop) => loop.map((p) => applyHomography(toPhoto, p))), width, height));
  const at = (surface: Surface, x: number, y: number): Colour => (typeof surface === "function" ? surface(x, y) : surface);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const w = back[6] * (x + 0.5) + back[7] * (y + 0.5) + back[8];
      const mx = (back[0] * (x + 0.5) + back[1] * (y + 0.5) + back[2]) / w;
      const my = (back[3] * (x + 0.5) + back[4] * (y + 0.5) + back[5]) / w;
      const light = scene.light ? scene.light(mx, my) : 1;
      const index = y * width + x;
      const colour = [...at(scene.ground, mx, my)].map((v) => decode(v / 255));
      scene.shapes.forEach((shape, k) => {
        const share = covers[k][index];
        if (share === 0) return;
        const own = at(shape.colour, mx, my);
        for (let n = 0; n < 3; n += 1) colour[n] = colour[n] * (1 - share) + decode(own[n] / 255) * share;
      });
      for (let n = 0; n < 3; n += 1) channels[n][index] = colour[n] * light;
    }
  }
  const random = randomFrom(seed);
  const normal = (): number => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
  const data = new Uint8ClampedArray(count * 4).fill(255);
  channels.forEach((channel, n) => {
    const soft = soften(channel, width, height, scene.blur ?? 0.6);
    for (let k = 0; k < count; k += 1) data[k * 4 + n] = encode(soft[k]) * 255 + (scene.noise ? normal() * scene.noise : 0);
  });
  return { width, height, data };
}

function soften(values: Float32Array, width: number, height: number, sigma: number): Float32Array {
  if (!(sigma > 0)) return values;
  const reach = Math.ceil(sigma * 3);
  const kernel = Array.from({ length: 2 * reach + 1 }, (_v, k) => Math.exp(-((k - reach) ** 2) / (2 * sigma * sigma)));
  const total = kernel.reduce((sum, v) => sum + v, 0);
  let from = values;
  for (const [step, size, lines, across] of [[1, width, height, width], [width, height, width, 1]] as const) {
    const to = new Float32Array(from.length);
    for (let line = 0; line < lines; line += 1) {
      for (let k = 0; k < size; k += 1) {
        let sum = 0;
        for (let r = -reach; r <= reach; r += 1) sum += kernel[r + reach] * from[line * across + Math.max(0, Math.min(size - 1, k + r)) * step];
        to[line * across + k * step] = sum / total;
      }
    }
    from = to;
  }
  return from;
}

/** A camera looking at the table: where it aims, how it is tilted, how far away it is. */
export function camera(options: {
  aim: Vec2;
  tiltXDeg?: number;
  tiltYDeg?: number;
  turnDeg?: number;
  /** Photo pixels per millimetre where it aims. */
  pixelsPerMm: number;
  width: number;
  height: number;
}): Homography {
  const rad = Math.PI / 180;
  const [tx, ty, tz] = [(options.tiltXDeg ?? 0) * rad, (options.tiltYDeg ?? 0) * rad, (options.turnDeg ?? 0) * rad];
  const focal = 0.75 * Math.hypot(options.width, options.height);
  const away = focal / options.pixelsPerMm;
  const turn = [[Math.cos(tz), -Math.sin(tz)], [Math.sin(tz), Math.cos(tz)]];
  const aboutX = [0, 1, 2].map((k) => [0, 1].map((n) =>
    k === 0 ? turn[0][n] : k === 1 ? turn[1][n] * Math.cos(tx) : turn[1][n] * Math.sin(tx)));
  const world = [0, 1].map((n) => [
    aboutX[0][n] * Math.cos(ty) + aboutX[2][n] * Math.sin(ty),
    aboutX[1][n],
    -aboutX[0][n] * Math.sin(ty) + aboutX[2][n] * Math.cos(ty),
  ]);
  const shift = [0, 1, 2].map((k) => -(world[0][k] * options.aim.x + world[1][k] * options.aim.y) + (k === 2 ? away : 0));
  const row = (k: number): number[] => [world[0][k], world[1][k], shift[k]];
  const [x, y, z] = [row(0), row(1), row(2)];
  return [
    ...x.map((v, k) => focal * v + (options.width / 2) * z[k]),
    ...y.map((v, k) => focal * v + (options.height / 2) * z[k]),
    ...z,
  ] as unknown as Homography;
}

export const arcPoints = (x: number, y: number, radius: number, startDeg: number, endDeg: number): Polyline =>
  arcToPolyline({ center: { x, y }, radius, startDeg, endDeg }, 0.0005);

export const roundedRectangle = (x: number, y: number, w: number, h: number, r: number): Polyline => [
  ...arcPoints(x + w - r, y + r, r, -90, 0),
  ...arcPoints(x + w - r, y + h - r, r, 0, 90),
  ...arcPoints(x + r, y + h - r, r, 90, 180),
  ...arcPoints(x + r, y + r, r, 180, 270),
];

/** A bag panel: straight top with sharp corners, sides that swell, a deep curved base. */
export const bagPanel = (x: number, y: number): Polyline => [
  ...flattenCubic({ p0: { x: x + 10, y }, c0: { x: x + 0, y: y + 40 }, c1: { x: x - 6, y: y + 80 }, p1: { x: x + 4, y: y + 110 } }, 0.0005),
  ...flattenCubic({ p0: { x: x + 4, y: y + 110 }, c0: { x: x + 16, y: y + 146 }, c1: { x: x + 60, y: y + 150 }, p1: { x: x + 95, y: y + 150 } }, 0.0005).slice(1),
  ...flattenCubic({ p0: { x: x + 95, y: y + 150 }, c0: { x: x + 130, y: y + 150 }, c1: { x: x + 174, y: y + 146 }, p1: { x: x + 186, y: y + 110 } }, 0.0005).slice(1),
  ...flattenCubic({ p0: { x: x + 186, y: y + 110 }, c0: { x: x + 196, y: y + 80 }, c1: { x: x + 190, y: y + 40 }, p1: { x: x + 180, y } }, 0.0005).slice(1),
];

/** A line drawn with a pen of some width, as the outline of its ink. */
export function penStroke(run: Polyline, penWidth: number, closed: boolean): Polyline[] {
  const ring = closed ? [...run, run[0]] : run;
  return ring.slice(1).flatMap((b, i) => {
    const a = ring[i];
    const length = dist(a, b);
    if (length === 0) return [];
    const nx = (-(b.y - a.y) / length) * (penWidth / 2);
    const ny = ((b.x - a.x) / length) * (penWidth / 2);
    return [[{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }, { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }]];
  });
}

/** Smooth random hills between 0 and 1, about one to a unit. */
export function hills(seed: number): (x: number, y: number) => number {
  const random = randomFrom(seed);
  const table = Float32Array.from({ length: 65536 }, () => random());
  const ease = (t: number): number => t * t * (3 - 2 * t);
  return (x, y) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const u = ease(x - ix);
    const v = ease(y - iy);
    const at = (a: number, b: number): number => table[(a & 255) * 256 + (b & 255)];
    return (at(ix, iy) * (1 - u) + at(ix + 1, iy) * u) * (1 - v) + (at(ix, iy + 1) * (1 - u) + at(ix + 1, iy + 1) * u) * v;
  };
}

/** A board with rings, fibres and pores. `strength` 0.3 is a quiet board, 0.8 a loud one. */
export function wood(base: Colour, strength: number): Surface {
  const hill = hills(5);
  return (x, y) => {
    const bend = 6 * hill(x * 0.012, y * 0.05) + 1.5 * hill(x * 0.05, y * 0.3);
    const ring = 0.5 + 0.5 * Math.sin(y * 0.35 + bend * 3.2);
    const fibre = hill(x * 0.15, y * 3.1) * 0.6 + hill(x * 0.5, y * 7) * 0.4;
    const pore = hill(x * 0.25 + 40, y * 5 + 9) > 0.86 ? 0.35 : 0;
    const k = 1 - strength * (0.45 * ring ** 3 + 0.35 * (fibre - 0.3) + pore);
    return [base[0] * k, base[1] * k * (1 - 0.04 * strength * ring), base[2] * k * (1 - 0.08 * strength * ring)];
  };
}

/** Leather: one colour with a fine grain and faint patches. */
export function leather(base: Colour, strength = 0.12): Surface {
  const hill = hills(9);
  return (x, y) => {
    const k = 1 + strength * (hill(x * 2.2, y * 2.2) - 0.5) + strength * 0.6 * (hill(x * 0.1, y * 0.1) - 0.5);
    return [base[0] * k, base[1] * k, base[2] * k];
  };
}

export function spaced(run: Polyline, step: number, closed: boolean): Polyline {
  const ring = closed ? [...run, run[0]] : run;
  const out: Polyline = [ring[0]];
  for (let i = 1; i < ring.length; i += 1) {
    const parts = Math.max(1, Math.ceil(dist(ring[i - 1], ring[i]) / step));
    for (let k = 1; k <= parts; k += 1) out.push(lerp(ring[i - 1], ring[i], k / parts));
  }
  return out;
}

export function drawnPoints(path: TracedPath, step = 0.1): Polyline {
  if (path.circle) return spaced(arcPoints(path.circle.center.x, path.circle.center.y, path.circle.radius, 0, 360), step, false);
  return path.pieces.flatMap((piece) => spaced(pathPiecePoints(piece, 0.001), step, false));
}

/** How far a traced path is from the truth, both ways round: worst and usual, in millimetres. */
export function compare(path: TracedPath, truth: Polyline): { worst: number; rms: number } {
  const drawn = drawnPoints(path, 0.04);
  const real = spaced(truth, 0.04, true);
  const oneWay = (from: Polyline, to: Polyline): number[] => {
    const cell = 0.5;
    const cells = new Map<string, Polyline>();
    for (const p of to) {
      const key = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
      const list = cells.get(key);
      if (list) list.push(p);
      else cells.set(key, [p]);
    }
    return from.map((p) => {
      for (let ring = 1; ring < 24; ring += 1) {
        let best = Infinity;
        for (let u = -ring; u <= ring; u += 1) {
          for (let v = -ring; v <= ring; v += 1) {
            for (const q of cells.get(`${Math.floor(p.x / cell) + u},${Math.floor(p.y / cell) + v}`) ?? []) best = Math.min(best, dist(p, q));
          }
        }
        if (best <= ring * cell) return best;
      }
      // Far enough to be wrong altogether.
      return 24 * cell;
    });
  };
  const all = [...oneWay(drawn, real), ...oneWay(real, drawn)];
  return { worst: all.reduce((most, v) => Math.max(most, v), 0), rms: Math.sqrt(all.reduce((sum, v) => sum + v * v, 0) / all.length) };
}
