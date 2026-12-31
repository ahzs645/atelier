import {
  CanvasTexture, NoColorSpace, SRGBColorSpace, type MeshPhysicalMaterialParameters, type Texture,
} from 'three';
import { bakeFinishPixels, type FinishInput, type FinishLayer, type FinishPixels } from './finish-pixels';
export { bakeFinishPixels } from './finish-pixels';
export type { FinishArea, FinishInput, FinishLayer, FinishPixels, FinishType } from './finish-pixels';

export interface SurfaceLayer extends FinishLayer {
  mask?: CanvasImageSource;
}
export interface FinishMaps {
  /** Apply to a MeshPhysicalMaterial on the artwork side and its bend surfaces. */
  material: MeshPhysicalMaterialParameters;
  /** Releases only generated textures, never the source map. */
  dispose(): void;
}

function sample(ink: Texture, layers: SurfaceLayer[], limit: number): FinishInput {
  const image = ink.image as CanvasImageSource & { width: number; height: number };
  if (!(image?.width > 0) || !(image.height > 0)) throw new Error('Wait for the artwork to load.');
  const scale = Math.min(1, limit / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  const width = canvas.width = Math.max(1, Math.round(image.width * scale));
  const height = canvas.height = Math.max(1, Math.round(image.height * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Cannot read finish masks in this browser.');
  const read = (source: CanvasImageSource) => {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height).data;
  };
  return { ink: read(image), width, height, layers: layers.map(({ mask, ...layer }) => ({
    ...layer, mask: mask && read(mask),
  })) };
}

async function bake(read: () => FinishInput, signal?: AbortSignal): Promise<FinishPixels> {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return bakeFinishPixels(read());
  let worker: Worker;
  try {
    worker = new Worker(new URL('./finishes.worker.ts', import.meta.url), { type: 'module', name: 'Atelier finishes' });
  } catch {
    return bakeFinishPixels(read());
  }
  let cancel: (() => void) | undefined;
  try {
    const input = read();
    return await new Promise<FinishPixels>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<FinishPixels>) => resolve(data);
      worker.onerror = worker.onmessageerror = () => {
        // CSP and older module-worker implementations may fail asynchronously.
        try { resolve(bakeFinishPixels(read())); } catch (error) { reject(error); }
      };
      const transfer = [input.ink.buffer, ...input.layers.flatMap(layer => layer.mask ? [layer.mask.buffer] : [])];
      worker.postMessage(input, transfer);
    });
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    worker.terminate();
  }
}

/** The same registered maps feed the viewport, WebGL stills, path tracing and
 * glTF export. Pack related channels once to avoid extra GPU texture lookups. */
export async function createFinishMaps(
  ink: Texture,
  layers: SurfaceLayer[],
  options: { signal?: AbortSignal; maxSize?: number } = {},
): Promise<FinishMaps> {
  const active = layers.filter(layer => layer.enabled !== false && layer.strength > 0);
  const maxSize = options.maxSize ?? 2048;
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 4096) throw new RangeError('Invalid finish resolution.');
  const pixels = await bake(() => sample(ink, active, maxSize), options.signal);
  options.signal?.throwIfAborted();
  const owned: Texture[] = [];
  const texture = (bytes: Uint8ClampedArray<ArrayBuffer>, color = false) => {
    const canvas = document.createElement('canvas');
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create a finish texture.');
    context.putImageData(new ImageData(bytes, pixels.width, pixels.height), 0, 0);
    const map = new CanvasTexture(canvas);
    owned.push(map);
    map.flipY = ink.flipY;
    map.wrapS = ink.wrapS;
    map.wrapT = ink.wrapT;
    map.center.copy(ink.center);
    map.rotation = ink.rotation;
    map.repeat.copy(ink.repeat);
    map.offset.copy(ink.offset);
    map.channel = ink.channel;
    map.matrixAutoUpdate = ink.matrixAutoUpdate;
    map.matrix.copy(ink.matrix);
    map.colorSpace = color ? SRGBColorSpace : NoColorSpace;
    map.needsUpdate = true;
    return map;
  };
  const dispose = () => owned.forEach(map => map.dispose());
  try {
    const surface = texture(pixels.surface);
    const material: MeshPhysicalMaterialParameters = {
      map: pixels.color ? texture(pixels.color, true) : ink,
      roughness: 1, roughnessMap: surface, metalness: 1, metalnessMap: surface,
    };
    if (active.some(layer => layer.type === 'spot-uv')) {
      material.clearcoat = 1;
      material.clearcoatMap = surface;
      material.clearcoatRoughness = .055;
    }
    if (pixels.normal) material.normalMap = texture(pixels.normal);
    if (pixels.sheen) {
      material.sheen = .32;
      material.sheenColor = '#ffffff';
      material.sheenRoughness = .95;
      material.sheenColorMap = texture(pixels.sheen, true);
    }
    return { material, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
