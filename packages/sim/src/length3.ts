/**
 * Length of a 3-vector for the solver's inner loops. `Math.hypot` guards
 * against overflow no cloth coordinate can reach, and costs a step more than
 * the rest of the constraint put together.
 */
export function length3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}
