// SPDX-License-Identifier: Apache-2.0
import type { NedoReferenceJob } from "@atelier/sim/nedo-reference";
import { createNedoBrowserSolver, type NedoBrowserOptions, type NedoExecution } from "./browser-solver";

export interface NedoTrialQuery {
  readonly job: NedoReferenceJob;
  readonly execution: NedoExecution;
}

/** Run a complete reference trial in a dedicated worker. Only publish accepted
 * steps. Consumers can audit final motion using the preceding positions. */
export async function runNedoTrial(
  job: NedoReferenceJob,
  options: NedoBrowserOptions & { onProgress?: (step: number, total: number) => void } = {},
) {
  const solver = await createNedoBrowserSolver(job, { ...options, execution: options.execution ?? "auto" });
  try {
    let previousM!: Float32Array;
    for (let i = 0; i < job.steps; ++i) {
      options.signal?.throwIfAborted();
      if (i === job.steps - 1) previousM = solver.read();
      await solver.step(job.timestepS);
      options.signal?.throwIfAborted();
      options.onProgress?.(i + 1, job.steps);
    }
    options.signal?.throwIfAborted();
    return { state: solver.state(), previousM };
  } finally {
    solver.dispose();
  }
}
