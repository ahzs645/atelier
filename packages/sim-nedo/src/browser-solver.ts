// SPDX-License-Identifier: Apache-2.0
import type { SolverContext, SolverHandle } from "@atelier/sim";
import { createNedoReferenceJob, type NedoReferenceJob } from "@atelier/sim/nedo-reference";
import { requestDevice, webgpuUnavailableReason } from "@atelier/sim";
import { prepareBrowserContact } from "./contact";
import { acceptNedoProposal, createNedoOptimizer, initialNedoHistory, loadNedoWeights } from "./network";
import { prepareSurfacePotential } from "./physical";
import { length, read, scale, sub, type Vec3 } from "./vector";

export interface NedoBrowserState {
  readonly backend: "nedo-webgpu-prototype";
  readonly frame: number;
  readonly simulatedTimeS: number;
  readonly positionsM: Float32Array;
  readonly energyJ: Readonly<Record<string, number>>;
  readonly freeVertexGradientRmsN: number;
  readonly maxActiveSeamGapM: number;
  readonly minBodyClearanceM: number | null;
  readonly candidatePairs: { readonly vertexTriangle: number; readonly edgeEdge: number };
}

export interface NedoBrowserOptions extends SolverContext {
  readonly maxContactPairs?: number;
  readonly weights?: Float32Array;
  /** Reproduce the release's welded-seam exclusions for numerical parity measurements. */
  readonly referenceSeamExclusions?: boolean;
  /** A seed, predictor and every projected optimizer iterate for one physical step. */
  readonly verifyStep?: (boundaries: readonly Float32Array[], frame: number) => void | Promise<void>;
}

/**
 * FP32 WebGPU network with CPU stock energy and contact kernels.
 * The handle publishes complete, accepted physical steps with synchronous readback.
 */
export async function createNedoBrowserSolver(
  input: NedoReferenceJob, options: NedoBrowserOptions = {},
): Promise<SolverHandle<NedoBrowserState>> {
  const job = createNedoReferenceJob(structuredClone(input.surface), input);
  const { surface, timestepS: dt, gravityMPerS2: gravity, dampingPerS, iterations } = job;
  const potential = prepareSurfacePotential(surface);
  const contact = prepareBrowserContact(surface, potential.faces, potential.edges, options.maxContactPairs, options.referenceSeamExclusions);
  const initial = Float32Array.from(surface.positionsM);
  const initialVelocity = Float32Array.from(surface.velocitiesMPerS);
  if (!initial.every(Number.isFinite) || !initialVelocity.every(Number.isFinite)) {
    throw new Error("The surface geometry or velocity exceeds FP32 range.");
  }
  contact.checkInitial(initial);
  const initialSnapshot = contact.detect(initial);
  const activeSeams = surface.seams.filter(seam => seam.active);

  let controller = new AbortController();
  let busy = false, disposed = false, version = 0, remainder = 0;
  let velocity = initialVelocity.slice();
  let history = initialNedoHistory(surface.pinMask.length);
  let snapshot = initialSnapshot;
  const diagnostics = (positionsM: Float32Array, frame: number, stats: ReturnType<typeof contact.evaluate>, pairs: typeof snapshot.pairs): NedoBrowserState => {
    let squares = 0, freeCoordinates = 0;
    for (const [index, gradient] of stats.gradientN.entries()) {
      if (surface.pinMask[Math.floor(index / 3)]) continue;
      squares += gradient * gradient;
      freeCoordinates++;
    }
    let maxGap = 0;
    for (const seam of activeSeams) {
      const point = (anchor: typeof seam.a): Vec3 => {
        const result: Vec3 = [0, 0, 0];
        for (const [index, id] of anchor.vertices.entries()) {
          const coordinate = scale(read(positionsM, id), anchor.weights[index]);
          for (let axis = 0; axis < 3; axis++) result[axis] += coordinate[axis];
        }
        return result;
      };
      maxGap = Math.max(maxGap, Math.abs(length(sub(point(seam.a), point(seam.b))) - seam.restGapM));
    }
    const energyJ = { ...stats.energyJ, total: Object.values(stats.energyJ).reduce((sum, energy) => sum + energy, 0) };
    const freeVertexGradientRmsN = Math.sqrt(squares / Math.max(1, freeCoordinates));
    if (!Number.isFinite(freeVertexGradientRmsN) || !Object.values(energyJ).every(Number.isFinite)) {
      throw new Error("The NeDO step produced non-finite diagnostics.");
    }
    const vertexTriangle = pairs.filter(pair => pair.kind === "vt").length;
    return {
      backend: "nedo-webgpu-prototype", positionsM, frame, simulatedTimeS: frame * dt, energyJ,
      freeVertexGradientRmsN, maxActiveSeamGapM: maxGap, minBodyClearanceM: contact.minBodyClearance(positionsM),
      candidatePairs: { vertexTriangle, edgeEdge: pairs.length - vertexTriangle },
    };
  };
  const evaluate = (positions: Float32Array, inertial: Float32Array, previous: Float32Array,
    contacts: typeof snapshot, planes: ReturnType<typeof contact.bodyPlanes>) =>
    contact.evaluate(potential.evaluate(positions, inertial, dt, gravity),
      contacts, positions, previous, planes, potential.friction, dt);
  const initialState = diagnostics(initial, 0, evaluate(initial, initial, initial, snapshot, contact.bodyPlanes(initial)), snapshot.pairs);
  let published = initialState;

  options.signal?.throwIfAborted();
  const device = options.device ?? await requestDevice();
  if (!device) throw new Error(webgpuUnavailableReason() ?? "WebGPU is unavailable.");
  const optimizer = await createNedoOptimizer(device,
    options.weights ?? await loadNedoWeights(options.signal), surface.triangles, surface.pinMask);
  if (options.signal?.aborted) {
    optimizer.dispose();
    options.signal.throwIfAborted();
  }
  let deviceLost: string | undefined;
  void device.lost.then(info => { deviceLost = info.message || info.reason; });

  return {
    async step(displayTimeS) {
      if (disposed || busy) throw new Error("The NeDO solver is disposed or still stepping.");
      if (deviceLost) throw new Error(`NeDO WebGPU device was lost (${deviceLost}).`);
      if (!Number.isFinite(displayTimeS) || displayTimeS <= 0) throw new Error("Time advance must be positive.");
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      signal.throwIfAborted();
      const elapsed = remainder + displayTimeS;
      const substeps = Math.floor(elapsed / dt + 1e-9);
      if (!Number.isSafeInteger(substeps)) throw new Error("Too many physical steps in one advance.");
      const generation = version;
      busy = true;
      let acceptedState = published, acceptedVelocity = velocity, acceptedHistory = history, acceptedSnapshot = snapshot;
      try {
        const damping = Math.exp(-dampingPerS * dt);
        for (let step = 0; step < substeps; step++) {
          signal.throwIfAborted();
          const previous = acceptedState.positionsM;
          const inertial = Float32Array.from(previous, (x, i) => surface.pinMask[Math.floor(i / 3)] ?
            initial[i] : x + dt * damping * acceptedVelocity[i]);
          let seed = contact.project(acceptedSnapshot, previous, inertial);
          const trace = options.verifyStep ? [previous.slice(), seed.positions.slice()] : undefined;
          const planes = contact.bodyPlanes(previous);
          for (let iteration = 0; iteration < iterations; iteration++) {
            const old = seed.positions;
            const stats = evaluate(old, inertial, previous, seed.snapshot, planes);
            const update = await optimizer.predict(Float32Array.from(stats.gradientN), acceptedHistory, signal);
            const proposed = Float32Array.from(old, (x, i) => surface.pinMask[Math.floor(i / 3)] ? initial[i] : x + update.update[i]);
            seed = contact.project(seed.snapshot, old, proposed);
            acceptedHistory = acceptNedoProposal(update, old, seed.positions);
            trace?.push(seed.positions.slice());
          }
          const frame = acceptedState.frame + 1;
          if (trace) await options.verifyStep!(trace, frame);
          const stats = evaluate(seed.positions, inertial, previous, seed.snapshot, planes);
          acceptedState = diagnostics(seed.positions, frame, stats, seed.snapshot.pairs);
          acceptedSnapshot = seed.snapshot;
          acceptedVelocity = Float32Array.from(seed.positions, (x, i) => (x - previous[i]) / dt);
        }
        signal.throwIfAborted();
        if (version === generation) {
          remainder = Math.max(0, elapsed - substeps * dt);
          published = acceptedState;
          velocity = acceptedVelocity;
          history = acceptedHistory;
          snapshot = acceptedSnapshot;
        }
      } finally {
        busy = false;
      }
    },
    read(out) {
      if (out?.length !== published.positionsM.length) return published.positionsM.slice();
      out.set(published.positionsM);
      return out;
    },
    state() {
      return { ...published, positionsM: published.positionsM.slice(), energyJ: { ...published.energyJ },
        candidatePairs: { ...published.candidatePairs } };
    },
    reset() {
      if (disposed) return;
      controller.abort();
      controller = new AbortController();
      version++;
      remainder = 0;
      velocity = initialVelocity.slice();
      history = initialNedoHistory(surface.pinMask.length);
      snapshot = initialSnapshot;
      published = initialState;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      optimizer.dispose();
    },
  };
}
