// SPDX-License-Identifier: Apache-2.0
import { nedoWeightCount } from "./network-layout";
import { networkShader } from "./network-shader";

export interface NedoOptimizerHistory {
  readonly lastGradient: Float32Array;
  readonly lastUpdate: Float32Array;
  /** Three axis values for each component that keeps its own step scale. */
  readonly logScale: Float32Array;
}

export interface NedoProposal {
  readonly update: Float32Array;
  readonly logScale: Float32Array;
  readonly maskedGradient: Float32Array;
}

export function initialNedoHistory(vertexCount: number, components = 1): NedoOptimizerHistory {
  return {
    lastGradient: new Float32Array(vertexCount * 3),
    lastUpdate: new Float32Array(vertexCount * 3),
    logScale: new Float32Array(3 * components).fill(Math.log(1e-4)),
  };
}

/**
 * Carry forward the displacement that contact and controls actually accepted.
 * `maxLogScale` keeps the remembered step scale within what contact can ever accept.
 * Without it a blocked surface keeps asking for larger steps.
 */
export function acceptNedoProposal(
  proposal: NedoProposal, before: Float32Array, accepted: Float32Array, maxLogScale = Infinity,
): NedoOptimizerHistory {
  if (before.length !== accepted.length || before.length !== proposal.update.length) {
    throw new Error("NeDO history requires matching coordinate arrays.");
  }
  return {
    lastGradient: proposal.maskedGradient.slice(),
    lastUpdate: Float32Array.from(accepted, (value, index) => value - before[index]),
    logScale: proposal.logScale.map(value => Math.min(value, maxLogScale)),
  };
}

export interface NedoOptimizer {
  predict(gradient: Float32Array, history: NedoOptimizerHistory, signal?: AbortSignal): Promise<NedoProposal>;
  dispose(): void;
}

/** Release dates of the packed checkpoints. */
export type NedoCheckpoint = "2026-12-05" | "2026-12-08";

export async function loadNedoWeights(
  signal?: AbortSignal, checkpoint: NedoCheckpoint = "2026-12-05",
): Promise<Float32Array<ArrayBuffer>> {
  // Bundlers find these files only when each URL is written out.
  const url = checkpoint === "2026-12-08" ? new URL("../weights/nedo-2026-12-08-fp32.bin", import.meta.url) :
    new URL("../weights/nedo-fp32.bin", import.meta.url);
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`NeDO weights could not be loaded (HTTP ${response.status}).`);
  const weights = new Float32Array(await response.arrayBuffer());
  validateWeights(weights);
  return weights;
}

function validateWeights(weights: Float32Array): void {
  if (weights.length !== nedoWeightCount || !weights.every(Number.isFinite)) {
    throw new Error("NeDO weights must contain the released width-96 FP32 parameters.");
  }
}

function graphFor(triangles: ArrayLike<number>, pinMask: ArrayLike<number>, components: ArrayLike<number>, componentCount: number) {
  const count = pinMask.length;
  if (triangles.length < 3 || triangles.length % 3 !== 0) throw new Error("NeDO needs triangle faces.");
  const valid = (i: number) => Number.isInteger(i) && i >= 0 && i < count;
  const edges = new Map<number, Set<number>>();
  const edge = (x: number, y: number) => {
    const a = Math.min(x, y), b = Math.max(x, y);
    let row = edges.get(a);
    if (!row) edges.set(a, row = new Set());
    row.add(b);
  };
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i], b = triangles[i + 1], c = triangles[i + 2];
    if (![a, b, c].every(valid) || a === b || a === c || b === c) throw new Error("Invalid NeDO graph face.");
    edge(a, b); edge(b, c); edge(c, a);
  }
  const rows = Array.from({ length: count }, () => [] as number[]);
  const ordered = [...edges].sort(([a], [b]) => a - b)
    .flatMap(([a, related]) => [...related].sort((b, c) => b - c).map(b => [a, b] as const));
  for (const [a, b] of ordered) rows[b].push(a);
  for (const [a, b] of ordered) rows[a].push(b);
  const pointers = [0];
  let neighbors = 0;
  for (const [i, row] of rows.entries()) {
    row.push(i);
    neighbors += row.length;
    pointers.push(neighbors);
  }
  const members = Array.from({ length: componentCount }, () => [] as number[]);
  for (let i = 0; i < count; i++) members[components[i]].push(i);
  const memberPointers = [0];
  for (const ids of members) memberPointers.push(memberPointers.at(-1)! + ids.length);
  const sections = [pointers, ...rows, Array.from(pinMask), memberPointers, ...members, Array.from(components),
    members.map(ids => 3 * ids.filter(id => !pinMask[id]).length)];
  const packed = new Uint32Array(sections.reduce((sum, section) => sum + section.length, 0));
  let at = 0;
  for (const section of sections) {
    packed.set(section, at);
    at += section.length;
  }
  return { packed, pins: pointers.length + neighbors };
}

/** Share validation and the exact neighbor order between implementations. */
export function prepareNedoGraph(
  weights: Float32Array, triangles: ArrayLike<number>, pinMask: ArrayLike<number>, components: ArrayLike<number>,
) {
  validateWeights(weights);
  const count = pinMask.length;
  if (count < 3 || Array.from(pinMask).some(pin => pin !== 0 && pin !== 1)) throw new Error("Invalid NeDO pin mask.");
  const labels = new Set(Array.from(components));
  if (components.length !== count || ![...labels].every(label => Number.isInteger(label) && label >= 0 && label < labels.size)) {
    throw new Error("NeDO component labels must cover every vertex and count from zero.");
  }
  const pins = Uint8Array.from(pinMask);
  const { packed, pins: pinOffset } = graphFor(triangles, pins, components, labels.size);
  return { packed, pinOffset, pins, count, componentCount: labels.size };
}

export function validateNedoHistory(
  gradient: Float32Array, history: NedoOptimizerHistory, coordinates: number, components: number,
) {
  if ([gradient, history.lastGradient, history.lastUpdate].some(values =>
    values.length !== coordinates || !values.every(Number.isFinite)) ||
    history.logScale.length !== 3 * components || !history.logScale.every(Number.isFinite)) {
    throw new Error("Invalid NeDO gradient or optimizer history.");
  }
}

/**
 * `components` labels every vertex, counting from zero, with the part of the mesh
 * whose gradient size and step scale it shares. By default the whole mesh shares one.
 */
export async function createNedoOptimizer(
  device: GPUDevice,
  weights: Float32Array,
  triangles: ArrayLike<number>,
  pinMask: ArrayLike<number>,
  components: ArrayLike<number> = new Uint32Array(pinMask.length),
): Promise<NedoOptimizer> {
  if (pinMask.length > device.limits.maxComputeWorkgroupsPerDimension) throw new Error("NeDO mesh exceeds the WebGPU dispatch limit.");
  const { count, pins, componentCount, packed: packedGraph, pinOffset } = prepareNedoGraph(weights, triangles, pinMask, components);
  const coordinates = count * 3;
  const input = new Float32Array(coordinates * 3 + 3 * componentCount);
  const hiddenBytes = count * 96 * 2 * Float32Array.BYTES_PER_ELEMENT;
  const resultBytes = (coordinates + 3 * componentCount) * Float32Array.BYTES_PER_ELEMENT;
  if (Math.max(weights.byteLength, packedGraph.byteLength, input.byteLength, hiddenBytes, resultBytes) >
      Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)) {
    throw new Error("NeDO mesh exceeds the WebGPU storage buffer limit.");
  }
  const module = device.createShaderModule({ label: "NeDO FP32 optimizer", code: networkShader });
  const shader = await module.getCompilationInfo();
  const errors = shader.messages.filter(message => message.type === "error");
  if (errors.length) throw new Error(errors.map(message => `${message.lineNum}: ${message.message}`).join("\n"));
  const layout = device.createBindGroupLayout({
    entries: (["uniform", "read-only-storage", "read-only-storage", "read-only-storage",
      "storage", "storage", "storage"] as const).map((type, binding) => ({
      binding, visibility: GPUShaderStage.COMPUTE, buffer: { type },
    })),
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const pipelines = await Promise.all(["gradient_rms", "encode", "graph_block", "step_scale"].map(entryPoint =>
    device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint } })));
  const buffers: GPUBuffer[] = [];
  const createBuffer = (usage: GPUBufferUsageFlags, size: number, data?: ArrayBufferView) => {
    const buffer = device.createBuffer({ size, usage, mappedAtCreation: data !== undefined });
    buffers.push(buffer);
    if (data) {
      new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      buffer.unmap();
    }
    return buffer;
  };
  try {
    const info = Uint32Array.of(count, componentCount, pinOffset, 0);
    const config = createBuffer(GPUBufferUsage.UNIFORM, info.byteLength, info);
    const weightBuffer = createBuffer(GPUBufferUsage.STORAGE, weights.byteLength, weights);
    const graphBuffer = createBuffer(GPUBufferUsage.STORAGE, packedGraph.byteLength, packedGraph);
    const inputBuffer = createBuffer(GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, input.byteLength);
    const hidden = createBuffer(GPUBufferUsage.STORAGE, hiddenBytes);
    const measures = createBuffer(GPUBufferUsage.STORAGE, componentCount * Float32Array.BYTES_PER_ELEMENT);
    const outputBuffer = createBuffer(GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, resultBytes);
    const readback = createBuffer(GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, resultBytes);
    const group = device.createBindGroup({
      layout, entries: [config, weightBuffer, graphBuffer, inputBuffer, hidden, measures, outputBuffer]
        .map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    let disposed = false;
    let busy = false;
    return {
      async predict(gradient, history, signal) {
        signal?.throwIfAborted();
        if (disposed || busy) throw new Error("The NeDO optimizer is disposed or busy.");
        validateNedoHistory(gradient, history, coordinates, componentCount);
        busy = true;
        try {
          input.set(gradient);
          input.set(history.lastGradient, coordinates);
          input.set(history.lastUpdate, 2 * coordinates);
          input.set(history.logScale, 3 * coordinates);
          device.queue.writeBuffer(inputBuffer, 0, input);
          const encoder = device.createCommandEncoder({ label: "NeDO update" });
          const pass = encoder.beginComputePass();
          pass.setBindGroup(0, group);
          for (const [index, pipeline] of pipelines.entries()) {
            pass.setPipeline(pipeline);
            pass.dispatchWorkgroups(index === 0 || index === 3 ? componentCount : count);
          }
          pass.end();
          encoder.copyBufferToBuffer(outputBuffer, 0, readback, 0, resultBytes);
          device.queue.submit([encoder.finish()]);
          await readback.mapAsync(GPUMapMode.READ);
          signal?.throwIfAborted();
          if (disposed) throw new Error("The NeDO optimizer was disposed.");
          const output = new Float32Array(readback.getMappedRange());
          if (!output.every(Number.isFinite)) throw new Error("NeDO produced a non-finite update.");
          return {
            update: output.slice(0, coordinates), logScale: output.slice(coordinates),
            maskedGradient: Float32Array.from(gradient, (value, index) => pins[Math.floor(index / 3)] ? 0 : value),
          };
        } finally {
          if (readback.mapState === "mapped") readback.unmap();
          busy = false;
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        buffers.forEach(buffer => buffer.destroy());
      },
    };
  } catch (error) {
    buffers.forEach(buffer => buffer.destroy());
    throw error;
  }
}
