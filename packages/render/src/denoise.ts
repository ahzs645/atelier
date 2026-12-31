import type { Denoiser } from 'denoiser';

export type DenoiseQuality = 'fast' | 'balanced' | 'high';

export interface DenoiseImageOptions {
  albedo?: ImageData;
  normal?: ImageData;
  quality?: DenoiseQuality;
  weightsUrl?: string;
  fireflyClamp?: boolean;
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
}

const MAX_DENOISE_SIDE = 1024;
const DENOISE_TILE_OVERLAP = 64;
const GUIDED_DENOISER_MODEL_FILE = new URL(
  './assets/rt_ldr_calb_cnrm.tza',
  import.meta.url,
).href;
const COLOR_DENOISER_MODEL_FILE = new URL(
  './assets/rt_ldr.tza',
  import.meta.url,
).href;

/** Directory URL containing the locally bundled OIDN-compatible TZA model. */
export const defaultDenoiserWeightsUrl = GUIDED_DENOISER_MODEL_FILE.slice(
  0,
  GUIDED_DENOISER_MODEL_FILE.lastIndexOf('/'),
);

export function clampFireflies(image: ImageData, threshold = 1.6): ImageData {
  const { data, width, height } = image;
  const output = new Uint8ClampedArray(data);
  const luminance = (offset: number): number =>
    0.2126 * data[offset]
    + 0.7152 * data[offset + 1]
    + 0.0722 * data[offset + 2];

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const offset = (y * width + x) * 4;
      const value = luminance(offset);
      if (value < 1) continue;
      let brightestNeighbour = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          brightestNeighbour = Math.max(
            brightestNeighbour,
            luminance(((y + dy) * width + x + dx) * 4),
          );
        }
      }
      if (value <= brightestNeighbour * threshold) continue;
      const scale = brightestNeighbour / value;
      output[offset] = data[offset] * scale;
      output[offset + 1] = data[offset + 1] * scale;
      output[offset + 2] = data[offset + 2] * scale;
    }
  }
  return new ImageData(output, width, height);
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/** Balance the useful span across each axis, adding context only at
 * internal seams. The model already pads its own inference batches.
 * A 1200 × 900 still needs two 664 × 900 crops, not four 1024² squares. */
export function denoiseAxis(length: number) {
  const margin = DENOISE_TILE_OVERLAP;
  const count = Math.max(1, Math.ceil((length - 2 * margin) / (MAX_DENOISE_SIDE - 2 * margin)));
  // Split the usable width after allocating both margins at each internal
  // seam. At the image boundary we can spend that margin on real pixels.
  const available = length + 2 * margin * (count - 1);
  return Array.from({ length: count }, (_, i) => {
    const origin = Math.floor(i * available / count) - i * 2 * margin;
    const end = Math.floor((i + 1) * available / count) - i * 2 * margin;
    const start = i === 0 ? origin : origin + margin;
    const stop = i === count - 1 ? end : end - margin;
    return { origin, size: end - origin, start, used: stop - start };
  });
}

function cropTile(source: ImageData, x: number, y: number, width: number, height: number): ImageData {
  const tile = new ImageData(width, height);
  copyTile(tile, source, x, y, width, height, 0, 0);
  return tile;
}

function copyTile(
  target: ImageData,
  tile: ImageData,
  sourceX: number,
  sourceY: number,
  width: number,
  height: number,
  targetX: number,
  targetY: number,
): void {
  const sourceStride = tile.width * 4;
  const targetStride = target.width * 4;
  for (let row = 0; row < height; row += 1) {
    const sourceOffset = (sourceY + row) * sourceStride + sourceX * 4;
    target.data.set(
      tile.data.subarray(sourceOffset, sourceOffset + width * 4),
      (targetY + row) * targetStride + targetX * 4,
    );
  }
}

function createDenoiser(
  DenoiserClass: typeof Denoiser,
  width: number,
  height: number,
  options: DenoiseImageOptions,
): Denoiser {
  const denoiser = new DenoiserClass('webgl');
  denoiser.hdr = false;
  denoiser.srgb = true;
  // The path tracer and the preview still own their GPU resources during
  // inference. Run one 256 px tile at a time, so all batches (including
  // the final partial batch) use one set of tensor shapes and shaders.
  denoiser.batchSize = 1;
  denoiser.quality = options.quality ?? 'balanced';
  denoiser.height = height;
  denoiser.width = width;
  denoiser.weightsUrl = options.weightsUrl ?? defaultDenoiserWeightsUrl;
  denoiser.inputMode = 'imgData';
  denoiser.outputMode = 'imgData';
  if (options.onProgress) denoiser.onProgress(options.onProgress);
  return denoiser;
}

// denoiser 0.0.11 calls instanceof HTMLImageElement in its image entry
// point. The public three-channel tensor input is safe in a dedicated worker.
// The library maps normalized normal-guide RGB from [0, 1] to [-1, 1].
export function rgbFloats(image: ImageData): Float32Array {
  const { data } = image;
  const rgb = new Float32Array(image.width * image.height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i] / 255;
    rgb[j++] = data[i + 1] / 255;
    rgb[j++] = data[i + 2] / 255;
  }
  return rgb;
}

async function executeDenoiser(
  DenoiserClass: typeof Denoiser,
  image: ImageData,
  options: DenoiseImageOptions,
): Promise<ImageData> {
  assertNotAborted(options.signal);
  const denoiser = createDenoiser(
    DenoiserClass,
    image.width,
    image.height,
    options,
  );
  let built = false;
  const abort = () => denoiser.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    // Preload the exact collection that execute() will request. Besides
    // handling Vite-fingerprinted package assets, this avoids a denoiser 0.0.11
    // URL-state edge case where its process-wide weights singleton can retain
    // a previous base URL while a new Denoiser instance is being configured.
    const guided = Boolean(options.albedo && options.normal);
    // The package marks raster albedo + normal inputs as clean auxiliaries,
    // so the matching OIDN collection is calb_cnrm (not alb_nrm).
    const collection = guided ? 'rt_ldr_calb_cnrm' : 'rt_ldr';
    const weightsFile = options.weightsUrl
      ? `${options.weightsUrl.replace(/\/$/, '')}/${collection}.tza`
      : guided
        ? GUIDED_DENOISER_MODEL_FILE
        : COLOR_DENOISER_MODEL_FILE;
    const internal = denoiser as unknown as {
      weights: {
        getCollection: (
          name: string,
          overrideUrl?: string,
        ) => Promise<unknown>;
      };
    };
    await internal.weights.getCollection(collection, weightsFile);
    assertNotAborted(options.signal);
    const inWorker = typeof HTMLImageElement === 'undefined';
    if (inWorker) {
      denoiser.setInputData('color', rgbFloats(image), { channels: 3 });
      if (options.albedo) denoiser.setInputData('albedo', rgbFloats(options.albedo), { channels: 3 });
      if (options.normal) denoiser.setInputData('normal', rgbFloats(options.normal), { channels: 3 });
    }
    const result = inWorker
      ? await denoiser.execute()
      : await denoiser.execute(image, options.albedo, options.normal);
    built = true;
    assertNotAborted(options.signal);
    if (!(result instanceof ImageData)) {
      throw new Error('Denoiser returned an unsupported image format.');
    }
    // Denoising acts on RGB only. Preserve the original coverage mask.
    for (let i = 3; i < image.data.length; i += 4) result.data[i] = image.data[i];
    return result;
  } finally {
    // denoiser@0.0.11 assumes its UNet was built and throws from dispose()
    // when model loading failed, which would otherwise hide the useful error.
    options.signal?.removeEventListener('abort', abort);
    if (built) denoiser.dispose();
  }
}

export async function denoiseImage(
  input: ImageData,
  options: DenoiseImageOptions = {},
): Promise<ImageData> {
  assertNotAborted(options.signal);
  for (const guide of [options.albedo, options.normal]) {
    if (guide && (input.width !== guide.width || input.height !== guide.height)) {
      throw new RangeError('Denoise guides must match the image size.');
    }
  }
  const image = options.fireflyClamp === false ? input : clampFireflies(input);
  const { Denoiser: DenoiserClass } = await import('denoiser');
  assertNotAborted(options.signal);
  if (image.width <= MAX_DENOISE_SIDE && image.height <= MAX_DENOISE_SIDE) {
    return executeDenoiser(DenoiserClass, image, options);
  }

  const columns = denoiseAxis(image.width), rows = denoiseAxis(image.height);
  const tileCount = columns.length * rows.length;
  const output = new ImageData(image.width, image.height);
  let completed = 0;
  for (const y of rows) {
    for (const x of columns) {
      assertNotAborted(options.signal);
      const crop = (data: ImageData) => cropTile(data, x.origin, y.origin, x.size, y.size);
      const denoised = await executeDenoiser(DenoiserClass, crop(image), {
        ...options,
        albedo: options.albedo && crop(options.albedo),
        normal: options.normal && crop(options.normal),
        onProgress: options.onProgress
          ? (progress) => options.onProgress?.(
            Math.min(1, (completed + progress) / tileCount),
          )
          : undefined,
      });
      copyTile(output, denoised, x.start - x.origin, y.start - y.origin, x.used, y.used, x.start, y.start);
      completed += 1;
      options.onProgress?.(completed / tileCount);
    }
  }
  return output;
}
