import type { Vec3 } from "./surfaceMap";

/** A turn and a move. `rotation` is row major. */
export interface RigidMotion {
  rotation: [Vec3, Vec3, Vec3];
  translation: Vec3;
}

export interface RigidFit extends RigidMotion {
  /** Largest distance left between a moved point and its target. */
  worst: number;
}

export function movePoint({ rotation, translation }: RigidMotion, point: Vec3): Vec3 {
  return [0, 1, 2].map((row) =>
    rotation[row][0] * point[0] + rotation[row][1] * point[1] + rotation[row][2] * point[2] + translation[row]) as Vec3;
}

/**
 * The turn and move that carry points closest to their targets, without mirroring.
 *
 * Horn's quaternion method. Points that leave a turn open, such as two of them or
 * a row, get one of the turns that fit; add a point off the row to settle it.
 */
export function rigidFit(pairs: ReadonlyArray<readonly [from: Vec3, to: Vec3]>): RigidFit {
  const count = Math.max(1, pairs.length);
  const middle = (side: 0 | 1) =>
    [0, 1, 2].map((axis) => pairs.reduce((sum, pair) => sum + pair[side][axis], 0) / count) as Vec3;
  const [from, to] = [middle(0), middle(1)];
  const s = [0, 1, 2].map((row) => [0, 1, 2].map((column) =>
    pairs.reduce((sum, [p, q]) => sum + (p[row] - from[row]) * (q[column] - to[column]), 0)));
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = s;
  const [w, x, y, z] = leadingEigenvector([
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, zz - xx - yy],
  ]);
  const rotation: [Vec3, Vec3, Vec3] = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
  const turned = movePoint({ rotation, translation: [0, 0, 0] }, from);
  const motion: RigidMotion = { rotation, translation: [to[0] - turned[0], to[1] - turned[1], to[2] - turned[2]] };
  const worst = pairs.reduce((most, [p, q]) => {
    const at = movePoint(motion, p);
    return Math.max(most, Math.hypot(at[0] - q[0], at[1] - q[1], at[2] - q[2]));
  }, 0);
  return { ...motion, worst };
}

/** Of a symmetric 4x4, by Jacobi rotations, so that near ties cannot stall it. */
function leadingEigenvector(matrix: number[][]): number[] {
  const a = matrix.map((row) => [...row]);
  const v: number[][] = a.map((_, i) => a.map((__, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 24; sweep += 1) {
    let off = 0;
    for (let p = 0; p < 4; p += 1) {
      for (let q = p + 1; q < 4; q += 1) {
        off += Math.abs(a[p][q]);
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (theta < 0 ? -1 : 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const sine = t * c;
        for (let k = 0; k < 4; k += 1) {
          const [kp, kq] = [a[k][p], a[k][q]];
          a[k][p] = c * kp - sine * kq;
          a[k][q] = sine * kp + c * kq;
        }
        for (let k = 0; k < 4; k += 1) {
          const [pk, qk] = [a[p][k], a[q][k]];
          a[p][k] = c * pk - sine * qk;
          a[q][k] = sine * pk + c * qk;
          const [vp, vq] = [v[k][p], v[k][q]];
          v[k][p] = c * vp - sine * vq;
          v[k][q] = sine * vp + c * vq;
        }
      }
    }
    if (off < 1e-14 * (Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]) + Math.abs(a[3][3]) + 1e-300)) break;
  }
  const best = [0, 1, 2, 3].reduce((most, i) => (a[i][i] > a[most][most] ? i : most), 0);
  return v.map((row) => row[best]);
}
