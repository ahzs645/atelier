import { applyHomography, solveDense } from "./homography";
import type { Homography } from "./homography";
import { polygonArea } from "./polygon";
import type { Polyline, Vec2 } from "./vec2";

/** Red, green, blue and opacity bytes, row by row, as a canvas gives them. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** One number per pixel, row by row. The middle of the first pixel is at (0.5, 0.5). */
export interface ScalarImage {
  width: number;
  height: number;
  data: Float32Array;
}

/** What `separateObject` tells two surfaces apart by. */
export type ImageSignal = "brightness" | "colour";

const LINEAR = Float32Array.from({ length: 1024 }, (_v, i) => {
  const value = i / 1023;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

/** Light, from a stored brightness between 0 and 1. */
const toLight = (value: number): number => LINEAR[Math.max(0, Math.min(1023, Math.round(value * 1023)))];

/**
 * Redraw a picture through a projection. `toSource` takes a place in the new picture
 * to its place in the old one. Several samples are averaged where the new picture is
 * coarser, so fine texture does not turn into false edges. Places outside the old
 * picture repeat its border.
 */
export function warpImage(source: RgbaImage, toSource: Homography, width: number, height: number): RgbaImage {
  const out = new Uint8ClampedArray(width * height * 4);
  // How many old pixels one new pixel covers, at worst.
  let ratio = 0;
  for (const p of [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }, { x: width / 2, y: height / 2 }]) {
    const at = applyHomography(toSource, p);
    const right = applyHomography(toSource, { x: p.x + 1, y: p.y });
    const down = applyHomography(toSource, { x: p.x, y: p.y + 1 });
    ratio = Math.max(ratio, Math.hypot(right.x - at.x, right.y - at.y), Math.hypot(down.x - at.x, down.y - at.y));
  }
  const taps = Math.max(1, Math.min(4, Math.ceil(ratio - 0.05)));
  const share = 1 / (taps * taps);
  const { data } = source;
  const lastX = source.width - 1;
  const lastY = source.height - 1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let v = 0; v < taps; v += 1) {
        const py = y + (v + 0.5) / taps;
        for (let u = 0; u < taps; u += 1) {
          const px = x + (u + 0.5) / taps;
          const w = toSource[6] * px + toSource[7] * py + toSource[8];
          const sx = Math.max(0, Math.min(lastX, (toSource[0] * px + toSource[1] * py + toSource[2]) / w - 0.5));
          const sy = Math.max(0, Math.min(lastY, (toSource[3] * px + toSource[4] * py + toSource[5]) / w - 0.5));
          const ix = Math.min(lastX - 1, sx | 0);
          const iy = Math.min(lastY - 1, sy | 0);
          const fx = sx - ix;
          const fy = sy - iy;
          const a = (iy * source.width + ix) * 4;
          const b = a + source.width * 4;
          const wa = (1 - fx) * (1 - fy);
          const wb = fx * (1 - fy);
          const wc = (1 - fx) * fy;
          const wd = fx * fy;
          red += data[a] * wa + data[a + 4] * wb + data[b] * wc + data[b + 4] * wd;
          green += data[a + 1] * wa + data[a + 5] * wb + data[b + 1] * wc + data[b + 5] * wd;
          blue += data[a + 2] * wa + data[a + 6] * wb + data[b + 2] * wc + data[b + 6] * wd;
        }
      }
      const at = (y * width + x) * 4;
      out[at] = red * share + 0.5;
      out[at + 1] = green * share + 0.5;
      out[at + 2] = blue * share + 0.5;
      out[at + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/** Brightness from 0 to 1, as stored: steps look even to the eye. */
export function brightnessOf(image: RgbaImage): ScalarImage {
  const out = new Float32Array(image.width * image.height);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (image.data[i * 4] * 0.299 + image.data[i * 4 + 1] * 0.587 + image.data[i * 4 + 2] * 0.114) / 255;
  }
  return { width: image.width, height: image.height, data: out };
}

/** Soften a picture. `sigma` is in pixels; borders repeat. */
export function blurImage(image: ScalarImage, sigma: number): ScalarImage {
  if (!(sigma > 0.05)) return image;
  const { width, height } = image;
  const reach = Math.min(Math.ceil(sigma * 3), Math.max(width, height));
  const kernel = Array.from({ length: reach + 1 }, (_v, i) => Math.exp((-i * i) / (2 * sigma * sigma)));
  const total = kernel[0] + 2 * kernel.slice(1).reduce((sum, value) => sum + value, 0);
  for (let i = 0; i <= reach; i += 1) kernel[i] /= total;
  const across = new Float32Array(width * height);
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = image.data[row + x] * kernel[0];
      for (let k = 1; k <= reach; k += 1) {
        sum += kernel[k] * (image.data[row + (x >= k ? x - k : 0)] + image.data[row + (x + k < width ? x + k : width - 1)]);
      }
      across[row + x] = sum;
    }
  }
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) out[row + x] = across[row + x] * kernel[0];
    for (let k = 1; k <= reach; k += 1) {
      const above = Math.max(0, y - k) * width;
      const below = Math.min(height - 1, y + k) * width;
      for (let x = 0; x < width; x += 1) out[row + x] += kernel[k] * (across[above + x] + across[below + x]);
    }
  }
  return { width, height, data: out };
}

/** The middle value. A long list is read at some places only, which is as good and much quicker. */
function median(values: ArrayLike<number>): number {
  if (values.length === 0) return 0;
  const every = Math.max(1, Math.floor(values.length / 4001));
  const some = Float64Array.from({ length: Math.ceil(values.length / every) }, (_v, i) => values[i * every]).sort();
  return some[some.length >> 1];
}

/**
 * How far each pixel's colour is from the background's towards the object's,
 * whatever the light. A shadow darkens a surface but hardly changes its colour.
 */
function colourSignal(image: RgbaImage): ScalarImage {
  const { width, height, data } = image;
  const count = width * height;
  // Ratios between channels; the small addition keeps noise in the dark from counting.
  const logs = Float32Array.from({ length: 256 }, (_v, i) => Math.log(i + 12));
  const first = (i: number): number => logs[data[i * 4]] - logs[data[i * 4 + 1]];
  const second = (i: number): number => logs[data[i * 4 + 2]] - logs[data[i * 4 + 1]];
  const ringA: number[] = [];
  const ringB: number[] = [];
  const stride = Math.max(1, Math.floor((width + height) / 1000));
  const depth = Math.max(1, Math.round(Math.min(width, height) * 0.03));
  for (let d = 0; d < depth; d += stride) {
    for (let x = 0; x < width; x += stride) for (const y of [d, height - 1 - d]) { ringA.push(first(y * width + x)); ringB.push(second(y * width + x)); }
    for (let y = 0; y < height; y += stride) for (const x of [d, width - 1 - d]) { ringA.push(first(y * width + x)); ringB.push(second(y * width + x)); }
  }
  const a0 = median(ringA);
  const b0 = median(ringB);
  // The direction the most different pixels lie in.
  const every = Math.max(1, Math.floor(Math.sqrt(count / 60000)));
  const samples: Array<{ a: number; b: number; far: number }> = [];
  for (let y = 0; y < height; y += every) {
    for (let x = 0; x < width; x += every) {
      const a = first(y * width + x) - a0;
      const b = second(y * width + x) - b0;
      samples.push({ a, b, far: a * a + b * b });
    }
  }
  samples.sort((p, q) => q.far - p.far);
  let sumA = 0;
  let sumB = 0;
  for (const sample of samples.slice(Math.floor(samples.length * 0.005), Math.ceil(samples.length * 0.06))) {
    sumA += sample.a;
    sumB += sample.b;
  }
  const size = Math.hypot(sumA, sumB) || 1;
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = ((first(i) - a0) * sumA + (second(i) - b0) * sumB) / size;
  return { width, height, data: out };
}

/** The value that best splits a list into two groups, and how cleanly it does, from 0 to 1. */
function splitValues(values: Float64Array): { at: number; low: number; high: number; clarity: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  if (!(max > min)) return { at: min, low: min, high: min, clarity: 0 };
  const bins = 512;
  const count = new Float64Array(bins);
  for (const value of values) count[Math.min(bins - 1, Math.floor(((value - min) / (max - min)) * bins))] += 1;
  let sum = 0;
  let square = 0;
  for (let i = 0; i < bins; i += 1) {
    sum += count[i] * i;
    square += count[i] * i * i;
  }
  const n = values.length;
  const spread = square / n - (sum / n) ** 2;
  let below = 0;
  let sumBelow = 0;
  let best = -1;
  let cut = 0;
  let low = 0;
  let high = 0;
  for (let i = 0; i < bins - 1; i += 1) {
    below += count[i];
    sumBelow += count[i] * i;
    if (below === 0 || below === n) continue;
    const a = sumBelow / below;
    const b = (sum - sumBelow) / (n - below);
    const between = ((below * (n - below)) / (n * n)) * (a - b) ** 2;
    if (between > best) {
      best = between;
      cut = i + 1;
      low = a;
      high = b;
    }
  }
  const real = (bin: number): number => min + ((bin + 0.5) / bins) * (max - min);
  return { at: min + (cut / bins) * (max - min), low: real(low), high: real(high), clarity: spread > 0 ? best / spread : 0 };
}

export interface SeparateOptions {
  signal?: ImageSignal | "auto";
  /** Whether the object is darker than what it lies on. Default: whichever the picture shows. */
  dark?: boolean | "auto";
  /** Follow light that changes across the picture. Default true. */
  evenLight?: boolean;
  /** Softening before anything is measured, in pixels. Default: as little as parts the two well, more where there is grain. */
  blur?: number | "auto";
}

export interface SeparatedImage {
  /** 0 on the background, 1 on the object, in proportion to the light in between. */
  field: ScalarImage;
  signal: ImageSignal;
  dark: boolean;
  /** How cleanly the two part, from 0 (not at all) to 1. */
  clarity: number;
  /** How much the picture was softened first, in pixels. */
  blur: number;
}

/** A smooth surface over the picture: value = c·(1, x, y, x², xy, y²), with x and y from -1 to 1. */
function fitSurface(samples: Array<{ x: number; y: number; value: number }>): (x: number, y: number) => number {
  const flat = samples.reduce((sum, s) => sum + s.value, 0) / Math.max(1, samples.length);
  if (samples.length < 40) return () => flat;
  let keep = samples;
  let surface: (x: number, y: number) => number = () => flat;
  for (let round = 0; round < 3; round += 1) {
    const matrix = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
    const right = new Array<number>(6).fill(0);
    for (const { x, y, value } of keep) {
      const terms = [1, x, y, x * x, x * y, y * y];
      for (let row = 0; row < 6; row += 1) {
        right[row] += terms[row] * value;
        for (let column = 0; column < 6; column += 1) matrix[row][column] += terms[row] * terms[column];
      }
    }
    for (let i = 1; i < 6; i += 1) matrix[i][i] += keep.length * 1e-4;
    const c = solveDense(matrix, right);
    if (!c) return surface;
    surface = (x, y) => c[0] + c[1] * x + c[2] * y + c[3] * x * x + c[4] * x * y + c[5] * y * y;
    const off = keep.map((s) => Math.abs(s.value - surface(s.x, s.y)));
    const usual = median(off);
    const next = keep.filter((_s, i) => off[i] <= usual * 4 + 1e-6);
    if (next.length === keep.length || next.length < 40) break;
    keep = next;
  }
  return surface;
}

/**
 * Part an object from what it lies on. The background is taken as a smooth surface,
 * so light falling off across the table does not count, and the object as a second
 * level relative to it. The result crosses one half where the edge really is.
 */
export function separateObject(image: RgbaImage, options: SeparateOptions = {}): SeparatedImage {
  const wanted = options.signal ?? "auto";
  const least = 0.8;
  const size = Math.max(image.width, image.height);
  const softness = options.blur === undefined || options.blur === "auto" ? [least, size / 500, size / 220] : [options.blur];
  let best: SeparatedImage | null = null;
  for (const blur of softness) {
    if (blur < least && softness.length > 1) continue;
    const found = (signal: ImageSignal): SeparatedImage =>
      separateSignal(blurImage(signal === "brightness" ? brightnessOf(image) : colourSignal(image), blur), signal, blur, options);
    const candidates = wanted === "auto" ? [found("brightness"), found("colour")] : [found(wanted)];
    // Colour has to be plainly clearer to be taken, unless brightness took in a shadow.
    const next = candidates.length === 2 && (candidates[1].clarity > candidates[0].clarity + 0.03 || includesShadow(candidates[0], candidates[1]))
      ? candidates[1]
      : candidates[0];
    // Softening costs detail, so it has to pay for itself.
    if (!best || next.clarity > best.clarity + 0.03) best = next;
    if (best.clarity > 0.93) break;
  }
  return best!;
}

/** Both part the picture cleanly, but what is dark reaches well past the outside of what differs in colour. */
function includesShadow(brightness: SeparatedImage, colour: SeparatedImage): boolean {
  if (!brightness.dark || colour.clarity < 0.93) return false;
  const { width, height } = brightness.field;
  const every = Math.max(1, Math.floor(Math.sqrt((width * height) / 60000)));
  const rows = Math.ceil(height / every);
  const first = new Float64Array(rows).fill(Infinity);
  const last = new Float64Array(rows).fill(-Infinity);
  let object = 0;
  let missing = 0;
  for (let row = 0; row < rows; row += 1) {
    const y = row * every;
    for (let x = 0; x < width; x += every) {
      if (!(colour.field.data[y * width + x] > 0.5)) continue;
      first[row] = Math.min(first[row], x);
      last[row] = x;
      object += 1;
      if (!(brightness.field.data[y * width + x] > 0.5)) missing += 1;
    }
  }
  // A photo out of focus has a soft rim all round, which is no shadow: only what lies clear of that counts.
  const rim = Math.max(width, height) * 0.01;
  const reach = Math.ceil(rim / every);
  let beyond = 0;
  for (let row = 0; row < rows; row += 1) {
    let from = Infinity;
    let to = -Infinity;
    for (let near = Math.max(0, row - reach); near <= Math.min(rows - 1, row + reach); near += 1) {
      from = Math.min(from, first[near]);
      to = Math.max(to, last[near]);
    }
    for (let x = 0; x < width; x += every) {
      if ((x < from - rim || x > to + rim) && brightness.field.data[row * every * width + x] > 0.5) beyond += 1;
    }
  }
  return beyond > object * 0.015 && missing < object * 0.1;
}

function separateSignal(raw: ScalarImage, signal: ImageSignal, blur: number, options: SeparateOptions): SeparatedImage {
  const { width, height, data } = raw;
  const every = Math.max(1, Math.floor(Math.sqrt((width * height) / 16000)));
  const columns = Math.floor((width - 1) / every) + 1;
  const rows = Math.floor((height - 1) / every) + 1;
  const xs = Float64Array.from({ length: columns }, (_v, i) => (2 * (i * every + 0.5)) / width - 1);
  const ys = Float64Array.from({ length: rows }, (_v, i) => (2 * (i * every + 0.5)) / height - 1);
  const samples = new Float64Array(columns * rows);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) samples[row * columns + column] = data[row * every * width + column * every];
  }
  const isRing = (row: number, column: number): boolean => {
    const depth = Math.max(1, Math.round(Math.min(rows, columns) * 0.04));
    return row < depth || column < depth || row >= rows - depth || column >= columns - depth;
  };
  // Light multiplies brightness, so there a pixel is compared with its background as a
  // ratio. Colour is measured as a difference to begin with.
  const relative = (value: number, base: number): number =>
    (signal === "brightness" ? Math.log(Math.max(value, 0.004) / Math.max(base, 0.004)) : value - base);
  const level = median([...samples].filter((_v, i) => isRing(Math.floor(i / columns), i % columns)));

  type Attempt = { surface: (x: number, y: number) => number; low: number; high: number; dark: boolean; at: number; clarity: number };
  const attempt = (start: (x: number, y: number) => number): Attempt => {
    let surface = start;
    let result: Attempt | null = null;
    for (let round = 0; round < 6; round += 1) {
      const flat = new Float64Array(samples.length);
      for (let i = 0; i < flat.length; i += 1) flat[i] = relative(samples[i], surface(xs[i % columns], ys[Math.floor(i / columns)]));
      const split = splitValues(flat);
      let ringHigh = 0;
      let ring = 0;
      for (let i = 0; i < flat.length; i += 1) {
        if (!isRing(Math.floor(i / columns), i % columns)) continue;
        ring += 1;
        if (flat[i] > split.at) ringHigh += 1;
      }
      const dark = options.dark === undefined || options.dark === "auto" ? ringHigh > ring / 2 : options.dark;
      if (result && split.clarity < result.clarity - 0.002) break;
      const lows: number[] = [];
      const highs: number[] = [];
      const base: Array<{ x: number; y: number; value: number }> = [];
      for (let i = 0; i < flat.length; i += 1) {
        const high = flat[i] > split.at;
        (high ? highs : lows).push(flat[i]);
        if (high !== dark) continue;
        // Not right beside the object, where the two are mixed.
        const row = Math.floor(i / columns);
        const column = i % columns;
        const same = (r: number, c: number): boolean =>
          r < 0 || c < 0 || r >= rows || c >= columns || flat[r * columns + c] > split.at === high;
        if (!same(row - 1, column) || !same(row + 1, column) || !same(row, column - 1) || !same(row, column + 1)) continue;
        base.push({ x: xs[column], y: ys[row], value: samples[i] });
      }
      result = { surface, low: median(lows), high: median(highs), dark, at: split.at, clarity: split.clarity };
      if (options.evenLight === false) break;
      surface = fitSurface(base);
    }
    return result!;
  };

  const ringSamples: Array<{ x: number; y: number; value: number }> = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      if (isRing(row, column)) ringSamples.push({ x: xs[column], y: ys[row], value: samples[row * columns + column] });
    }
  }
  let best = attempt(() => level);
  if (options.evenLight !== false) {
    const other = attempt(fitSurface(ringSamples));
    if (other.clarity > best.clarity) best = other;
  }

  const { surface, dark } = best;
  const base = dark ? best.high : best.low;
  const object = dark ? best.low : best.high;
  const out = new Float32Array(width * height);
  // The surface is smooth, so one value per few pixels, joined by straight lines, will do.
  const cell = 16;
  const wide = Math.ceil(width / cell) + 1;
  const tall = Math.ceil(height / cell) + 1;
  const grid = new Float32Array(wide * tall);
  for (let row = 0; row < tall; row += 1) {
    for (let column = 0; column < wide; column += 1) {
      grid[row * wide + column] = surface((2 * (column * cell + 0.5)) / width - 1, (2 * (row * cell + 0.5)) / height - 1);
    }
  }
  const backLevel = signal === "brightness" ? Math.exp(base) : base;
  const objectLevel = signal === "brightness" ? Math.exp(object) : object;
  for (let y = 0; y < height; y += 1) {
    const row = Math.floor(y / cell);
    const fy = y / cell - row;
    for (let x = 0; x < width; x += 1) {
      const column = Math.floor(x / cell);
      const fx = x / cell - column;
      const at = row * wide + column;
      const here = (grid[at] * (1 - fx) + grid[at + 1] * fx) * (1 - fy) + (grid[at + wide] * (1 - fx) + grid[at + wide + 1] * fx) * fy;
      const value = data[y * width + x];
      if (signal === "brightness") {
        const back = toLight(here * backLevel);
        const front = toLight(here * objectLevel);
        out[y * width + x] = (toLight(value) - back) / (front - back || 1e-6);
      } else {
        out[y * width + x] = (value - here - backLevel) / (objectLevel - backLevel || 1e-6);
      }
    }
  }
  return { field: { width, height, data: out }, signal, dark, clarity: best.clarity, blur };
}

/**
 * How dark each pixel is against the paper round it: 0 on the paper, 1 on a full
 * stroke. The paper's own brightness is followed tile by tile, so a shadow or light
 * falling off across the sheet does not count.
 */
export function separateStrokes(image: RgbaImage, options: { evenLight?: boolean; blur?: number; tile?: number } = {}): SeparatedImage {
  const raw = blurImage(brightnessOf(image), options.blur ?? 0.6);
  const { width, height, data } = raw;
  const tile = options.evenLight === false ? Math.max(width, height) : Math.max(12, options.tile ?? Math.round(Math.max(width, height) / 40));
  const wide = Math.ceil(width / tile);
  const tall = Math.ceil(height / tile);
  let paper = new Float32Array(wide * tall);
  const every = Math.max(1, Math.floor(tile / 24));
  for (let row = 0; row < tall; row += 1) {
    for (let column = 0; column < wide; column += 1) {
      const values: number[] = [];
      for (let y = row * tile; y < Math.min(height, (row + 1) * tile); y += every) {
        for (let x = column * tile; x < Math.min(width, (column + 1) * tile); x += every) values.push(data[y * width + x]);
      }
      values.sort((a, b) => a - b);
      paper[row * wide + column] = values[Math.floor(values.length * 0.75)] ?? 1;
    }
  }
  // A tile that is mostly ink takes the paper of its neighbours.
  for (let pass = 0; pass < 2; pass += 1) {
    const next = new Float32Array(paper);
    for (let row = 0; row < tall; row += 1) {
      for (let column = 0; column < wide; column += 1) {
        const near: number[] = [];
        for (let r = Math.max(0, row - 1); r <= Math.min(tall - 1, row + 1); r += 1) {
          for (let c = Math.max(0, column - 1); c <= Math.min(wide - 1, column + 1); c += 1) near.push(paper[r * wide + c]);
        }
        next[row * wide + column] = Math.max(paper[row * wide + column], median(near));
      }
    }
    paper = next;
  }
  const paperAt = (x: number, y: number): number => {
    const u = Math.max(0, Math.min(wide - 1, (x + 0.5) / tile - 0.5));
    const v = Math.max(0, Math.min(tall - 1, (y + 0.5) / tile - 0.5));
    const c = Math.min(Math.max(0, wide - 2), Math.floor(u));
    const r = Math.min(Math.max(0, tall - 2), Math.floor(v));
    const right = Math.min(wide - 1, c + 1);
    const down = Math.min(tall - 1, r + 1);
    const fx = u - c;
    const fy = v - r;
    return (paper[r * wide + c] * (1 - fx) + paper[r * wide + right] * fx) * (1 - fy) + (paper[down * wide + c] * (1 - fx) + paper[down * wide + right] * fx) * fy;
  };
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) out[y * width + x] = 1 - toLight(data[y * width + x]) / Math.max(1e-3, toLight(paperAt(x, y)));
  }
  // Ink is rare, so its level is read from the pixels well below the paper's own noise.
  const sample: number[] = [];
  const stride = Math.max(1, Math.floor(out.length / 400000));
  for (let i = 0; i < out.length; i += stride) sample.push(out[i]);
  sample.sort((a, b) => a - b);
  const middle = sample[sample.length >> 1];
  const noise = Math.max(0.004, (middle - sample[Math.floor(sample.length * 0.16)]));
  const marked = sample.filter((value) => value > middle + Math.max(0.08, noise * 6));
  const ink = marked.length > sample.length * 1e-4 ? marked[Math.floor(marked.length * 0.75)] : 0;
  const scale = ink > 0 ? 1 / (ink - middle) : 1;
  for (let i = 0; i < out.length; i += 1) out[i] = (out[i] - middle) * scale;
  const clarity = ink > 0 ? Math.max(0, Math.min(1, 1 - (noise * 4) / (ink - middle))) : 0;
  return { field: { width, height, data: out }, signal: "brightness", dark: true, clarity, blur: options.blur ?? 0.6 };
}

/** A closed line along which a picture passes through one level. */
export interface ContourLoop {
  points: Polyline;
  /** Always positive. */
  area: number;
  /** The inside is below the level: a hole rather than an object. */
  hole: boolean;
  /** Part of it runs along the edge of the picture, where the object is cut off. */
  touchesBorder: boolean;
}

/**
 * Every closed line along which `image` passes through `level`, to a fraction of a
 * pixel. Outside the picture counts as below the level. Loops enclosing less than
 * `minArea` square pixels are left out.
 */
export function contourLoops(image: ScalarImage, level: number, minArea = 0): ContourLoop[] {
  const { width, height, data } = image;
  const wide = width + 1;
  const outside = -1e9;
  const valueAt = (x: number, y: number): number => (x < 0 || y < 0 || x >= width || y >= height ? outside : data[y * width + x] - level);
  // Each cell sits between four pixel middles. Edges: 0 top, 1 right, 2 bottom, 3 left.
  const seen = new Uint8Array(wide * (height + 1));
  const loops: ContourLoop[] = [];
  const crossing = (cx: number, cy: number, edge: number): Vec2 => {
    // Cell (cx, cy) has pixel (cx-1, cy-1) at its top left.
    const x0 = edge === 1 ? cx : cx - 1;
    const y0 = edge === 2 ? cy : cy - 1;
    const x1 = edge === 3 ? cx - 1 : cx;
    const y1 = edge === 0 ? cy - 1 : cy;
    const a = valueAt(x0, y0);
    const b = valueAt(x1, y1);
    // The picture's edge itself bounds what runs off it, not somewhere outside.
    const t = a === outside ? 0.5 : b === outside ? 0.5 : a / (a - b);
    return { x: x0 + (x1 - x0) * t + 0.5, y: y0 + (y1 - y0) * t + 0.5 };
  };
  const exitFrom = (cx: number, cy: number, entry: number): number => {
    const topLeft = valueAt(cx - 1, cy - 1) > 0;
    const topRight = valueAt(cx, cy - 1) > 0;
    const bottomRight = valueAt(cx, cy) > 0;
    const bottomLeft = valueAt(cx - 1, cy) > 0;
    const crossed = [topLeft !== topRight, topRight !== bottomRight, bottomRight !== bottomLeft, bottomLeft !== topLeft];
    const count = Number(crossed[0]) + Number(crossed[1]) + Number(crossed[2]) + Number(crossed[3]);
    if (count === 2) return [0, 1, 2, 3].find((edge) => edge !== entry && crossed[edge])!;
    // Two opposite corners inside: the middle says whether they are joined.
    const middle = (valueAt(cx - 1, cy - 1) + valueAt(cx, cy - 1) + valueAt(cx, cy) + valueAt(cx - 1, cy)) / 4 > 0;
    const around = topLeft === middle ? [1, 0, 3, 2] : [3, 2, 1, 0];
    return around[entry];
  };
  for (let startY = 0; startY < height; startY += 1) {
    for (let startX = 0; startX < wide; startX += 1) {
      // Start where a row steps from below to above: every loop has such a place.
      const here = valueAt(startX, startY) > 0;
      const before = valueAt(startX - 1, startY) > 0;
      if (here === before || !(here || before)) continue;
      // The crossing between pixels (startX-1, startY) and (startX, startY) is the
      // bottom edge of the cell above it.
      if (seen[startY * wide + startX] & 4) continue;
      const points: Polyline = [];
      let touchesBorder = false;
      let cx = startX;
      let cy = startY;
      // Keep the inside on one hand: go up when it is to the right.
      let entry = 2;
      if (!here) {
        cy = startY + 1;
        entry = 0;
      }
      const firstX = cx;
      const firstY = cy;
      const firstEntry = entry;
      do {
        points.push(crossing(cx, cy, entry));
        if (cx === 0 || cy === 0 || cx === width || cy === height) touchesBorder = true;
        const markCell = (x: number, y: number, edge: number): void => { seen[y * wide + x] |= 1 << edge; };
        markCell(cx, cy, entry);
        const exit = exitFrom(cx, cy, entry);
        markCell(cx, cy, exit);
        if (exit === 0) cy -= 1;
        else if (exit === 1) cx += 1;
        else if (exit === 2) cy += 1;
        else cx -= 1;
        entry = (exit + 2) % 4;
      } while (cx !== firstX || cy !== firstY || entry !== firstEntry);
      const area = polygonArea(points);
      if (Math.abs(area) >= minArea && points.length > 3) loops.push({ points, area: Math.abs(area), hole: area < 0, touchesBorder });
    }
  }
  return loops;
}

/**
 * Move each point of a contour to where the light is half way between what lies just
 * inside and just outside it. The contour comes from one level for the whole picture;
 * a shadow along one side, a dark patch of wood or a lens that blurs all shift where
 * that level falls. Points where the two sides hardly differ stay where they are.
 */
export function settleOnEdge(image: RgbaImage, points: Polyline, options: { reach?: number } = {}): Polyline {
  const { width, height, data } = image;
  const count = points.length;
  const reach = Math.round(options.reach ?? 5);
  if (count < 12) return points;
  const bytes = Float32Array.from({ length: 256 }, (_v, i) => toLight(i / 255));
  const read = (x: number, y: number, channel: number): number => {
    const sx = Math.max(0, Math.min(width - 1.001, x - 0.5));
    const sy = Math.max(0, Math.min(height - 1.001, y - 0.5));
    const ix = Math.floor(sx);
    const iy = Math.floor(sy);
    const fx = sx - ix;
    const fy = sy - iy;
    const at = (iy * width + ix) * 4 + channel;
    const below = at + width * 4;
    return (bytes[data[at]] * (1 - fx) + bytes[data[at + 4]] * fx) * (1 - fy) + (bytes[data[below]] * (1 - fx) + bytes[data[below + 4]] * fx) * fy;
  };
  const steps = Math.round(reach * 2) * 2 + 1;
  const middle = (steps - 1) / 2;
  const profiles = new Float32Array(count * steps * 3);
  const normals: Vec2[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = points[(i - 4 + count) % count];
    const b = points[(i + 4) % count];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const normal = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length };
    normals.push(normal);
    for (let k = 0; k < steps; k += 1) {
      const out = (k - middle) / 2;
      for (let channel = 0; channel < 3; channel += 1) {
        profiles[(i * steps + k) * 3 + channel] = read(points[i].x + normal.x * out, points[i].y + normal.y * out, channel);
      }
    }
  }
  const shifts = new Float64Array(count).fill(NaN);
  const near = 4;
  const profile = new Float64Array(steps * 3);
  for (let i = 0; i < count; i += 1) {
    // Averaged with its neighbours along the edge, so grain does not count.
    profile.fill(0);
    for (let j = -near; j <= near; j += 1) {
      const base = ((i + j + count) % count) * steps * 3;
      for (let k = 0; k < profile.length; k += 1) profile[k] += profiles[base + k] / (2 * near + 1);
    }
    const ends = 4;
    const one = [0, 0, 0];
    const two = [0, 0, 0];
    for (let k = 0; k < ends; k += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        one[channel] += profile[k * 3 + channel] / ends;
        two[channel] += profile[(steps - 1 - k) * 3 + channel] / ends;
      }
    }
    const step = [two[0] - one[0], two[1] - one[1], two[2] - one[2]];
    const size = step[0] ** 2 + step[1] ** 2 + step[2] ** 2;
    const bright = Math.max(one[0] + one[1] + one[2], two[0] + two[1] + two[2]) / 3;
    if (size < (bright * 0.12) ** 2) continue;
    const share = (k: number): number =>
      ((profile[k * 3] - one[0]) * step[0] + (profile[k * 3 + 1] - one[1]) * step[1] + (profile[k * 3 + 2] - one[2]) * step[2]) / size - 0.5;
    // The crossing nearest to where the contour was.
    let best = NaN;
    for (let k = 1; k < steps; k += 1) {
      const before = share(k - 1);
      const after = share(k);
      if (before > 0 === after > 0) continue;
      const at = (k - 1 + before / (before - after) - middle) / 2;
      if (!(Math.abs(at) >= Math.abs(best))) best = at;
    }
    if (Math.abs(best) < reach - 1) shifts[i] = best;
  }
  const window = Math.min(16, Math.floor(count / 6));
  return points.map((p, i) => {
    const nearby: number[] = [];
    for (let j = -window; j <= window; j += 1) {
      const shift = shifts[(i + j + count) % count];
      if (!Number.isNaN(shift)) nearby.push(shift);
    }
    if (nearby.length < window) return p;
    // A lone jump is grain or a neighbouring line; what most of the neighbours say is the edge.
    const usual = median(nearby);
    const own = shifts[i];
    const shift = Math.abs(own - usual) < 0.5 ? own : usual;
    return { x: p.x + normals[i].x * shift, y: p.y + normals[i].y * shift };
  });
}
