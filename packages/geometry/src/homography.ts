import type { Vec2 } from "./vec2";

/** A plane-to-plane projection, row by row: x' = (h0x + h1y + h2) / (h6x + h7y + h8), and so on. */
export type Homography = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
];

/** Solve a small dense system in place by elimination with pivoting. Null when it has no single answer. */
export function solveDense(matrix: number[][], right: number[]): number[] | null {
  const size = right.length;
  let largest = 0;
  for (const row of matrix) for (const value of row) largest = Math.max(largest, Math.abs(value));
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    }
    if (!(Math.abs(matrix[pivot][column]) > largest * 1e-13)) return null;
    [matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
    [right[column], right[pivot]] = [right[pivot], right[column]];
    for (let row = column + 1; row < size; row += 1) {
      const factor = matrix[row][column] / matrix[column][column];
      if (factor === 0) continue;
      for (let k = column; k < size; k += 1) matrix[row][k] -= factor * matrix[column][k];
      right[row] -= factor * right[column];
    }
  }
  const result = new Array<number>(size).fill(0);
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = right[row];
    for (let k = row + 1; k < size; k += 1) sum -= matrix[row][k] * result[k];
    result[row] = sum / matrix[row][row];
  }
  return result.every(Number.isFinite) ? result : null;
}

export function multiplyHomographies(a: Homography, b: Homography): Homography {
  const out = new Array<number>(9).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      for (let k = 0; k < 3; k += 1) out[row * 3 + column] += a[row * 3 + k] * b[k * 3 + column];
    }
  }
  return out as unknown as Homography;
}

export function applyHomography(h: Homography, p: Vec2): Vec2 {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  return { x: (h[0] * p.x + h[1] * p.y + h[2]) / w, y: (h[3] * p.x + h[4] * p.y + h[5]) / w };
}

export function invertHomography(h: Homography): Homography | null {
  const [a, b, c, d, e, f, g, i, j] = h;
  const determinant = a * (e * j - f * i) - b * (d * j - f * g) + c * (d * i - e * g);
  if (!Number.isFinite(determinant) || determinant === 0) return null;
  return [
    (e * j - f * i) / determinant, (c * i - b * j) / determinant, (b * f - c * e) / determinant,
    (f * g - d * j) / determinant, (a * j - c * g) / determinant, (c * d - a * f) / determinant,
    (d * i - e * g) / determinant, (b * g - a * i) / determinant, (a * e - b * d) / determinant,
  ];
}

/** True when the four corners go round a shape with no dent and no crossing. */
export function isConvexQuad(quad: readonly Vec2[]): boolean {
  if (quad.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    const size = Math.hypot(b.x - a.x, b.y - a.y) * Math.hypot(c.x - b.x, c.y - b.y);
    if (!(Math.abs(cross) > size * 1e-3)) return false;
    if (sign !== 0 && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/** Move the points round the origin at a size near 1, which keeps the solve accurate for pixel coordinates. */
function centred(points: readonly Vec2[]): Homography {
  const cx = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const cy = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  const spread = points.reduce((sum, p) => sum + Math.hypot(p.x - cx, p.y - cy), 0) / points.length;
  const s = spread > 0 ? Math.SQRT2 / spread : 1;
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
}

/** The projection that takes four corners to four others. Null when three of them are in line. */
export function homographyFromQuads(from: readonly Vec2[], to: readonly Vec2[]): Homography | null {
  if (!isConvexQuad(from) || !isConvexQuad(to)) return null;
  const fromCentred = centred(from);
  const toCentred = centred(to);
  const matrix: number[][] = [];
  const right: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const p = applyHomography(fromCentred, from[i]);
    const q = applyHomography(toCentred, to[i]);
    matrix.push([p.x, p.y, 1, 0, 0, 0, -q.x * p.x, -q.x * p.y]);
    right.push(q.x);
    matrix.push([0, 0, 0, p.x, p.y, 1, -q.y * p.x, -q.y * p.y]);
    right.push(q.y);
  }
  const h = solveDense(matrix, right);
  const back = invertHomography(toCentred);
  if (!h || !back) return null;
  const inner = [...h, 1] as unknown as Homography;
  const full = multiplyHomographies(multiplyHomographies(back, inner), fromCentred);
  if (full[8] === 0) return full;
  return full.map((value) => value / full[8]) as unknown as Homography;
}

/**
 * Width over height of the real rectangle whose photo shows these four corners,
 * first side first. Works because a camera's pixels are square and its axis goes
 * through the middle of the picture. Null when the corners cannot be a rectangle.
 */
export function rectangleAspect(quad: readonly Vec2[], imageWidth: number, imageHeight: number): number | null {
  const centre = { x: imageWidth / 2, y: imageHeight / 2 };
  const size = Math.hypot(imageWidth, imageHeight);
  const unit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const h = homographyFromQuads(unit, quad.map((p) => ({ x: (p.x - centre.x) / size, y: (p.y - centre.y) / size })));
  if (!h) return null;
  const across = [h[0], h[3], h[6]];
  const down = [h[1], h[4], h[7]];
  // The two sides are square to each other in space, which gives the focal length.
  // A picture taken nearly straight down does not show it: use a phone's usual one.
  const usual = 0.65 ** 2;
  let focalSquared = -(across[0] * down[0] + across[1] * down[1]) / (across[2] * down[2]);
  if (!(Math.abs(across[2] * down[2]) > 1e-3) || !(focalSquared > 0.35 ** 2) || focalSquared > 4) focalSquared = usual;
  const lengthSquared = (v: number[]): number => (v[0] * v[0] + v[1] * v[1]) / focalSquared + v[2] * v[2];
  const aspect = Math.sqrt(lengthSquared(across) / lengthSquared(down));
  return Number.isFinite(aspect) && aspect > 0 ? aspect : null;
}
