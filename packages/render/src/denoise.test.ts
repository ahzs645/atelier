import { describe, expect, it } from 'vitest';
import { denoiseAxis, denoiseImage } from './denoise';

describe('denoising large stills', () => {
  it('avoids redundant full-size square tiles for the default studio output', () => {
    expect(denoiseAxis(1200)).toEqual([
      { origin: 0, size: 664, start: 0, used: 600 },
      { origin: 536, size: 664, start: 600, used: 600 },
    ]);
    expect(denoiseAxis(900)).toEqual([{ origin: 0, size: 900, start: 0, used: 900 }]);
  });

  it('covers every pixel exactly once within the cap and keeps 64 px of context at interior seams', () => {
    for (let length = 16; length <= 4096; length++) {
      const tiles = denoiseAxis(length);
      let end = 0;
      for (const tile of tiles) {
        const inset = tile.start - tile.origin;
        const next = tile.start + tile.used;
        if (tile.start !== end || tile.used <= 0 || tile.size > 1024 || tile.origin < 0 ||
          tile.origin + tile.size > length || inset !== (end ? 64 : 0) ||
          tile.size - inset - tile.used !== (next === length ? 0 : 64)) {
          throw new Error('Invalid crop at length ' + length + ': ' + JSON.stringify(tile));
        }
        end = next;
      }
      expect(end).toBe(length);
    }
  });

  it('rejects mismatched auxiliary buffers before loading the network', async () => {
    const image = { width: 1200, height: 900 } as ImageData;
    await expect(denoiseImage(image, { albedo: { width: 1200, height: 898 } as ImageData })).rejects.toThrow(/guides/);
  });
});
