import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNedoReferenceJob } from "@atelier/sim/nedo-reference";
import { nedoReferenceContact, nedoReferenceMaterial, prepareDeformableSurface } from "@atelier/sim/surface";
import { createNedoBrowserSolver, type NedoBrowserOptions } from "./browser-solver";
import * as contactGeometry from "./contact-geometry";
import { surfaceComponents } from "./components";
import type * as networkModule from "./network";
import { acceptNedoProposal, initialNedoHistory, type NedoOptimizerHistory } from "./network";

// Stands in for the WebGPU network with a proposal that each test chooses.
const stub = vi.hoisted(() => ({
  propose: (() => 0) as (gradient: Float32Array) => number,
  histories: [] as unknown[],
  components: [] as number[],
}));
vi.mock("./network", async original => ({
  ...await original<typeof networkModule>(),
  createNedoOptimizer: async (_device: unknown, _weights: unknown, _triangles: unknown, _pins: unknown, components: Uint32Array) => {
    stub.components = Array.from(components);
    return {
      predict: async (gradient: Float32Array, history: NedoOptimizerHistory) => {
        stub.histories.push(history);
        return {
          update: gradient.map(value => value * stub.propose(gradient)),
          logScale: history.logScale.map(value => value + 1), maskedGradient: gradient.slice(),
        };
      },
      dispose() {},
    };
  },
}));

const quad = [0, 0, 0, .12, 0, 0, .12, .12, 0, 0, .12, 0];
const faces = [0, 1, 2, 0, 2, 3];
const lift = (z: number) => quad.map((value, index) => value + (index % 3 === 2 ? z : 0));
function pairJob(gravityMPerS2: number, pinMask = new Array<number>(8).fill(0)) {
  return createNedoReferenceJob(prepareDeformableSurface({
    positionsM: [...quad, ...lift(.03)], restPositionsM: [...quad, ...quad],
    triangles: [...faces, ...faces.map(vertex => vertex + 4)], pinMask,
    materials: [nedoReferenceMaterial("test")], seams: [], collision: nedoReferenceContact(),
    provenance: { application: "test", documentRevision: "pair",
      pieces: [{ id: "a", start: 0, count: 4 }, { id: "b", start: 4, count: 4 }] },
  }), { gravityMPerS2, iterations: 4 });
}

const solverFor = (job: ReturnType<typeof pairJob>, options: NedoBrowserOptions = {}) => createNedoBrowserSolver(job, {
  device: { lost: new Promise(() => {}) } as unknown as GPUDevice, weights: new Float32Array(), ...options,
});

beforeEach(() => {
  stub.propose = () => 0;
  stub.histories = [];
});

describe("NeDO physical step", () => {
  it("does not move a surface at rest when every proposal raises the potential", async () => {
    const job = pairJob(0);
    const traces: (readonly Float32Array[])[] = [];
    const solver = await solverFor(job, { verifyStep: trace => { traces.push(trace); } });
    const start = solver.read();
    // Rounding leaves tiny gradients at rest. Blow them up into millimetre moves.
    stub.propose = gradient => 1e-3 / Math.max(1e-30, ...gradient.map(Math.abs));
    for (let i = 0; i < 5; i++) await solver.step(job.timestepS);
    expect(stub.histories).toHaveLength(20);
    expect(stub.histories[job.iterations]).toEqual(stub.histories[0]);
    expect(solver.read()).toEqual(start);
    for (const trace of traces) {
      expect(trace.length).toBeGreaterThan(1);
      expect(trace.at(-1)).toEqual(start);
    }
  });

  it("restores the optimizer history of an intermediate minimum", async () => {
    const job = { ...pairJob(9.81), iterations: 2 };
    const traces: (readonly Float32Array[])[] = [];
    const solver = await solverFor(job, { verifyStep: trace => { traces.push(trace); } });
    // Start with a partial fall. The next proposal moves uphill past the
    // original energy, so only the first optimizer update should survive.
    stub.propose = gradient => stub.histories.length === 1
      ? -.5 * job.timestepS ** 2 / Math.max(...job.surface.vertexMassKg)
      : 1e-3 / Math.max(1e-30, ...gradient.map(Math.abs));
    try {
      await solver.step(2 * job.timestepS);
      expect(traces[0]).toHaveLength(3); // previous, predictor, first update
      expect(traces[0][2][1]).toBeLessThan(traces[0][0][1]);
      expect(stub.histories[2]).toEqual(stub.histories[1]);
    } finally { solver.dispose(); }
  });

  it("starts from the fall that a vertex made over the last step", async () => {
    const pins = [0, 0, 1, 1, 0, 0, 0, 0];
    const job = pairJob(9.81, pins);
    const fall = 9.81 * job.timestepS ** 2;
    const lightest = Math.min(...job.surface.vertexMassKg);
    // Follow the weight of the free piece for part of a step of free fall per iteration.
    stub.propose = () => -.1 * job.timestepS ** 2 / lightest;
    const run = async (initialization: NedoBrowserOptions["initialization"]) => {
      const steps: { height: number; start: number }[] = [];
      const solver = await solverFor(job, { initialization, verifyStep: ([before, start]) => {
        steps.push({ height: before[13], start: before[13] - start[13] });
        expect([start[6], start[7]]).toEqual([before[6], before[7]]);
      } });
      await solver.step(2 * job.timestepS);
      const [first, second] = steps;
      return { first: first.start, second: second.start, fell: first.height - second.height };
    };
    const inertial = await run("inertial"), gravity = await run("gravity"), adaptive = await run(undefined);
    expect(inertial.first).toBe(0);
    expect(gravity.first).toBeCloseTo(fall, 7);
    expect(gravity.second).toBeCloseTo(gravity.fell + fall, 7);
    // Nothing is known about the fall before the first step.
    expect(adaptive.first).toBe(0);
    expect(adaptive.fell).toBeGreaterThan(fall / 10);
    expect(adaptive.second).toBeCloseTo(adaptive.fell + Math.min(adaptive.fell, fall), 7);
    expect(inertial.second).toBeCloseTo(inertial.fell, 7);
  });

  it("caps the remembered step scale at the contact motion budget", async () => {
    const job = pairJob(0);
    const solver = await solverFor(job);
    for (let i = 0; i < 3; i++) await solver.step(job.timestepS);
    const { logScale } = stub.histories.at(-1) as NedoOptimizerHistory;
    // Half of 85% of the 20 mm query radius.
    expect(Math.exp(logScale[0])).toBeCloseTo(.0085, 6);
  });

  it("gives loose pieces their own step scale on request", async () => {
    const job = pairJob(0);
    await solverFor(job);
    expect(stub.components).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    await solverFor(job, { scaleScope: "component" });
    expect(stub.components).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
  });

  it("reuses body planes only for the previous accepted pose, including after a rejected advance and reset", async () => {
    // Translating 0.3 mm changes the closest face from the wall to the floor
    // without refreshing the broad-phase candidates.
    const positionsM = [.0009, 0, .0011, .0309, 0, .0011, .0309, .03, .0011, .0009, .03, .0011];
    const collider = {
      positionsM: [0, -.1, 0, .1, -.1, 0, .1, .1, 0, 0, .1, 0, 0, -.1, .1, 0, .1, .1],
      triangles: [0, 1, 2, 0, 2, 3, 0, 3, 5, 0, 5, 4],
    };
    const job = createNedoReferenceJob(prepareDeformableSurface({
      positionsM, restPositionsM: positionsM, triangles: faces,
      velocitiesMPerS: positionsM.map((_, i) => i % 3 === 0 ? .09 : 0),
      materials: [nedoReferenceMaterial("test")], seams: [],
      collision: { ...nedoReferenceContact(), collider, bodyStiffnessNPerM: .01 },
      provenance: { application: "test", documentRevision: "corner", pieces: [{ id: "a", start: 0, count: 4 }] },
    }), { gravityMPerS2: 0, iterations: 1 });
    const closest = vi.spyOn(contactGeometry, "closestBodyPoint");
    let fail = true;
    const solver = await solverFor(job, { verifyStep: (_, frame) => {
      if (fail && frame === 2) throw new Error("reject second step");
    } });
    try {
      const start = solver.state();
      expect(start.minBodyClearanceM).toBe(Math.fround(.0009));
      await expect(solver.step(2 * job.timestepS)).rejects.toThrow("reject second step");
      expect(solver.state()).toEqual(start);
      fail = false;
      await solver.step(job.timestepS);
      const first = solver.state();
      expect(first.minBodyClearanceM).toBe(Math.fround(.0011));
      await solver.step(job.timestepS);
      const second = solver.state();
      expect(second.energyJ.body_friction).toBeGreaterThan(first.energyJ.body_friction);
      expect(second.energyJ.body_contact).toBeGreaterThan(first.energyJ.body_contact);
      solver.reset();
      await solver.step(job.timestepS);
      expect(solver.state()).toEqual(first);
      solver.reset();
      await solver.step(2 * job.timestepS);
      expect(solver.state()).toEqual(second);
      // Initial pose, one discarded local step, two retries and three after resets.
      expect(closest).toHaveBeenCalledTimes(7 * job.surface.pinMask.length);
    } finally {
      solver.dispose();
      closest.mockRestore();
    }
  });
});

describe("optimizer history and components", () => {
  it("labels separate meshes in vertex order", () => {
    expect(Array.from(surfaceComponents(7, [3, 0, 2, 6, 1, 4]))).toEqual([0, 1, 0, 0, 1, 2, 1]);
  });

  it("keeps the accepted displacement and leaves the scale alone without a cap", () => {
    const history = initialNedoHistory(1, 2);
    expect(history.logScale).toHaveLength(6);
    const proposal = { update: new Float32Array(3).fill(2), logScale: Float32Array.of(-9, -1, 3), maskedGradient: new Float32Array(3) };
    const before = new Float32Array(3), accepted = Float32Array.of(1, 0, 0);
    expect(Array.from(acceptNedoProposal(proposal, before, accepted).logScale)).toEqual([-9, -1, 3]);
    const capped = acceptNedoProposal(proposal, before, accepted, -2);
    expect(Array.from(capped.logScale)).toEqual([-9, -2, -2]);
    expect(Array.from(capped.lastUpdate)).toEqual([1, 0, 0]);
  });
});

it("shares one loss handler per device across disposed and active trials", async () => {
  let lose!: (info: { message: string }) => void;
  const lost = new Promise<{ message: string }>(resolve => { lose = resolve; });
  const observe = vi.spyOn(lost, "then");
  const device = { lost } as unknown as GPUDevice;
  const job = pairJob(0);
  const first = await solverFor(job, { device });
  first.dispose();
  const second = await solverFor(job, { device });
  const third = await solverFor(job, { device });
  const other = await solverFor(job);
  try {
    expect(observe).toHaveBeenCalledOnce();
    lose({ message: "test reset" });
    await Promise.resolve();
    await expect(second.step(job.timestepS)).rejects.toThrow("test reset");
    await expect(third.step(job.timestepS)).rejects.toThrow("test reset");
    await other.step(job.timestepS);
    expect(other.state().frame).toBe(1);
  } finally {
    second.dispose();
    third.dispose();
    other.dispose();
  }
});

describe("mid-step termination", () => {
  it("rejects the whole advance when a device is lost during verification", async () => {
    let lose!: (info: { message: string }) => void;
    const lost = new Promise<{ message: string }>(resolve => { lose = resolve; });
    const device = { lost } as unknown as GPUDevice;
    const job = pairJob(9.81);
    const solver = await solverFor(job, { device, initialization: "gravity", verifyStep: async (_, frame) => {
      if (frame === 2) {
        lose({ message: "device reset in verification" });
        await lost;
      }
    } });
    try {
      const before = solver.state();
      await expect(solver.step(2 * job.timestepS)).rejects.toThrow("device reset in verification");
      expect(solver.state()).toEqual(before);
      await expect(solver.step(job.timestepS)).rejects.toThrow("device reset in verification");
    } finally { solver.dispose(); }
  });

  it("stops proposing updates when the active device signals a loss", async () => {
    let lose!: (info: { message: string }) => void;
    const device = { lost: new Promise<{ message: string }>(resolve => { lose = resolve; }) } as unknown as GPUDevice;
    const job = pairJob(9.81);
    const verifyStep = vi.fn();
    const solver = await solverFor(job, { device, initialization: "gravity", verifyStep });
    stub.propose = () => {
      lose({ message: "device reset while predicting" });
      return 0;
    };
    try {
      await expect(solver.step(2 * job.timestepS)).rejects.toThrow("device reset while predicting");
      expect(solver.state().frame).toBe(0);
      expect(stub.histories).toHaveLength(1);
      expect(verifyStep).not.toHaveBeenCalled();
    } finally { solver.dispose(); }
  });
});
