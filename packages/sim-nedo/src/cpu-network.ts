// SPDX-License-Identifier: Apache-2.0
// CPU execution of the same released width-96 block as network-shader.ts.
// Both paths use the same packed graph, parameter offsets, weights and history.
import { createDenseProduct } from "./dense";
import { layers, type Parameters } from "./network-layout";
import { prepareNedoGraph, validateNedoHistory, type NedoOptimizer } from "./network";

const W = 96;
const TINY = 1.1754943508222875e-38;
const f = Math.fround;
const silu = (x: number) => x / (1 + Math.exp(-x));
const clip = (x: number) => 10 * Math.tanh(Math.max(-16, Math.min(16, x * .1)));

function gelu(x: number) {
  const t = 1 / (1 + .3275911 * Math.abs(x * Math.SQRT1_2));
  const term = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - .284496736) * t + .254829592) * t;
  const erf = Math.sign(x) * (1 - term * Math.exp(-.5 * x * x));
  return .5 * x * (1 + erf);
}

/** Allow a dedicated worker to service cancellation between batches. */
async function yieldToHost() {
  const scheduler = (globalThis as { scheduler?: { yield?(): Promise<void> } }).scheduler;
  if (scheduler?.yield) await scheduler.yield();
  else await new Promise<void>(resolve => setTimeout(resolve, 0));
}

export function createNedoCpuOptimizer(
  parameters: Float32Array,
  triangles: ArrayLike<number>,
  pinMask: ArrayLike<number>,
  components: ArrayLike<number> = new Uint32Array(pinMask.length),
): NedoOptimizer {
  const { count, componentCount, packed: graph, pins, pinOffset } = prepareNedoGraph(parameters, triangles, pinMask, components);
  const weights = parameters.slice();
  const memberOffsets = graph.subarray(pinOffset + count, pinOffset + count + componentCount + 1);
  const members = graph.subarray(pinOffset + count + componentCount + 1, pinOffset + 2 * count + componentCount + 1);
  const labels = graph.subarray(pinOffset + 2 * count + componentCount + 1, pinOffset + 3 * count + componentCount + 1);
  const neighbors = graph.subarray(count + 1, pinOffset);
  const free = graph.subarray(pinOffset + 3 * count + componentCount + 1);
  const encoded = new Float32Array(count * W);
  const norm1 = new Float32Array(count * W);
  const measures = new Float32Array(componentCount);
  const features = new Float32Array(9);
  const channels = new Float32Array(W);
  const residual = new Float32Array(W);
  const expanded = new Float32Array(W * 4);
  const output = new Float32Array(W);
  const triple = new Float32Array(3);

  const dense = createDenseProduct(weights);

  function normalize(layer: Parameters, x: Float32Array, y: Float32Array, offset: number) {
    let mean = 0, variance = 0;
    for (let i = 0; i < W; ++i) mean = f(mean + x[i]);
    mean = f(mean / W);
    for (let i = 0; i < W; ++i) {
      const delta = f(x[i] - mean);
      variance = f(variance + f(delta * delta));
    }
    const scale = f(1 / Math.sqrt(variance / W + 1e-5));
    for (let i = 0; i < W; ++i) {
      y[offset + i] = f(f(f(x[i] - mean) * scale) * weights[layer.weight + i]) + weights[layer.bias + i];
    }
  }

  function magnitude(gradient: Float32Array, group: number) {
    const start = memberOffsets[group], end = memberOffsets[group + 1];
    let peak = 0, squares = 0;
    for (let i = start; i < end; ++i) {
      const v = members[i];
      if (!pins[v]) for (let j = 0; j < 3; ++j) peak = Math.max(peak, Math.abs(gradient[v * 3 + j]));
    }
    if (!peak) return TINY;
    for (let i = start; i < end; ++i) {
      const v = members[i];
      if (pins[v]) continue;
      for (let j = 0; j < 3; ++j) {
        const value = gradient[v * 3 + j] / peak;
        squares += value * value;
      }
    }
    return Math.max(TINY, peak * Math.sqrt(squares / Math.max(1, free[group])));
  }

  let busy = false, disposed = false;
  let nextYield = performance.now() + 12;
  async function pause(signal?: AbortSignal) {
    await yieldToHost();
    signal?.throwIfAborted();
    if (disposed) throw new Error("The NeDO optimizer was disposed.");
    nextYield = performance.now() + 12;
  }

  return {
    async predict(gradient, history, signal) {
      signal?.throwIfAborted();
      if (disposed || busy) throw new Error("The NeDO optimizer is disposed or busy.");
      validateNedoHistory(gradient, history, count * 3, componentCount);
      busy = true;
      try {
        const update = new Float32Array(count * 3);
        const maskedGradient = new Float32Array(count * 3);
        const logScale = new Float32Array(3 * componentCount);
        for (let c = 0; c < componentCount; ++c) measures[c] = magnitude(gradient, c);

        for (let v = 0; v < count; ++v) {
          if ((v & 31) === 0 && performance.now() >= nextYield) await pause(signal);
          const c = labels[v];
          if (pins[v]) features.fill(0);
          else for (let axis = 0; axis < 3; ++axis) {
            const i = v * 3 + axis;
            maskedGradient[i] = gradient[i];
            features[axis] = clip(gradient[i] / measures[c]);
            features[axis + 3] = clip(history.lastGradient[i] / measures[c]);
            const scale = Math.max(TINY, Math.exp(history.logScale[c * 3 + axis]));
            features[axis + 6] = clip(history.lastUpdate[i] / scale);
          }
          dense(layers.ENC_IN, features, channels);
          for (let i = 0; i < W; ++i) channels[i] = silu(channels[i]);
          dense(layers.ENC_OUT, channels, output);
          encoded.set(output, v * W);
          normalize(layers.NORM1, output, norm1, v * W);
        }

        for (let v = 0; v < count; ++v) {
          if ((v & 31) === 0 && performance.now() >= nextYield) await pause(signal);
          const start = graph[v], end = graph[v + 1];
          channels.fill(0);
          for (let k = start; k < end; ++k) {
            const row = neighbors[k] * W;
            for (let i = 0; i < W; ++i) channels[i] += norm1[row + i];
          }
          for (let i = 0; i < W; ++i) channels[i] /= end - start;
          dense(layers.PROJECTION, channels, residual);
          for (let i = 0; i < W; ++i) residual[i] += encoded[v * W + i];
          normalize(layers.NORM2, residual, channels, 0);
          dense(layers.MLP_IN, channels, expanded);
          for (let i = 0; i < expanded.length; ++i) expanded[i] = gelu(expanded[i]);
          dense(layers.MLP_OUT, expanded, channels, residual);
          normalize(layers.OUT_NORM, channels, output, 0);
          encoded.set(output, v * W);
          dense(layers.DIR_IN, output, channels);
          for (let i = 0; i < W; ++i) channels[i] = silu(channels[i]);
          dense(layers.DIR_OUT, channels, triple);
          for (let i = 0; i < 3; ++i) update[v * 3 + i] = Math.tanh(triple[i]);
        }

        for (let c = 0; c < componentCount; ++c) {
          if ((c & 31) === 0 && performance.now() >= nextYield) await pause(signal);
          const start = memberOffsets[c], end = memberOffsets[c + 1];
          channels.fill(0);
          for (let m = start; m < end; ++m) {
            const row = members[m] * W;
            for (let i = 0; i < W; ++i) channels[i] += encoded[row + i];
          }
          for (let i = 0; i < W; ++i) channels[i] /= end - start;
          dense(layers.SCALE_IN, channels, output);
          for (let i = 0; i < W; ++i) output[i] = silu(output[i]);
          dense(layers.SCALE_OUT, output, triple);
          for (let axis = 0; axis < 3; ++axis) {
            const scaleIndex = c * 3 + axis;
            const delta = 2 * Math.tanh(triple[axis] * .5) - 1;
            logScale[scaleIndex] = Math.max(-20, history.logScale[scaleIndex] + delta);
            const scale = f(Math.exp(logScale[scaleIndex]));
            for (let m = start; m < end; ++m) update[members[m] * 3 + axis] *= scale;
          }
        }
        if (!update.every(Number.isFinite) || !logScale.every(Number.isFinite)) throw new Error("NeDO produced a non-finite update.");
        return { update, logScale, maskedGradient };
      } finally {
        busy = false;
      }
    },
    dispose() { disposed = true; },
  };
}
