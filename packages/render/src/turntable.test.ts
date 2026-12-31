import { describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Scene } from 'three';
import { frameRotation, validateTurntableOptions, type TurntableOptions } from './turntable';
import { renderStudio, renderTurntable } from './studio-render';
import { RenderCancelledError } from './still';

const options: TurntableOptions = {
  width: 1200, height: 900, format: 'mp4', fps: 24, seconds: 4,
  studioSettings: { placement: { x: 0, y: 45, z: 0, height: 20 } },
};
const source = { scene: new Scene(), camera: new PerspectiveCamera() };

describe('studio jobs', () => {
  it('rotates from the authored pose without duplicating the first frame', () => {
    for (const direction of ['clockwise', 'counterclockwise'] as const) {
      const frames = Array.from({ length: 96 }, (_, i) => frameRotation({ ...options, direction }, i));
      expect(frames[0]).toEqual(45);
      expect(frames[24]).toEqual(direction === 'clockwise' ? -45 : 135);
      expect(new Set(frames.map(deg => (deg + 360) % 360)).size).toBe(96);
      expect((frameRotation({ ...options, direction }, 96) + 360) % 360).toBe(45);
    }
  });

  it.each([{ width: 15 }, { width: 301 }, { height: 1079 }, { width: 1922 },
    { fps: 0 }, { fps: 31 }, { seconds: 2.5 }, { seconds: 13 }, { seconds: 0 },
    { format: 'gif' as const, seconds: 12 }, { format: 'frames' as const, fps: 30 },
  ])('rejects out-of-bounds video settings %j', (update) => {
    expect(() => validateTurntableOptions({ ...options, ...update })).toThrow(RangeError);
  });

  it('allows odd dimensions with PNG and GIF, and larger pixel budgets for H.264', () => {
    for (const format of ['frames', 'gif'] as const) {
      expect(() => validateTurntableOptions({ ...options, width: 301, height: 503, format })).not.toThrow();
    }
    expect(() => validateTurntableOptions({ ...options, seconds: 12 })).not.toThrow();
  });

  it('respects a cancelled job before starting a worker or creating a canvas', async () => {
    const controller = new AbortController();
    controller.abort();
    const settings = { ...options, signal: controller.signal, onProgress: vi.fn(), onBackend: vi.fn() };
    await expect(renderTurntable(source, settings)).rejects.toBeInstanceOf(RenderCancelledError);
    await expect(renderStudio(source, settings)).rejects.toBeInstanceOf(RenderCancelledError);
    expect(settings.onProgress).not.toHaveBeenCalled();
    expect(settings.onBackend).not.toHaveBeenCalled();
  });

  it('honors required worker mode when the browser lacks worker support', async () => {
    const onBackend = vi.fn();
    vi.stubGlobal('Worker', undefined);
    try {
      await expect(renderStudio(source, { width: 100, height: 100, backend: 'worker', onBackend }))
        .rejects.toThrow(/background rendering/);
      expect(onBackend).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
