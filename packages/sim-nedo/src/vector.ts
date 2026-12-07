// SPDX-License-Identifier: Apache-2.0
export type Vec3 = [number, number, number];
export const read = (positions: ArrayLike<number>, vertex: number): Vec3 =>
  [positions[vertex * 3], positions[vertex * 3 + 1], positions[vertex * 3 + 2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (v: Vec3, s: number): Vec3 => [v[0] * s, v[1] * s, v[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);
export const norm2 = (v: Vec3): number => dot(v, v);
export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
export const addTo = (result: Float64Array, vertex: number, force: Vec3, fraction = 1): void => {
  for (let axis = 0; axis < 3; axis++) result[vertex * 3 + axis] += force[axis] * fraction;
};
