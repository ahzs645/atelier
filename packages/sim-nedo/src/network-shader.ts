// SPDX-License-Identifier: Apache-2.0
// FP32 port of the released NeDO LearnedOptimizer (see ../NOTICE).
import { networkWeightOffsets } from "./network-layout";

export const networkShader = /* wgsl */ `
${networkWeightOffsets}
const W = 96u;
const TINY = 1.1754943508222875e-38;
struct Parameters { count: u32, components: u32, pins: u32, padding: u32 };
@group(0) @binding(0) var<uniform> parameters: Parameters;
@group(0) @binding(1) var<storage, read> weights: array<f32>;
// CSR row pointers followed by adjacency and the pin mask, then for each component
// a pointer into the member list, that list, the component of every vertex, and the
// number of free coordinates in each component.
@group(0) @binding(2) var<storage, read> graph: array<u32>;
// xyz gradient, xyz previous gradient, xyz accepted update, three log scales per component.
@group(0) @binding(3) var<storage, read> observations: array<f32>;
// Encoder outputs (then final normalized outputs) followed by norm1 outputs.
@group(0) @binding(4) var<storage, read_write> hidden: array<f32>;
// Gradient RMS of each component.
@group(0) @binding(5) var<storage, read_write> measures: array<f32>;
// xyz update, followed by three log scales per component.
@group(0) @binding(6) var<storage, read_write> result: array<f32>;

var<workgroup> channels: array<f32, 96>;
var<workgroup> expanded: array<f32, 384>;
var<workgroup> shared_mean: f32;
var<workgroup> shared_scale: f32;

fn pinned(vertex: u32) -> bool {
  return graph[parameters.pins + vertex] != 0u;
}

fn member_pointer(component: u32) -> u32 {
  return graph[parameters.pins + parameters.count + component];
}

fn member(index: u32) -> u32 {
  return graph[parameters.pins + parameters.count + parameters.components + 1u + index];
}

fn component_of(vertex: u32) -> u32 {
  return graph[parameters.pins + 2u * parameters.count + parameters.components + 1u + vertex];
}

fn free_coordinates(component: u32) -> u32 {
  return graph[parameters.pins + 3u * parameters.count + parameters.components + 1u + component];
}

fn silu(x: f32) -> f32 {
  return x / (1.0 + exp(-x));
}

fn gelu(x: f32) -> f32 {
  // Abramowitz and Stegun 7.1.26. The error in erf is below 1.5e-7.
  let t = 1.0 / (1.0 + 0.3275911 * abs(x * 0.7071067811865476));
  let term = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741)
      * t - 0.284496736) * t + 0.254829592) * t;
  let erf = sign(x) * (1.0 - term * exp(-0.5 * x * x));
  return 0.5 * x * (1.0 + erf);
}

fn clip(x: f32) -> f32 {
  return 10.0 * tanh(clamp(x * 0.1, -16.0, 16.0));
}

fn dense(output: u32, weight_start: u32, bias_start: u32) -> f32 {
  var sum = weights[bias_start + output];
  let row = weight_start + output * W;
  for (var p = 0u; p < W; p += 1u) {
    sum += weights[row + p] * channels[p];
  }
  return sum;
}

// All lanes call this function together. Callers synchronize before overwriting channels.
fn layer_norm(lane: u32, weight_start: u32, bias_start: u32) -> f32 {
  if (lane == 0u) {
    var mean = 0.0;
    for (var p = 0u; p < W; p += 1u) { mean += channels[p]; }
    mean /= f32(W);
    var variance = 0.0;
    for (var p = 0u; p < W; p += 1u) {
      let distance = channels[p] - mean;
      variance += distance * distance;
    }
    shared_mean = mean;
    shared_scale = inverseSqrt(variance / f32(W) + 1e-5);
  }
  workgroupBarrier();
  return (channels[lane] - shared_mean) * shared_scale * weights[weight_start + lane] + weights[bias_start + lane];
}

// One workgroup per component.
@compute @workgroup_size(96)
fn gradient_rms(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let start = member_pointer(group.x) * 3u;
  let stop = member_pointer(group.x + 1u) * 3u;
  var peak = 0.0;
  for (var k = start + lane; k < stop; k += W) {
    let vertex = member(k / 3u);
    if (!pinned(vertex)) { peak = max(peak, abs(observations[vertex * 3u + k % 3u])); }
  }
  channels[lane] = peak;
  workgroupBarrier();
  if (lane == 0u) {
    for (var i = 1u; i < W; i += 1u) { peak = max(peak, channels[i]); }
    shared_scale = peak;
  }
  workgroupBarrier();
  let denominator = select(1.0, shared_scale, shared_scale > 0.0);
  var squares = 0.0;
  for (var k = start + lane; k < stop; k += W) {
    let vertex = member(k / 3u);
    if (!pinned(vertex)) {
      let normalized = observations[vertex * 3u + k % 3u] / denominator;
      squares += normalized * normalized;
    }
  }
  channels[lane] = squares;
  workgroupBarrier();
  if (lane == 0u) {
    for (var i = 1u; i < W; i += 1u) { squares += channels[i]; }
    let mean_square = squares / f32(max(1u, free_coordinates(group.x)));
    measures[group.x] = max(TINY, shared_scale * sqrt(max(TINY, mean_square)));
  }
}

@compute @workgroup_size(96)
fn encode(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let vertex = group.x;
  let component = component_of(vertex);
  let stride = parameters.count * 3u;
  var feature = array<f32, 9>();
  if (!pinned(vertex)) {
    for (var c = 0u; c < 3u; c += 1u) {
      let i = vertex * 3u + c;
      feature[c] = clip(observations[i] / measures[component]);
      feature[c + 3u] = clip(observations[i + stride] / measures[component]);
      let scale = max(TINY, exp(observations[(stride + component) * 3u + c]));
      feature[c + 6u] = clip(observations[i + stride * 2u] / scale);
    }
  }
  var value = weights[ENC_IN_B + lane];
  for (var i = 0u; i < 9u; i += 1u) {
    value += weights[ENC_IN_W + lane * 9u + i] * feature[i];
  }
  channels[lane] = silu(value);
  workgroupBarrier();
  let encoded = dense(lane, ENC_OUT_W, ENC_OUT_B);
  workgroupBarrier();
  let i = vertex * W + lane;
  hidden[i] = encoded;
  channels[lane] = encoded;
  workgroupBarrier();
  hidden[parameters.count * W + i] = layer_norm(lane, NORM1_W, NORM1_B);
}

@compute @workgroup_size(96)
fn graph_block(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let vertex = group.x;
  let i = vertex * W + lane;
  let start = graph[vertex];
  let stop = graph[vertex + 1u];
  var neighbor_sum = 0.0;
  for (var p = start; p < stop; p += 1u) {
    neighbor_sum += hidden[(parameters.count + graph[parameters.count + 1u + p]) * W + lane];
  }
  channels[lane] = neighbor_sum / f32(stop - start);
  workgroupBarrier();
  let residual = hidden[i] + dense(lane, PROJECTION_W, PROJECTION_B);
  workgroupBarrier();
  channels[lane] = residual;
  workgroupBarrier();
  let normalized = layer_norm(lane, NORM2_W, NORM2_B);
  workgroupBarrier();
  channels[lane] = normalized;
  workgroupBarrier();
  for (var p = lane; p < 384u; p += W) {
    expanded[p] = gelu(dense(p, MLP_IN_W, MLP_IN_B));
  }
  workgroupBarrier();
  var decoded = residual + weights[MLP_OUT_B + lane];
  for (var p = 0u; p < 384u; p += 1u) {
    decoded += weights[MLP_OUT_W + lane * 384u + p] * expanded[p];
  }
  channels[lane] = decoded;
  workgroupBarrier();
  let out = layer_norm(lane, OUT_NORM_W, OUT_NORM_B);
  hidden[i] = out;
  workgroupBarrier();
  channels[lane] = out;
  workgroupBarrier();
  let direction = silu(dense(lane, DIR_IN_W, DIR_IN_B));
  workgroupBarrier();
  channels[lane] = direction;
  workgroupBarrier();
  if (lane < 3u) {
    result[vertex * 3u + lane] = tanh(dense(lane, DIR_OUT_W, DIR_OUT_B));
  }
}

// One workgroup per component.
@compute @workgroup_size(96)
fn step_scale(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let start = member_pointer(group.x);
  let stop = member_pointer(group.x + 1u);
  var pooled = 0.0;
  for (var m = start; m < stop; m += 1u) {
    pooled += hidden[member(m) * W + lane];
  }
  channels[lane] = pooled / f32(stop - start);
  workgroupBarrier();
  let activation = silu(dense(lane, SCALE_IN_W, SCALE_IN_B));
  workgroupBarrier();
  channels[lane] = activation;
  workgroupBarrier();
  if (lane < 3u) {
    let index = parameters.count * 3u;
    let controller = 2.0 * tanh(dense(lane, SCALE_OUT_W, SCALE_OUT_B) * 0.5) - 1.0;
    let log_scale = max(observations[(index + group.x) * 3u + lane] + controller, -20.0);
    result[index + group.x * 3u + lane] = log_scale;
    expanded[lane] = exp(log_scale);
  }
  workgroupBarrier();
  for (var k = start * 3u + lane; k < stop * 3u; k += W) {
    result[member(k / 3u) * 3u + k % 3u] *= expanded[k % 3u];
  }
}
`;
