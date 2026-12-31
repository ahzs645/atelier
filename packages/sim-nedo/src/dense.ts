// SPDX-License-Identifier: Apache-2.0
import { denseBytes } from "./dense-bytes";
import { layers, type Parameters } from "./network-layout";

type Product = (layer: Parameters, x: Float32Array, y: Float32Array, skip?: Float32Array) => void;
let compiled: WebAssembly.Module | undefined;

function simd() {
  if (typeof WebAssembly === "undefined") return;
  try {
    compiled ??= new WebAssembly.Module(denseBytes);
    return new WebAssembly.Instance(compiled).exports as {
      memory: WebAssembly.Memory;
      dense(weights: number, input: number, output: number, columns: number, rows: number): void;
    };
  } catch {
    // SIMD can be absent or the page can disallow compiling WebAssembly.
    return;
  }
}

/** One scratch region per optimizer. The small three-axis heads stay scalar.
 * No shared memory, threads or cross-origin isolation are required. */
export function createDenseProduct(weights: Float32Array): Product {
  const f = Math.fround;
  const scalar: Product = (layer, x, y, skip) => {
    let at = layer.weight;
    for (let i = 0; i < y.length; ++i) {
      let sum = weights[layer.bias + i];
      if (skip) sum = f(sum + skip[i]);
      for (let j = 0; j < x.length; ++j) sum = f(sum + f(x[j] * weights[at++]));
      y[i] = sum;
    }
  };
  const kernel = simd();
  if (!kernel) return scalar;
  const data = new Float32Array(kernel.memory.buffer);
  const xOffset = weights.length, yOffset = xOffset + 384;
  if (yOffset + 384 > data.length) return scalar;

  // Transpose blocks of 16 rows once. Every column can then multiply a
  // broadcast input by four contiguous vectors in original summation order.
  const prepared = new Map<Parameters, { bias: Float32Array; result: Float32Array; columns: number }>();
  for (const layer of [layers.ENC_IN, layers.ENC_OUT, layers.PROJECTION, layers.MLP_IN,
    layers.MLP_OUT, layers.DIR_IN, layers.SCALE_IN]) {
    const rows = layer === layers.MLP_IN ? 384 : 96;
    const columns = (layer.bias - layer.weight) / rows;
    let at = layer.weight;
    for (let block = 0; block < rows; block += 16) {
      for (let j = 0; j < columns; ++j) {
        for (let i = 0; i < 16; ++i) data[at++] = weights[layer.weight + (block + i) * columns + j];
      }
    }
    prepared.set(layer, {
      bias: weights.subarray(layer.bias, layer.bias + rows),
      result: data.subarray(yOffset, yOffset + rows),
      columns,
    });
  }
  return (layer, x, y, skip) => {
    const item = prepared.get(layer);
    if (!item) return scalar(layer, x, y, skip);
    const { bias, result, columns } = item;
    if (x.length !== columns || y.length !== result.length) throw new Error("NeDO layer dimensions do not match.");
    data.set(x, xOffset);
    if (skip) for (let i = 0; i < y.length; i++) result[i] = bias[i] + skip[i];
    else result.set(bias);
    kernel.dense(layer.weight * 4, xOffset * 4, yOffset * 4, columns, y.length);
    y.set(result);
  };
}
