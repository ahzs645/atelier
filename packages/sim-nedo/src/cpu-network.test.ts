import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { NEDO_CHECKPOINTS, readNedoReferenceResult, type NedoReferenceJob } from "@atelier/sim/nedo-reference";
import { denseBytes } from "./dense-bytes";
import { createNedoBrowserSolver, createNedoCpuOptimizer, initialNedoHistory, runNedoTrial, type NedoCheckpoint } from "./index";

type Sample = {
  gradient: number[]; lastGradient: number[]; lastUpdate: number[]; logScale: number[];
  expectedUpdate: number[]; expectedLogScale: number[];
};
type Fixture = {
  triangles: number[]; pinMask: number[]; passes: { components: number[]; trials: Sample[] }[];
};
type Surface = {
  name: string; checkpoint: NedoCheckpoint; job: NedoReferenceJob;
  expectedSteps: { frame: number; positionsM: number[]; maxActiveSeamGapM: number }[];
};

const fixture = <T>(name: string): T => JSON.parse(readFileSync(
  new URL(`../../../tools/nedo-reference/${name}.json`, import.meta.url), "utf8",
));
function weights(date: NedoCheckpoint) {
  const file = date === "2026-12-05" ? "nedo-fp32" : "nedo-2026-12-08-fp32";
  return new Float32Array(Uint8Array.from(readFileSync(new URL(`../weights/${file}.bin`, import.meta.url))).buffer);
}
const surfaces = fixture<Surface[]>("surface-fixtures");

describe("NeDO reference file compatibility", () => {
  it("keeps the original release opt-in, tied to its checkpoint and to the exported job", async () => {
    const job = { ...surfaces[0].job, steps: 1, iterations: 1 };
    const exported = JSON.stringify(job);
    const positionsM = job.surface.positionsM;
    const result = {
      format: "atelier.nedo-reference-result", version: 1, backend: "nedo-cpu-probe", trace: true,
      jobSha256: createHash("sha256").update(exported).digest("hex"),
      upstreamCommit: "d8584335350e9171096d852378e55f47f60b82b8",
      checkpointSha256: NEDO_CHECKPOINTS["2026-12-05"],
      steps: [{
        frame: 1, positionsM, iteratesM: [positionsM, positionsM], energyJ: { kinetic: 0 },
        freeVertexGradientRmsN: 0, maxActiveSeamGapM: 0, candidatePairs: { vertexTriangle: 0, edgeEdge: 0 },
        minBodyClearanceM: job.surface.collision.collider ? 0 : null,
      }],
    };
    const read = (patch: object, download = exported) => readNedoReferenceResult(
      JSON.stringify({ ...result, ...patch }), download, true, { acceptPreviousRelease: true },
    );
    await expect(readNedoReferenceResult(JSON.stringify(result), exported)).rejects.toThrow(/Unrecognized/);
    await expect(read({})).resolves.toEqual(result);
    await expect(read({ checkpointSha256: NEDO_CHECKPOINTS["2026-12-08"] })).rejects.toThrow(/Unrecognized/);
    await expect(read({ upstreamCommit: "other" })).rejects.toThrow(/Unrecognized/);
    await expect(read({}, exported + "\n")).rejects.toThrow(/different/);
    await expect(read({ trace: false })).rejects.toThrow(/trajectory/);
    await expect(read({ steps: [{ ...result.steps[0], positionsM: [null] }] })).rejects.toThrow(/Invalid/);
  });
});

describe("NeDO CPU inference", () => {
  for (const date of ["2026-12-05", "2026-12-08"] as const) {
    it(`matches the released optimizer for both scale scopes (${date})`, async () => {
      const data = fixture<Fixture>(date === "2026-12-05" ? "network-fixture" : "network-fixture-2026-12-08");
      let updateError = 0, logError = 0;
      for (const { components, trials } of data.passes) {
        const optimizer = createNedoCpuOptimizer(weights(date), data.triangles, data.pinMask, components);
        try {
          for (const trial of trials) {
            const result = await optimizer.predict(Float32Array.from(trial.gradient), {
              lastGradient: Float32Array.from(trial.lastGradient),
              lastUpdate: Float32Array.from(trial.lastUpdate),
              logScale: Float32Array.from(trial.logScale),
            });
            expect(result.maskedGradient).toEqual(Float32Array.from(trial.gradient,
              (x, i) => data.pinMask[Math.floor(i / 3)] ? 0 : x));
            result.update.forEach((x, i) => { updateError = Math.max(updateError, Math.abs(x - trial.expectedUpdate[i])); });
            result.logScale.forEach((x, i) => { logError = Math.max(logError, Math.abs(x - trial.expectedLogScale[i])); });
          }
        } finally { optimizer.dispose(); }
      }
      // Identical tolerances to tools/nedo-reference/browser-validation.ts.
      console.info(date, { updateError, logError });
      expect(updateError).toBeLessThanOrEqual(5e-8);
      expect(logError).toBeLessThanOrEqual(2e-4);
    });
  }

  for (const { name, checkpoint, job, expectedSteps } of surfaces) {
    it(`tracks the upstream CPU probe on ${name} (${checkpoint})`, async () => {
      const solver = await createNedoBrowserSolver(job, {
        execution: "cpu", weights: weights(checkpoint), referenceSeamExclusions: true,
      });
      let maxPositionErrorM = 0, maxSeamGapErrorM = 0;
      try {
        for (const expected of expectedSteps) {
          await solver.step(job.timestepS);
          const state = solver.state();
          expect(state.backend).toBe("nedo-cpu");
          expect(state.frame).toBe(expected.frame);
          const { cloth, body } = state.candidatePairsBySurface;
          expect(cloth.vertexTriangle + body.vertexTriangle).toBe(state.candidatePairs.vertexTriangle);
          expect(cloth.edgeEdge + body.edgeEdge).toBe(state.candidatePairs.edgeEdge);
          if (!job.surface.collision.collider) expect(body).toEqual({ vertexTriangle: 0, edgeEdge: 0 });
          state.positionsM.forEach((x, i) => {
            maxPositionErrorM = Math.max(maxPositionErrorM, Math.abs(x - expected.positionsM[i]));
          });
          maxSeamGapErrorM = Math.max(maxSeamGapErrorM, Math.abs(state.maxActiveSeamGapM - expected.maxActiveSeamGapM));
        }
        console.info(name, checkpoint, { maxPositionErrorM, maxSeamGapErrorM });
        expect(maxPositionErrorM).toBeLessThanOrEqual(.0005);
        expect(maxSeamGapErrorM).toBeLessThanOrEqual(.00005);
        const running = solver.step(job.timestepS);
        solver.reset();
        await expect(running).rejects.toMatchObject({ name: "AbortError" });
        expect(solver.state().frame).toBe(0);
        expect(solver.read()).toEqual(Float32Array.from(job.surface.positionsM));
      } finally { solver.dispose(); }
    }, 60000);
  }

  it("separates static collider candidates and protects accepted counts from a caller", async () => {
    const { job, checkpoint } = surfaces.find(s => s.job.surface.collision.collider)!;
    const solver = await createNedoBrowserSolver(job, { execution: "cpu", weights: weights(checkpoint) });
    try {
      const before = solver.state();
      expect(before.candidatePairsBySurface.cloth).toEqual({ vertexTriangle: 0, edgeEdge: 0 });
      expect(before.candidatePairsBySurface.body).toEqual(before.candidatePairs);
      expect(before.candidatePairs.vertexTriangle + before.candidatePairs.edgeEdge).toBeGreaterThan(0);
      const next = solver.state();
      Object.assign(next.candidatePairsBySurface.body, { edgeEdge: -1 });
      Object.assign(next.candidatePairsBySurface.cloth, { vertexTriangle: -1 });
      expect(solver.state().candidatePairsBySurface).toEqual(before.candidatePairsBySurface);
    } finally { solver.dispose(); }
  });

  it("agrees bit for bit with the scalar path when WebAssembly is blocked", async () => {
    const data = fixture<Fixture>("network-fixture");
    const { components, trials } = data.passes[1];
    const bytes = weights("2026-12-05");
    const make = () => createNedoCpuOptimizer(bytes, data.triangles, data.pinMask, components);
    expect(WebAssembly.validate(denseBytes)).toBe(true);
    const vector = make();
    vi.stubGlobal("WebAssembly", undefined);
    try {
      const scalar = make();
      for (const trial of trials) {
        const history = {
          lastGradient: Float32Array.from(trial.lastGradient), lastUpdate: Float32Array.from(trial.lastUpdate),
          logScale: Float32Array.from(trial.logScale),
        };
        const gradient = Float32Array.from(trial.gradient);
        expect(await vector.predict(gradient, history)).toEqual(await scalar.predict(gradient, history));
      }
      scalar.dispose();
    } finally {
      vi.unstubAllGlobals();
      vector.dispose();
    }
  });

  it("selects a CPU without WebGPU, preserves explicit WebGPU errors and publishes only requested steps", async () => {
    const { job, checkpoint } = surfaces[0];
    const options = { weights: weights(checkpoint) };
    const progress: number[] = [];
    const { state, previousM } = await runNedoTrial({ ...job, steps: 2 },
      { ...options, onProgress: frame => progress.push(frame) });
    expect(progress).toEqual([1, 2]);
    expect(state.backend).toBe("nedo-cpu");
    expect(state.frame).toBe(2);
    expect(previousM).not.toEqual(state.positionsM);
    await expect(createNedoBrowserSolver(job, { ...options, execution: "webgpu" })).rejects.toThrow(/WebGPU/);
  });

  it("rejects invalid data, closed optimizers, and cancellation between accepted steps", async () => {
    const { job, checkpoint } = surfaces[0];
    const { triangles, pinMask } = job.surface;
    const data = weights(checkpoint);
    expect(() => createNedoCpuOptimizer(data.subarray(1), triangles, pinMask)).toThrow(/weights/);
    const optimizer = createNedoCpuOptimizer(data, triangles, pinMask);
    const history = initialNedoHistory(pinMask.length);
    await expect(optimizer.predict(new Float32Array(1), history)).rejects.toThrow(/gradient/);
    optimizer.dispose();
    await expect(optimizer.predict(history.lastGradient, history)).rejects.toThrow(/disposed/);
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(runNedoTrial({ ...job, steps: 3 }, {
      execution: "cpu", weights: data, signal: controller.signal,
      onProgress: (step) => { progress.push(step); controller.abort(); },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(progress).toEqual([1]);
  });
});
