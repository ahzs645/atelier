// SPDX-License-Identifier: Apache-2.0
import type { SolverContext, SolverHandle } from "@atelier/sim";
import { createNedoReferenceJob, type NedoReferenceJob } from "@atelier/sim/nedo-reference";
import { requestDevice, webgpuUnavailableReason } from "@atelier/sim";
import { createNedoCpuOptimizer } from "./cpu-network";
import { surfaceComponents } from "./components";
import { prepareBrowserContact } from "./contact";
import { acceptNedoProposal, createNedoOptimizer, initialNedoHistory, loadNedoWeights, type NedoCheckpoint } from "./network";
import { prepareSurfacePotential } from "./physical";
import { clamp, length, read, scale, sub, type Vec3 } from "./vector";

export type NedoExecution = "auto" | "cpu" | "webgpu";
type PairCounts = { readonly vertexTriangle: number; readonly edgeEdge: number };

export interface NedoBrowserState {
  readonly backend: "nedo-webgpu-prototype" | "nedo-cpu";
  readonly frame: number;
  readonly simulatedTimeS: number;
  readonly positionsM: Float32Array;
  readonly energyJ: Readonly<Record<string, number>>;
  readonly freeVertexGradientRmsN: number;
  readonly maxActiveSeamGapM: number;
  readonly minBodyClearanceM: number | null;
  /** Proximity candidates from both surfaces, retained for existing callers. */
  readonly candidatePairs: PairCounts;
  /** The Python reference records only cloth candidates in its candidatePairs field.
   * Counts measure search work. They do not indicate penetrations or active forces. */
  readonly candidatePairsBySurface: { readonly cloth: PairCounts; readonly body: PairCounts };
}

/**
 * Where the optimizer starts a step. `inertial` keeps the current velocity.
 * `gravity` also adds one step of free fall. `adaptive` adds only as much of that
 * fall as the vertex picked up over the last step, so supported parts start still.
 */
export type NedoInitialization = "inertial" | "adaptive" | "gravity";

export interface NedoBrowserOptions extends SolverContext {
  /** Existing WebGPU callers stay strict. "auto" uses CPU when no device is available. */
  readonly execution?: NedoExecution;
  readonly maxContactPairs?: number;
  /** Defaults to `adaptive`. Without gravity all three start alike. */
  readonly initialization?: NedoInitialization;
  /**
   * `global`, the default, shares one step scale across the surface. `component` gives
   * each separate mesh a scale of its own, so pieces cannot slow each other down. Seams
   * do not join meshes here: stiff panels gain from that and light sewn cloth loses.
   */
  readonly scaleScope?: "global" | "component";
  /** Released weights to load. `weights` takes precedence. */
  readonly checkpoint?: NedoCheckpoint;
  readonly weights?: Float32Array;
  /** Reproduce the release's welded-seam exclusions for numerical parity measurements. */
  readonly referenceSeamExclusions?: boolean;
  /**
   * The seed, then every projected predictor position and optimizer iterate up to the
   * one the step ends on. The last entry is the published position.
   */
  readonly verifyStep?: (boundaries: readonly Float32Array[], frame: number) => void | Promise<void>;
}

// A cached device can outlive many solvers. Its pending promise must never
// capture a solver's closure, which includes its mesh and optimizer.
const deviceLosses = new WeakMap<GPUDevice, { message?: string }>();
function watchDeviceLoss(device: GPUDevice) {
  const existing = deviceLosses.get(device);
  if (existing) return existing;
  const status: { message?: string } = {};
  void device.lost.then(info => { status.message = info.message || info.reason; });
  deviceLosses.set(device, status);
  return status;
}

/** How often contact may refresh its pairs while a step moves to its starting point. */
const PREDICTOR_PROJECTIONS = 8;

const totalEnergy = (energyJ: Readonly<Record<string, number>>): number =>
  Object.values(energyJ).reduce((sum, energy) => sum + energy, 0);

/**
 * Run either FP32 network with the same CPU energy, seam and contact kernels.
 * The handle publishes complete, accepted physical steps with synchronous readback.
 */
export async function createNedoBrowserSolver(
  input: NedoReferenceJob, options: NedoBrowserOptions = {},
): Promise<SolverHandle<NedoBrowserState>> {
  options.signal?.throwIfAborted();
  const execution = options.execution ?? "webgpu";
  if (!["cpu", "webgpu", "auto"].includes(execution)) throw new Error("Unknown NeDO backend.");
  const job = createNedoReferenceJob(structuredClone(input.surface), input);
  const { surface, timestepS: dt, gravityMPerS2: gravity, dampingPerS, iterations } = job;
  const potential = prepareSurfacePotential(surface);
  const contact = prepareBrowserContact(surface, potential.faces, potential.edges, options.maxContactPairs, options.referenceSeamExclusions);
  const initial = Float32Array.from(surface.positionsM);
  const initialVelocity = Float32Array.from(surface.velocitiesMPerS);
  if (!initial.every(Number.isFinite) || !initialVelocity.every(Number.isFinite)) {
    throw new Error("The surface geometry or velocity exceeds FP32 range.");
  }
  const initialPlanes = contact.checkInitial(initial);
  const initialSnapshot = contact.detect(initial);
  const activeSeams = surface.seams.filter(seam => seam.active);
  const { initialization = "adaptive", scaleScope = "global" } = options;
  const gravityStepM = gravity * dt * dt;
  const maxLogScale = Math.log(contact.motionBudgetM);
  const components = scaleScope === "global" ? new Uint32Array(surface.pinMask.length) :
    surfaceComponents(surface.pinMask.length, surface.triangles);
  const componentCount = components.reduce((max, label) => Math.max(max, label), 0) + 1;

  let controller = new AbortController();
  let busy = false, disposed = false, version = 0, remainder = 0;
  let velocity = initialVelocity.slice();
  let previousVelocity = initialVelocity.slice();
  let history = initialNedoHistory(surface.pinMask.length, componentCount);
  let snapshot = initialSnapshot;
  // The collider is static. A completed step's clearance and the next
  // step's friction both use the nearest points at the accepted pose.
  let planes = initialPlanes;
  const diagnostics = (
    positionsM: Float32Array, frame: number, stats: ReturnType<typeof contact.evaluate>,
    pairs: typeof snapshot.pairs, bodyPlanes: typeof initialPlanes,
  ): NedoBrowserState => {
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
    const energyJ = { ...stats.energyJ, total: totalEnergy(stats.energyJ) };
    const freeVertexGradientRmsN = Math.sqrt(squares / Math.max(1, freeCoordinates));
    if (!Number.isFinite(freeVertexGradientRmsN) || !Object.values(energyJ).every(Number.isFinite)) {
      throw new Error("The NeDO step produced non-finite diagnostics.");
    }
    const cloth = { vertexTriangle: 0, edgeEdge: 0 }, body = { vertexTriangle: 0, edgeEdge: 0 };
    for (const pair of pairs) {
      const bucket = pair.body ? body : cloth;
      if (pair.kind === "vt") ++bucket.vertexTriangle;
      else ++bucket.edgeEdge;
    }
    return {
      backend, positionsM, frame, simulatedTimeS: frame * dt, energyJ,
      freeVertexGradientRmsN, maxActiveSeamGapM: maxGap, minBodyClearanceM: contact.minBodyClearance(bodyPlanes),
      candidatePairs: { vertexTriangle: cloth.vertexTriangle + body.vertexTriangle, edgeEdge: cloth.edgeEdge + body.edgeEdge },
      candidatePairsBySurface: { cloth, body },
    };
  };
  const evaluate = (positions: Float32Array, inertial: Float32Array, previous: Float32Array,
    contacts: typeof snapshot, planes: ReturnType<typeof contact.bodyPlanes>) =>
    contact.evaluate(potential.evaluate(positions, inertial, dt, gravity),
      contacts, positions, previous, planes, potential.friction, dt);
  options.signal?.throwIfAborted();
  const device = execution === "cpu" ? null : options.device ?? await requestDevice();
  options.signal?.throwIfAborted();
  if (!device && execution === "webgpu") throw new Error(webgpuUnavailableReason() ?? "WebGPU is unavailable.");
  const backend = device ? "nedo-webgpu-prototype" : "nedo-cpu";
  const initialState = diagnostics(initial, 0,
    evaluate(initial, initial, initial, snapshot, initialPlanes), snapshot.pairs, initialPlanes);
  let published = initialState;

  options.signal?.throwIfAborted();
  const weights = options.weights ?? await loadNedoWeights(options.signal, options.checkpoint);
  options.signal?.throwIfAborted();
  const optimizer = device
    ? await createNedoOptimizer(device, weights, surface.triangles, surface.pinMask, components)
    : createNedoCpuOptimizer(weights, surface.triangles, surface.pinMask, components);
  if (options.signal?.aborted) {
    optimizer.dispose();
    options.signal.throwIfAborted();
  }
  const loss = device && watchDeviceLoss(device);
  // A reset or a device loss can arrive during prediction or verification.
  const checkStep = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (loss?.message) throw new Error(`NeDO WebGPU device was lost (${loss.message}).`);
  };

  return {
    async step(displayTimeS) {
      if (disposed || busy) throw new Error("The NeDO solver is disposed or still stepping.");
      checkStep();
      if (!Number.isFinite(displayTimeS) || displayTimeS <= 0) throw new Error("Time advance must be positive.");
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      signal.throwIfAborted();
      const elapsed = remainder + displayTimeS;
      const substeps = Math.floor(elapsed / dt + 1e-9);
      if (!Number.isSafeInteger(substeps)) throw new Error("Too many physical steps in one advance.");
      const generation = version;
      busy = true;
      let acceptedState = published, acceptedVelocity = velocity, olderVelocity = previousVelocity;
      let acceptedHistory = history, acceptedSnapshot = snapshot, acceptedPlanes = planes;
      try {
        const damping = Math.exp(-dampingPerS * dt);
        for (let step = 0; step < substeps; step++) {
          signal.throwIfAborted();
          const previous = acceptedState.positionsM;
          const inertial = Float32Array.from(previous, (x, i) => surface.pinMask[Math.floor(i / 3)] ?
            initial[i] : x + dt * damping * acceptedVelocity[i]);
          const target = initialization === "inertial" || gravityStepM === 0 ? inertial : Float32Array.from(inertial, (x, i) => {
            if (i % 3 !== 1 || surface.pinMask[Math.floor(i / 3)]) return x;
            const fall = (olderVelocity[i] - acceptedVelocity[i]) * dt;
            return x - (initialization === "gravity" ? gravityStepM : clamp(fall, 0, gravityStepM));
          });
          const trace = options.verifyStep ? [previous.slice()] : undefined;
          let seed = { positions: previous, snapshot: acceptedSnapshot };
          for (let attempt = 0; attempt < PREDICTOR_PROJECTIONS; attempt++) {
            const contacts = seed.snapshot;
            seed = contact.project(contacts, seed.positions, target);
            trace?.push(seed.positions.slice());
            // The same snapshot means that no vertex ran out of motion budget.
            if (seed.snapshot === contacts) break;
          }
          const previousPlanes = acceptedPlanes;
          // The optimizer has no line search and can leave a point it cannot improve on,
          // such as a surface at rest. Remember the lowest potential the step has seen.
          const start = evaluate(previous, inertial, previous, acceptedSnapshot, previousPlanes);
          const startPotentialJ = totalEnergy(start.energyJ);
          let lowest = { seed: { positions: previous, snapshot: acceptedSnapshot }, stats: start, history: acceptedHistory, samples: 0 };
          const point = (stats: typeof start) => ({ seed, stats, history: acceptedHistory, samples: trace?.length ?? 0 });
          for (let iteration = 0; iteration < iterations; iteration++) {
            const old = seed.positions;
            const stats = evaluate(old, inertial, previous, seed.snapshot, previousPlanes);
            if (totalEnergy(stats.energyJ) < totalEnergy(lowest.stats.energyJ)) lowest = point(stats);
            const update = await optimizer.predict(Float32Array.from(stats.gradientN), acceptedHistory, signal);
            checkStep(signal);
            const proposed = Float32Array.from(old, (x, i) => surface.pinMask[Math.floor(i / 3)] ? initial[i] : x + update.update[i]);
            seed = contact.project(seed.snapshot, old, proposed);
            acceptedHistory = acceptNedoProposal(update, old, seed.positions, maxLogScale);
            trace?.push(seed.positions.slice());
          }
          let end = point(evaluate(seed.positions, inertial, previous, seed.snapshot, previousPlanes));
          // Planes that hold sewn vertices in space can block all progress. Ending on the
          // lowest potential would freeze such a surface, so it keeps the last iterate.
          if (!contact.dividesSeams && totalEnergy(end.stats.energyJ) > startPotentialJ) end = lowest;
          seed = end.seed;
          // The next step needs the gradient, displacement and scale of the
          // iterate we kept, even if the optimizer tried later proposals.
          acceptedHistory = end.history;
          const frame = acceptedState.frame + 1;
          if (trace) {
            await options.verifyStep!(end.samples ? trace.slice(0, end.samples) : [previous.slice(), previous.slice()], frame);
            checkStep(signal);
          }
          if (seed.positions !== previous) acceptedPlanes = contact.bodyPlanes(seed.positions);
          acceptedState = diagnostics(seed.positions, frame, end.stats, seed.snapshot.pairs, acceptedPlanes);
          acceptedSnapshot = seed.snapshot;
          olderVelocity = acceptedVelocity;
          acceptedVelocity = Float32Array.from(seed.positions, (x, i) => (x - previous[i]) / dt);
        }
        signal.throwIfAborted();
        if (version === generation) {
          remainder = Math.max(0, elapsed - substeps * dt);
          published = acceptedState;
          velocity = acceptedVelocity;
          previousVelocity = olderVelocity;
          history = acceptedHistory;
          snapshot = acceptedSnapshot;
          planes = acceptedPlanes;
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
      const { cloth, body } = published.candidatePairsBySurface;
      return {
        ...published, positionsM: published.positionsM.slice(), energyJ: { ...published.energyJ },
        candidatePairs: { ...published.candidatePairs },
        candidatePairsBySurface: { cloth: { ...cloth }, body: { ...body } },
      };
    },
    reset() {
      if (disposed) return;
      controller.abort();
      controller = new AbortController();
      version++;
      remainder = 0;
      velocity = initialVelocity.slice();
      previousVelocity = initialVelocity.slice();
      history = initialNedoHistory(surface.pinMask.length, componentCount);
      snapshot = initialSnapshot;
      planes = initialPlanes;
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
