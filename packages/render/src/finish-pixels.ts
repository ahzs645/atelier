export type FinishType = 'foil' | 'spot-uv' | 'soft-touch' | 'emboss' | 'deboss';
export type FinishArea = 'print' | 'dark' | 'light' | 'mask';

/** Layers are evaluated from the bottom of the stack to the top. White
 * selects a finish, black or transparent preserves the previous layer. */
export interface FinishLayer {
  type: FinishType;
  area: FinishArea;
  strength: number;
  /** Optional sRGB foil tint. Without one the metallic layer retains the ink color. */
  tint?: string;
  inverted?: boolean;
  enabled?: boolean;
}

export interface FinishInput {
  width: number;
  height: number;
  ink: Uint8ClampedArray;
  layers: (FinishLayer & { mask?: Uint8ClampedArray })[];
}

export interface FinishPixels {
  width: number;
  height: number;
  /** Red = clearcoat, green = roughness, blue = metalness. */
  surface: Uint8ClampedArray<ArrayBuffer>;
  normal?: Uint8ClampedArray<ArrayBuffer>;
  color?: Uint8ClampedArray<ArrayBuffer>;
  sheen?: Uint8ClampedArray<ArrayBuffer>;
}

function shade(pixels: Uint8ClampedArray, i: number): number {
  return (.2126 * pixels[i] + .7152 * pixels[i + 1] + .0722 * pixels[i + 2]) / 255;
}

/** Central differences across a softly bevelled edge. Transparent texels
 * participate in the height gradient but never become opaque pigment. */
function normalPixels(field: Float32Array, width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  const radius = Math.max(1, Math.round(Math.max(width, height) / 600));
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const index = y * width + x;
      let u = 0, v = 0;
      for (let r = 1; r <= radius; ++r) {
        u += field[y * width + Math.max(0, x - r)] - field[y * width + Math.min(width - 1, x + r)];
        v += field[Math.min(height - 1, y + r) * width + x] - field[Math.max(0, y - r) * width + x];
      }
      u *= 2 / radius;
      v *= 2 / radius;
      const scale = 127.5 / Math.hypot(u, v, 1);
      data[index * 4] = 127.5 + scale * u;
      data[index * 4 + 1] = 127.5 + scale * v;
      data[index * 4 + 2] = 127.5 + scale;
      data[index * 4 + 3] = 255;
    }
  }
  return data;
}

/** Pure pixel operation. No canvas, Three.js or document state is needed. */
export function bakeFinishPixels({ width, height, ink, layers }: FinishInput): FinishPixels {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
      || width * height * 4 !== ink.length) throw new RangeError('Invalid artwork dimensions.');
  const surface = new Uint8ClampedArray(ink.length);
  for (let i = 0; i < ink.length; i += 4) {
    surface[i + 1] = 230;
    surface[i + 3] = 255;
  }
  let field: Float32Array | undefined;
  let color: FinishPixels['color'];
  let sheen: FinishPixels['sheen'];
  for (const { type, tint, strength, area, mask, inverted, enabled } of layers) {
    if (enabled === false || strength === 0) continue;
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) throw new RangeError('Finish strength must be between zero and one.');
    if (area === 'mask' && mask?.length !== ink.length) throw new RangeError('The finish needs a matching mask.');
    const tintRgb = type === 'foil' && tint && /^#[0-9a-f]{6}$/i.test(tint)
      ? Number.parseInt(tint.slice(1), 16) : null;
    if (tintRgb !== null) color ??= ink.slice();
    if (type === 'emboss' || type === 'deboss') field ??= new Float32Array(width * height);
    if (type === 'soft-touch') sheen ??= new Uint8ClampedArray(ink.length);
    for (let i = 0; i < ink.length; i += 4) {
      let amount = 1;
      if (area === 'mask' && mask) amount = shade(mask, i) * mask[i + 3] / 255;
      if (area === 'dark') amount = 1 - shade(ink, i);
      if (area === 'light') amount = shade(ink, i);
      const t = strength * (inverted ? 1 - amount : amount) * ink[i + 3] / 255;
      if (!t) continue;
      const keep = 1 - t;
      if (type === 'foil') {
        surface[i] *= keep;
        surface[i + 1] = surface[i + 1] * keep + 53 * t;
        surface[i + 2] = surface[i + 2] * keep + 255 * t;
        if (color && tintRgb !== null) {
          color[i] = color[i] * keep + (tintRgb >> 16) * t;
          color[i + 1] = color[i + 1] * keep + ((tintRgb >> 8) & 255) * t;
          color[i + 2] = color[i + 2] * keep + (tintRgb & 255) * t;
        }
      } else if (type === 'spot-uv') {
        surface[i] = surface[i] * keep + 255 * t;
        surface[i + 1] = surface[i + 1] * keep + 32 * t;
      } else if (type === 'soft-touch') {
        surface[i] *= keep;
        surface[i + 1] = surface[i + 1] * keep + 250 * t;
        surface[i + 2] *= keep;
      } else if (field) {
        field[i / 4] += Math.fround(type === 'deboss' ? -t : t);
        continue;
      }
      if (sheen) {
        const value = sheen[i] * keep + (type === 'soft-touch' ? 255 * t : 0);
        sheen[i] = sheen[i + 1] = sheen[i + 2] = value;
        sheen[i + 3] = 255;
      }
    }
  }
  return { width, height, surface, color, sheen, normal: field && normalPixels(field, width, height) };
}
