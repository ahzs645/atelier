// SPDX-License-Identifier: Apache-2.0
import { nedoWeightCount } from "./network-layout";
import { networkShader } from "./network-shader";

export interface NedoOptimizerHistory {
  readonly lastGradient: Float32Array;
  readonly lastUpdate: Float32Array;
  readonly logScale: Float32Array;
}

export interface NedoProposal {
  readonly update: Float32Array;
  readonly logScale: Float32Array;
  readonly maskedGradient: Float32Array;
}

export function initialNedoHistory(vertexCount: number): NedoOptimizerHistory {
  return {
    lastGradient: new Float32Array(vertexCount * 3),
    lastUpdate: new Float32Array(vertexCount * 3),
    logScale: new Float32Array(3).fill(Math.log(1e-4)),
  };
}

/** Carry forward the displacement that contact and controls actually accepted. */
export function acceptNedoProposal(
  proposal: NedoProposal, before: Float32Array, accepted: Float32Array,
): NedoOptimizerHistory {
  if (before.length !== accepted.length || before.length !== proposal.update.length) {
    throw new Error("NeDO history requires matching coordinate arrays.");
  }
  return {
    lastGradient: proposal.maskedGradient.slice(),
    lastUpdate: Float32Array.from(accepted, (value, index) => value - before[index]),
    logScale: proposal.logScale.slice(),
  };
}

export interface NedoOptimizer {
  predict(gradient: Float32Array, history: NedoOptimizerHistory, signal?: AbortSignal): Promise<NedoProposal>;
  dispose(): void;
}

export async function loadNedoWeights(signal?: AbortSignal): Promise<Float32Array<ArrayBuffer>> {
  const response = await fetch(new URL("../weights/nedo-fp32.bin", import.meta.url), { signal });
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

function graphFor(triangles: ArrayLike<number>, pinMask: ArrayLike<number>): Uint32Array {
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
  const packed = new Uint32Array(pointers.length + neighbors + count);
  packed.set(pointers);
  for (const [i, row] of rows.entries()) packed.set(row, pointers.length + pointers[i]);
  packed.set(Array.from(pinMask), pointers.length + neighbors);
  return packed;
}

export async function createNedoOptimizer(
  device: GPUDevice,
  weights: Float32Array,
  triangles: ArrayLike<number>,
  pinMask: ArrayLike<number>,
): Promise<NedoOptimizer> {
  validateWeights(weights);
  const count = pinMask.length;
  const pins = Uint8Array.from(pinMask);
  if (count < 3 || Array.from(pinMask).some(pin => pin !== 0 && pin !== 1)) throw new Error("Invalid NeDO pin mask.");
  if (count > device.limits.maxComputeWorkgroupsPerDimension) throw new Error("NeDO mesh exceeds the WebGPU dispatch limit.");
  const packedGraph = graphFor(triangles, pins);
  const coordinates = count * 3;
  const input = new Float32Array(coordinates * 3 + 3);
  const hiddenBytes = count * 96 * 2 * Float32Array.BYTES_PER_ELEMENT;
  const resultBytes = (coordinates + 3) * Float32Array.BYTES_PER_ELEMENT;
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
    const info = Uint32Array.of(count, 3 * (count - pins.reduce((sum, pin) => sum + pin, 0)), packedGraph.length - count, 0);
    const config = createBuffer(GPUBufferUsage.UNIFORM, info.byteLength, info);
    const weightBuffer = createBuffer(GPUBufferUsage.STORAGE, weights.byteLength, weights);
    const graphBuffer = createBuffer(GPUBufferUsage.STORAGE, packedGraph.byteLength, packedGraph);
    const inputBuffer = createBuffer(GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, input.byteLength);
    const hidden = createBuffer(GPUBufferUsage.STORAGE, hiddenBytes);
    const measures = createBuffer(GPUBufferUsage.STORAGE, 4);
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
        if ([gradient, history.lastGradient, history.lastUpdate].some(values =>
          values.length !== coordinates || !values.every(Number.isFinite)) ||
          history.logScale.length !== 3 || !history.logScale.every(Number.isFinite)) {
          throw new Error("Invalid NeDO gradient or optimizer history.");
        }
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
            pass.dispatchWorkgroups(index === 0 || index === 3 ? 1 : count);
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
