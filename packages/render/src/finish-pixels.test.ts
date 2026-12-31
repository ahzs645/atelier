import { describe, expect, it } from 'vitest';
import { bakeFinishPixels, type FinishInput, type FinishLayer } from './finish-pixels';

const ink = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 0]);
const foil: FinishLayer = { type: 'foil', area: 'dark', strength: 1, tint: '#c49958' };
const uv: FinishLayer = { type: 'spot-uv', area: 'print', strength: 1 };
const soft: FinishLayer = { type: 'soft-touch', area: 'print', strength: 1 };
const bake = (...layers: FinishInput['layers']) => bakeFinishPixels({ width: 3, height: 1, ink, layers });

describe('print finishes', () => {
  it('tints only ink selected by the mask, keeping source data and transparency intact', () => {
    const original = ink.slice();
    const { surface, color, sheen, normal } = bake(foil);
    expect([...surface]).toEqual([0, 53, 255, 255, 0, 230, 0, 255, 0, 230, 0, 255]);
    expect([...color!]).toEqual([196, 153, 88, 255, 255, 255, 255, 255, 0, 0, 0, 0]);
    expect(sheen).toBeUndefined();
    expect(normal).toBeUndefined();
    expect(ink).toEqual(original);
  });

  it('obeys layer order and skips disabled layers', () => {
    expect([...bake(foil, uv).surface.slice(0, 3)]).toEqual([255, 32, 255]);
    expect([...bake(uv, foil).surface.slice(0, 3)]).toEqual([0, 53, 255]);
    const satin = bake(foil, uv, soft, { ...foil, enabled: false });
    expect([...satin.surface.slice(0, 3)]).toEqual([0, 250, 0]);
    expect(satin.sheen![0]).toBe(255);
    expect(bake(soft, uv).sheen![0]).toBe(0);
  });

  it('applies strength, mask alpha and inversion to the selected channel', () => {
    const mask = new Uint8ClampedArray([255, 255, 255, 128, 0, 0, 0, 255, 0, 0, 0, 255]);
    const effect = { ...uv, mask, area: 'mask' as const, strength: .5 };
    const normal = bake(effect);
    const inverted = bake({ ...effect, inverted: true });
    expect([normal.surface[0], normal.surface[4], normal.surface[8]]).toEqual([64, 0, 0]);
    expect([inverted.surface[0], inverted.surface[4], inverted.surface[8]]).toEqual([64, 128, 0]);
  });

  it('reverses the bevel for debossing and combines equal opposite relief to neutral', () => {
    const raise: FinishLayer = { type: 'emboss', area: 'light', strength: 1 };
    const lower: FinishLayer = { ...raise, type: 'deboss' };
    expect(bake(raise).normal![0]).toBeLessThan(128);
    expect(bake(lower).normal![0]).toBeGreaterThan(128);
    expect([...bake(raise, lower).normal!.slice(0, 4)]).toEqual([128, 128, 255, 255]);
  });

  it('rejects invalid artwork, mask dimensions and strengths before baking', () => {
    expect(() => bakeFinishPixels({ width: 3, height: 2, ink, layers: [] })).toThrow(/dimensions/);
    expect(() => bake({ ...foil, area: 'mask', mask: ink.slice(4) })).toThrow(/mask/);
    for (const strength of [-1, 1.1, NaN, Infinity]) expect(() => bake({ ...foil, strength })).toThrow(/strength/);
  });
});
