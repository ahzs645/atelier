import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { restoreStudio, snapshotStudio, UnsupportedSnapshot } from './snapshot';
import { renderStudio } from './studio-render';
import type { StudioJob, StudioReply } from './studio-job';
import { RenderCancelledError } from './still';

function fixture() {
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  group.position.set(3, 4, 1);
  group.rotation.y = Math.PI;
  const map = new THREE.DataTexture(new Uint8Array([234, 67, 40, 255]), 1, 1);
  map.colorSpace = THREE.SRGBColorSpace;
  map.flipY = true;
  map.repeat.set(1.2, 2);
  const print = new THREE.MeshPhysicalMaterial({
    map, clearcoat: .7, alphaTest: .01, side: THREE.BackSide, transparent: true,
    polygonOffset: true, polygonOffsetUnits: -1,
  });
  print.userData.atelierLayerOffsetDirection = -1;
  const stock = new THREE.MeshStandardMaterial({ map });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), [stock, print]);
  mesh.name = 'printed card';
  const hidden = mesh.clone();
  hidden.visible = false;
  group.add(mesh, hidden);
  scene.add(group);
  const camera = new THREE.OrthographicCamera(-2, 2, 1, -1, .1, 50);
  camera.position.set(2, 4, 9);
  camera.zoom = .65;
  camera.lookAt(group.position);
  camera.updateProjectionMatrix();
  return { scene, camera, mesh, map };
}

describe('studio render worker', () => {
  it('transfers a private snapshot, retaining the camera, masks, shared texture, materials and world transforms', async () => {
    const source = fixture();
    const { snapshot, transfer } = await snapshotStudio(source);
    const moved = structuredClone(snapshot, { transfer });
    expect(source.mesh.geometry.attributes.position.array.byteLength).toBeGreaterThan(0);
    expect(source.map.image.data?.byteLength).toEqual(4);
    expect(Object.keys(moved.images)).toHaveLength(1);
    const restored = restoreStudio(moved);
    try {
      expect(restored.scene.children).toHaveLength(1);
      const mesh = restored.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial[]>;
      expect(mesh.matrixWorld.toArray()).toEqual(source.mesh.matrixWorld.toArray());
      expect(mesh.geometry.attributes.position.array).toEqual(source.mesh.geometry.attributes.position.array);
      expect(mesh.geometry.groups).toEqual(source.mesh.geometry.groups);
      expect(mesh.geometry.index?.array).toEqual(source.mesh.geometry.index?.array);
      const [card, print] = mesh.material;
      expect(print.side).toBe(THREE.BackSide);
      expect(print.userData.atelierLayerOffsetDirection).toBe(-1);
      expect(print.polygonOffsetUnits).toBe(-1);
      expect(print.clearcoat).toBeCloseTo(.7);
      expect(print.map).toBe(card.map);
      expect((print.map as THREE.DataTexture).image.data).toEqual(source.map.image.data);
      expect(print.map?.flipY).toBe(true);
      expect(print.map?.repeat.toArray()).toEqual([1.2, 2]);
      expect(print.map?.colorSpace).toEqual(THREE.SRGBColorSpace);
      expect(restored.camera).toBeInstanceOf(THREE.OrthographicCamera);
      expect(restored.camera.position.toArray()).toEqual(source.camera.position.toArray());
      expect(restored.camera.projectionMatrix.toArray()).toEqual(source.camera.projectionMatrix.toArray());
    } finally {
      restored.dispose();
    }
  });

  it('rejects unsupported scenes before transferring any geometry', async () => {
    const source = fixture();
    source.scene.add(new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 2));
    await expect(snapshotStudio(source)).rejects.toBeInstanceOf(UnsupportedSnapshot);
  });

  it('checks abort and requested worker capabilities before allocating a context', async () => {
    const options = { width: 640, height: 480, backend: 'worker' } as const;
    const abort = new AbortController();
    abort.abort();
    await expect(renderStudio(fixture(), { ...options, signal: abort.signal })).rejects.toBeInstanceOf(RenderCancelledError);
    await expect(renderStudio(fixture(), options)).rejects.toThrow('background rendering');
    await expect(renderStudio(fixture(), { ...options, width: 8000 })).rejects.toThrow('4096');
  });
});

describe('studio worker lifecycle', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function mockWorker() {
    const worker = {
      terminate: vi.fn(),
      postMessage: vi.fn<(job: StudioJob) => void>(),
      onmessage: undefined as undefined | ((reply: { data: StudioReply }) => void),
      send(data: StudioReply) { this.onmessage?.({ data }); },
    };
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', function () { return worker; });
    return worker;
  }

  const config = { width: 240, height: 180, backend: 'worker' } as const;

  it('terminates a cancelled worker during startup and ignores late messages', async () => {
    const worker = mockWorker();
    const cancel = new AbortController();
    const onProgress = vi.fn();
    const job = renderStudio(fixture(), { ...config, signal: cancel.signal, onProgress });
    cancel.abort();
    worker.send({ type: 'ready' });
    worker.send({ type: 'progress', progress: { stage: 'sampling', sample: 1, samples: 4, progress: .25 } });
    await expect(job).rejects.toBeInstanceOf(RenderCancelledError);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('forwards finish only after starting, and releases the worker after an early result', async () => {
    const worker = mockWorker();
    const finish = new AbortController();
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const job = renderStudio(fixture(), { ...config, finishSignal: finish.signal, onBackend: start });
    finish.abort();
    worker.send({ type: 'ready' });
    await started;
    expect(worker.postMessage.mock.calls.map(([m]) => m.type)).toEqual(['start', 'finish']);
    const result = { samples: 1, denoised: false, denoiseError: null, image: {} as ImageData, blob: new Blob() };
    worker.send({ type: 'result', result });
    await expect(job).resolves.toBe(result);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failed render on the main thread after dispatch', async () => {
    const worker = mockWorker();
    const finish = new AbortController();
    const onBackend = vi.fn(() => queueMicrotask(() => worker.send({ type: 'failed', reason: 'Context lost' })));
    const job = renderStudio(fixture(), { ...config, backend: 'auto', finishSignal: finish.signal, onBackend });
    worker.send({ type: 'ready' });
    await expect(job).rejects.toThrow('Context lost');
    finish.abort();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(onBackend).toHaveBeenCalledExactlyOnceWith('worker');
  });

  it('can cancel on dispatch without leaving a finish listener on the terminated worker', async () => {
    const worker = mockWorker();
    const cancel = new AbortController();
    const finish = new AbortController();
    const job = renderStudio(fixture(), {
      ...config, signal: cancel.signal, finishSignal: finish.signal, onBackend: () => cancel.abort(),
    });
    worker.send({ type: 'ready' });
    await expect(job).rejects.toBeInstanceOf(RenderCancelledError);
    finish.abort();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.postMessage.mock.calls.map(([m]) => m.type)).toEqual(['start']);
  });
});
