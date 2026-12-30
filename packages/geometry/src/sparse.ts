/** One row of a sparse matrix: value by column. */
export type SparseRow = Map<number, number>;

export function emptyRows(count: number): SparseRow[] {
  return Array.from({ length: count }, () => new Map<number, number>());
}

export function addTo(rows: SparseRow[], row: number, column: number, value: number): void {
  rows[row].set(column, (rows[row].get(column) ?? 0) + value);
}

/** Reverse Cuthill-McKee: new number per vertex, keeping neighbours close. */
export function bandwidthOrder(neighbours: ReadonlyArray<ReadonlySet<number>>): Int32Array {
  const walk = (start: number): number[] => {
    const seen = new Set([start]);
    for (const vertex of seen) {
      const next = [...neighbours[vertex]].filter((neighbour) => !seen.has(neighbour));
      next.sort((a, b) => neighbours[a].size - neighbours[b].size);
      for (const neighbour of next) seen.add(neighbour);
    }
    return [...seen];
  };
  const order = new Int32Array(neighbours.length).fill(-1);
  let placed = 0;
  // Parts that do not touch follow one another.
  for (let vertex = 0; vertex < neighbours.length; vertex += 1) {
    if (order[vertex] !== -1) continue;
    // The far end of a walk is a good place to start one.
    let sequence = walk(vertex);
    for (let i = 0; i < 3; i += 1) sequence = walk(sequence[sequence.length - 1]);
    for (const next of sequence.reverse()) order[next] = placed++;
  }
  return order;
}

/** L Lᵀ of a symmetric positive definite matrix, each row stored from its first entry. */
export class SkylineCholesky {
  private readonly first: Int32Array;
  private readonly start: Float64Array;
  private readonly values: Float64Array;

  constructor(rows: SparseRow[]) {
    const count = rows.length;
    this.first = new Int32Array(count);
    this.start = new Float64Array(count + 1);
    rows.forEach((row, i) => {
      let first = i;
      for (const column of row.keys()) first = Math.min(first, column);
      this.first[i] = first;
      this.start[i + 1] = this.start[i] + i - first + 1;
    });
    const values = new Float64Array(this.start[count]);
    this.values = values;
    for (let i = 0; i < count; i += 1) {
      const rowI = this.start[i] - this.first[i];
      for (const [column, value] of rows[i]) if (column <= i) values[rowI + column] = value;
      for (let j = this.first[i]; j < i; j += 1) {
        const rowJ = this.start[j] - this.first[j];
        let sum = values[rowI + j];
        for (let k = Math.max(this.first[i], this.first[j]); k < j; k += 1) {
          sum -= values[rowI + k] * values[rowJ + k];
        }
        values[rowI + j] = sum / values[rowJ + j];
      }
      let diagonal = values[rowI + i];
      for (let k = this.first[i]; k < i; k += 1) diagonal -= values[rowI + k] ** 2;
      if (!(diagonal > 0)) throw new Error("SkylineCholesky: the matrix is not positive definite");
      values[rowI + i] = Math.sqrt(diagonal);
    }
  }

  solveInPlace(x: Float64Array): void {
    const { first, start, values } = this;
    for (let i = 0; i < x.length; i += 1) {
      const row = start[i] - first[i];
      let sum = x[i];
      for (let k = first[i]; k < i; k += 1) sum -= values[row + k] * x[k];
      x[i] = sum / values[row + i];
    }
    for (let i = x.length - 1; i >= 0; i -= 1) {
      const row = start[i] - first[i];
      x[i] /= values[row + i];
      for (let k = first[i]; k < i; k += 1) x[k] -= values[row + k] * x[i];
    }
  }

  /** Three right-hand sides at once, xyz per row: one pass over the factor instead of three. */
  solveTriplesInPlace(x: Float64Array): void {
    const { first, start, values } = this;
    const count = x.length / 3;
    for (let i = 0; i < count; i += 1) {
      let at = start[i];
      let x0 = x[i * 3];
      let x1 = x[i * 3 + 1];
      let x2 = x[i * 3 + 2];
      for (let k = first[i] * 3; k < i * 3; k += 3) {
        const value = values[at];
        at += 1;
        x0 -= value * x[k];
        x1 -= value * x[k + 1];
        x2 -= value * x[k + 2];
      }
      const diagonal = values[at];
      x[i * 3] = x0 / diagonal;
      x[i * 3 + 1] = x1 / diagonal;
      x[i * 3 + 2] = x2 / diagonal;
    }
    for (let i = count - 1; i >= 0; i -= 1) {
      let at = start[i];
      const diagonal = values[start[i + 1] - 1];
      const x0 = x[i * 3] / diagonal;
      const x1 = x[i * 3 + 1] / diagonal;
      const x2 = x[i * 3 + 2] / diagonal;
      x[i * 3] = x0;
      x[i * 3 + 1] = x1;
      x[i * 3 + 2] = x2;
      for (let k = first[i] * 3; k < i * 3; k += 3) {
        const value = values[at];
        at += 1;
        x[k] -= value * x0;
        x[k + 1] -= value * x1;
        x[k + 2] -= value * x2;
      }
    }
  }
}
