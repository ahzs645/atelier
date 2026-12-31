// The released model has a single width-96 graph block. Matrix rows follow
// PyTorch's [output, input] order; layer norm stores a scale then bias.
const PARAMETER_LAYOUT = [
  ["ENC_IN", 96 * 9, 96],
  ["ENC_OUT", 96 * 96, 96],
  ["NORM1", 96, 96],
  ["PROJECTION", 96 * 96, 96],
  ["NORM2", 96, 96],
  ["MLP_IN", 384 * 96, 384],
  ["MLP_OUT", 96 * 384, 96],
  ["OUT_NORM", 96, 96],
  ["DIR_IN", 96 * 96, 96],
  ["DIR_OUT", 3 * 96, 3],
  ["SCALE_IN", 96 * 96, 96],
  ["SCALE_OUT", 3 * 96, 3],
] as const;

type Layer = typeof PARAMETER_LAYOUT[number][0];
export type Parameters = { weight: number; bias: number };
export const layers = {} as Record<Layer, Parameters>;
let offset = 0;
export const networkWeightOffsets = PARAMETER_LAYOUT.map(([name, weights, biases]) => {
  layers[name] = { weight: offset, bias: offset + weights };
  const declarations = `const ${name}_W = ${offset}u; const ${name}_B = ${offset + weights}u;`;
  offset += weights + biases;
  return declarations;
}).join("\n");

export const nedoWeightCount = offset;
