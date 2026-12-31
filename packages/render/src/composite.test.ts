import { describe, expect, it } from 'vitest';
import { compositeStudio } from './composite';

function pixels(...rgba: number[]): ImageData {
  return { width: rgba.length / 4, height: 1, data: new Uint8ClampedArray(rgba), colorSpace: 'srgb' } as ImageData;
}

describe('straight-alpha studio output', () => {
  it('sets an exact floorless color without changing opaque ink', () => {
    const source = pixels(0, 0, 0, 0, 20, 40, 60, 255, 0, 0, 0, 128);
    expect([...compositeStudio(source, undefined, [255, 200, 100]).data])
      .toEqual([255, 200, 100, 255, 20, 40, 60, 255, 127, 100, 50, 255]);
  });

  it('composites floor shadow behind translucent pixels without double darkening', () => {
    const original = () => pixels(200, 100, 50, 128, 0, 0, 0, 0);
    const mask = pixels(0, 0, 0, 128, 0, 0, 0, 64);
    const transparent = compositeStudio(original(), mask);
    expect([...transparent.data]).toEqual([134, 67, 33, 192, 0, 0, 0, 64]);
    const white = [255, 255, 255] as const;
    const matted = compositeStudio(original(), mask, white);
    const layered = compositeStudio(transparent, undefined, white);
    layered.data.forEach((v, i) => expect(Math.abs(v - matted.data[i])).toBeLessThanOrEqual(1));
    expect([...matted.data.slice(4)]).toEqual([191, 191, 191, 255]);
  });

  it('rejects a stale shadow pass after a resize', () => {
    expect(() => compositeStudio(pixels(0, 0, 0, 0), pixels())).toThrow(/dimensions/);
  });
});
