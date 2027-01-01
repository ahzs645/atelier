// @vitest-environment happy-dom

import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { postFxInternal } from './post';
import { cameraRigInternal } from './camera';
import { RenderLeaseCounter, Viewport } from './viewport';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RenderLeaseCounter', () => {
  it('reference-counts releases and makes each release idempotent', () => {
    const onFirstAcquire = vi.fn();
    const leases = new RenderLeaseCounter(onFirstAcquire);
    const releaseFirst = leases.acquire();
    const releaseSecond = leases.acquire();

    expect(leases.size).toBe(2);
    expect(onFirstAcquire).toHaveBeenCalledTimes(1);

    releaseFirst();
    releaseFirst();
    expect(leases.size).toBe(1);

    releaseSecond();
    expect(leases.size).toBe(0);
  });

  it('drops every lease on dispose and ignores later acquire/release calls', () => {
    const leases = new RenderLeaseCounter();
    const release = leases.acquire();
    leases.acquire();

    leases.dispose();
    expect(leases.size).toBe(0);

    release();
    const releaseAfterDispose = leases.acquire();
    releaseAfterDispose();
    expect(leases.size).toBe(0);
  });
});

describe('Viewport lifecycle', () => {
  it('constructs, resizes, and disposes renderer and scene resources', () => {
    const container = document.createElement('div');
    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: 640 },
      clientHeight: { configurable: true, value: 320 },
    });
    const canvas = document.createElement('canvas');
    const setPixelRatio = vi.fn();
    const setSize = vi.fn();
    const render = vi.fn();
    const disposeRenderer = vi.fn();
    const renderer = {
      domElement: canvas,
      outputColorSpace: THREE.NoColorSpace,
      toneMapping: THREE.NoToneMapping,
      toneMappingExposure: 0,
      shadowMap: {
        enabled: false,
        type: THREE.BasicShadowMap,
      },
      setPixelRatio,
      setSize,
      render,
      dispose: disposeRenderer,
    } as unknown as THREE.WebGLRenderer;
    const rendererFactory = vi.fn(() => renderer);
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame')
      .mockReturnValue(41);
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => {});

    const viewport = new Viewport({
      container,
      postProcessing: false,
      rendererFactory,
    });

    expect(rendererFactory).toHaveBeenCalledWith(expect.objectContaining({
      antialias: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    }));
    expect(container.firstElementChild).toBe(canvas);
    expect(setSize).toHaveBeenLastCalledWith(640, 320, false);
    expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBe(2);

    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: 300 },
      clientHeight: { configurable: true, value: 200 },
    });
    window.dispatchEvent(new Event('resize'));
    expect(setSize).toHaveBeenLastCalledWith(300, 200, false);
    expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBe(1.5);

    // Invalidation and even leases stay dormant when the pane is away.
    viewport.setActive(false);
    const release = viewport.acquireRenderLease('preview');
    viewport.invalidate();
    expect(cancelFrame).toHaveBeenCalledWith(41);
    expect(requestFrame).toHaveBeenCalledOnce();
    viewport.setActive(true);
    viewport.setActive(true);
    release();
    expect(requestFrame).toHaveBeenCalledTimes(2);

    const texture = new THREE.Texture();
    const geometry = new THREE.BoxGeometry();
    const material = new THREE.MeshBasicMaterial({ map: texture });
    const disposeTexture = vi.spyOn(texture, 'dispose');
    const disposeGeometry = vi.spyOn(geometry, 'dispose');
    const disposeMaterial = vi.spyOn(material, 'dispose');
    viewport.scene.add(new THREE.Mesh(geometry, material));

    viewport.dispose();
    viewport.dispose();

    expect(cancelFrame).toHaveBeenCalledWith(41);
    expect(disposeTexture).toHaveBeenCalledOnce();
    expect(disposeGeometry).toHaveBeenCalledOnce();
    expect(disposeMaterial).toHaveBeenCalledOnce();
    expect(disposeRenderer).toHaveBeenCalledOnce();
    expect(viewport.scene.children).toHaveLength(0);
    expect(container.contains(canvas)).toBe(false);

    window.dispatchEvent(new Event('resize'));
    expect(setSize).toHaveBeenCalledTimes(2);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    expect(cancelFrame).toHaveBeenCalledTimes(2);
  });

  it('bypasses expensive passes only in motion and restores them for captures and the last frame', () => {
    const container = document.createElement('div');
    const canvas = document.createElement('canvas');
    const renderer = {
      domElement: canvas, shadowMap: {}, render: vi.fn(), dispose: vi.fn(), setSize: vi.fn(), setPixelRatio: vi.fn(),
    } as unknown as THREE.WebGLRenderer;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    const viewport = new Viewport({ container, postProcessing: false, rendererFactory: () => renderer });
    viewport.motionPostPixels = 1;
    vi.spyOn(viewport.camera[cameraRigInternal], 'update').mockReturnValueOnce(true).mockReturnValue(false);
    const effects = vi.spyOn(viewport.post[postFxInternal], 'render').mockReturnValue(true);
    frames.shift()!(0);
    expect(renderer.render).toHaveBeenCalledOnce();
    expect(effects).not.toHaveBeenCalled();
    frames.shift()!(16);
    expect(effects).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(0);
    const held = viewport.fixFrames(1080, 1920);
    held.render();
    expect(effects).toHaveBeenCalledTimes(2);
    held.end();
    viewport.dispose();
  });

  it('holds one frame size for a film, draws only when asked, and goes back to its pane', () => {
    const container = document.createElement('div');
    Object.defineProperties(container, { clientWidth: { configurable: true, value: 640 }, clientHeight: { configurable: true, value: 320 } });
    const canvas = document.createElement('canvas');
    const [setPixelRatio, setSize, render] = [vi.fn(), vi.fn(), vi.fn()];
    const renderer = {
      domElement: canvas, shadowMap: {}, setPixelRatio, setSize, render, dispose: vi.fn(),
    } as unknown as THREE.WebGLRenderer;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => frames.push(frame));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const viewport = new Viewport({ container, postProcessing: false, rendererFactory: () => renderer });
    const release = viewport.acquireRenderLease('preview');

    const film = viewport.fixFrames(1080, 1920);
    expect(film.canvas).toBe(canvas);
    expect(setSize).toHaveBeenLastCalledWith(1080, 1920, false);
    expect(setPixelRatio).toHaveBeenLastCalledWith(1);
    expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBeCloseTo(9 / 16);
    expect(() => viewport.fixFrames(100, 100)).toThrow(/already/);
    // The pane changes size and its loop comes round while the film is made.
    window.dispatchEvent(new Event('resize'));
    expect(setSize).toHaveBeenLastCalledWith(1080, 1920, false);
    render.mockClear();
    frames.splice(0).forEach((frame) => frame(0));
    expect(render).not.toHaveBeenCalled();
    film.render();
    expect(render).toHaveBeenCalledOnce();

    film.end();
    film.end();
    expect(setSize).toHaveBeenLastCalledWith(640, 320, false);
    film.render();
    expect(render).toHaveBeenCalledOnce();
    frames.splice(0).forEach((frame) => frame(0));
    expect(render).toHaveBeenCalledTimes(2);
    release();
    viewport.dispose();
  });
});

describe('idle viewport size and recovery', () => {
  function fixture() {
    const container = document.createElement('div');
    function layout(width: number, height: number) {
      Object.defineProperties(container, {
        clientWidth: { configurable: true, value: width },
        clientHeight: { configurable: true, value: height },
      });
    }
    layout(640, 320);
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'toDataURL').mockReturnValue('image');
    const renderer = {
      domElement: canvas, shadowMap: {}, render: vi.fn(), dispose: vi.fn(),
      setSize: vi.fn(), setPixelRatio: vi.fn(),
    };
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => {
      frames.set(++id, fn);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(key => { frames.delete(key); });
    function paint() {
      const queued = [...frames.values()];
      frames.clear();
      queued.forEach(fn => fn(16));
    }
    const viewport = new Viewport({
      container, postProcessing: false,
      rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
    });
    paint();
    return { viewport, renderer, layout, frames, paint };
  }

  it('avoids repeated canvas resets and paints when window and pane observers report the same size', () => {
    const { viewport, renderer, layout, frames, paint } = fixture();
    try {
      viewport.resize();
      window.dispatchEvent(new Event('resize'));
      expect(renderer.setSize).toHaveBeenCalledOnce();
      expect(renderer.setPixelRatio).toHaveBeenCalledOnce();
      expect(frames.size).toBe(0);
      layout(300, 250);
      window.dispatchEvent(new Event('resize'));
      viewport.resize();
      paint();
      expect(renderer.setSize).toHaveBeenCalledTimes(2);
      expect(renderer.setPixelRatio).toHaveBeenCalledOnce();
      expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBe(1.2);
      expect(renderer.render).toHaveBeenCalledTimes(2);
      expect(frames.size).toBe(0);
    } finally { viewport.dispose(); }
  });

  it('keeps a collapsed pane intact and picks up the latest layout on return', () => {
    const { viewport, renderer, layout, frames, paint } = fixture();
    try {
      viewport.setActive(false);
      layout(0, 0);
      viewport.resize();
      expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBe(2);
      layout(320, 250);
      window.dispatchEvent(new Event('resize'));
      layout(250, 400);
      window.dispatchEvent(new Event('resize'));
      expect(renderer.setSize).toHaveBeenCalledOnce();
      expect(frames.size).toBe(0);
      viewport.setActive(true);
      paint();
      expect(renderer.setSize).toHaveBeenLastCalledWith(250, 400, false);
      expect(renderer.setSize).toHaveBeenCalledTimes(2);
      expect((viewport.camera.camera as THREE.PerspectiveCamera).aspect).toBe(.625);
      expect(renderer.render).toHaveBeenCalledTimes(2);
      expect(frames.size).toBe(0);
    } finally { viewport.dispose(); }
  });

  it('can capture while paused and redraw after a film of the same size', () => {
    const { viewport, renderer, layout, frames, paint } = fixture();
    try {
      viewport.setActive(false);
      layout(500, 300);
      window.dispatchEvent(new Event('resize'));
      expect(viewport.captureImage()).toBe('image');
      expect(renderer.setSize).toHaveBeenLastCalledWith(500, 300, false);
      expect(frames.size).toBe(0);
      viewport.setActive(true);
      paint();
      const film = viewport.fixFrames(500, 300);
      film.render();
      renderer.render.mockClear();
      film.end();
      paint();
      expect(renderer.render).toHaveBeenCalledOnce();
      expect(frames.size).toBe(0);
    } finally { viewport.dispose(); }
  });

  it('parks a failed frame and accepts a later invalidation', () => {
    const { viewport, renderer, frames, paint } = fixture();
    try {
      renderer.render.mockImplementationOnce(() => { throw new Error('Failed draw'); });
      viewport.invalidate();
      expect(paint).toThrow('Failed draw');
      expect(frames.size).toBe(0);
      viewport.invalidate();
      paint();
      expect(renderer.render).toHaveBeenCalledTimes(3);
      expect(frames.size).toBe(0);
    } finally { viewport.dispose(); }
  });
});
