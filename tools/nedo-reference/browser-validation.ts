import { createNedoBrowserSolver, createNedoOptimizer, loadNedoWeights } from "../../packages/sim-nedo/src/index";
import { requestDevice, webgpuUnavailableReason } from "../../packages/sim/src/device";
import type { NedoReferenceJob } from "../../packages/sim/src/nedoReference";
import fixture from "./network-fixture.json";
import surfaces from "./surface-fixtures.json";

const report = document.querySelector<HTMLPreElement>("#result")!;

async function run() {
  const device = await requestDevice();
  if (!device) throw new Error(webgpuUnavailableReason() ?? "WebGPU is unavailable.");
  const weights = await loadNedoWeights();
  const optimizer = await createNedoOptimizer(device, weights, fixture.triangles, fixture.pinMask);
  let maxUpdateErrorM = 0;
  let maxLogScaleError = 0;
  try {
    for (const sample of fixture.trials) {
      const result = await optimizer.predict(Float32Array.from(sample.gradient), {
        lastGradient: Float32Array.from(sample.lastGradient),
        lastUpdate: Float32Array.from(sample.lastUpdate),
        logScale: Float32Array.from(sample.logScale),
      });
      for (const [i, value] of result.update.entries()) {
        maxUpdateErrorM = Math.max(maxUpdateErrorM, Math.abs(value - sample.expectedUpdate[i]));
      }
      for (const [i, value] of result.logScale.entries()) {
        maxLogScaleError = Math.max(maxLogScaleError, Math.abs(value - sample.expectedLogScale[i]));
      }
    }
  } finally {
    optimizer.dispose();
  }
  if (maxUpdateErrorM > 5e-8 || maxLogScaleError > 2e-4) {
    throw new Error(`Optimizer parity failed. Update error ${maxUpdateErrorM} m, log scale error ${maxLogScaleError}.`);
  }
  const trajectories = [];
  for (const { name, job: data, expectedSteps } of surfaces) {
    const job = data as NedoReferenceJob;
    const solver = await createNedoBrowserSolver(job, { device, weights, referenceSeamExclusions: true });
    let maxPositionErrorM = 0;
    let maxSeamGapErrorM = 0;
    try {
      for (const expected of expectedSteps) {
        await solver.step(job.timestepS);
        const actual = solver.state();
        if (actual.frame !== expected.frame) throw new Error(`${name} advanced the wrong number of physical steps.`);
        for (const [index, x] of actual.positionsM.entries()) {
          maxPositionErrorM = Math.max(maxPositionErrorM, Math.abs(x - expected.positionsM[index]));
        }
        maxSeamGapErrorM = Math.max(maxSeamGapErrorM, Math.abs(actual.maxActiveSeamGapM - expected.maxActiveSeamGapM));
      }
      const beforeReset = solver.step(job.timestepS);
      solver.reset();
      await beforeReset.then(() => { throw new Error("A reset published a superseded frame."); }, error => {
        if (error?.name !== "AbortError") throw error;
      });
      if (solver.state().frame !== 0) throw new Error("A stale frame was published after reset.");
    } finally {
      solver.dispose();
    }
    trajectories.push({ name, steps: expectedSteps.length, maxPositionErrorM, maxSeamGapErrorM });
    if (maxPositionErrorM > 0.0005 || maxSeamGapErrorM > 0.00005) {
      throw new Error(`${name} diverged from the CPU probe by ${maxPositionErrorM} m (seam ${maxSeamGapErrorM} m).`);
    }
  }
  return { trials: fixture.trials.length, maxUpdateErrorM, maxLogScaleError, trajectories };
}

run().then(value => {
  report.dataset.status = "passed";
  report.textContent = JSON.stringify(value, null, 2);
}, error => {
  report.dataset.status = "failed";
  report.textContent = error instanceof Error ? error.message : String(error);
});
