// The ambient gifenc declaration must follow this source entry into linked apps.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./gifenc.d.ts" />
import * as THREE from 'three';
import {
  outputCanvas, prepareSceneForPathTracing, prepareStudioScene, RenderCancelledError,
  validateStillRenderOptions, type StillRenderOptions, type StillRenderSource,
} from './still';
import { DEFAULT_PLACEMENT } from './studio-camera';

export type TurntableFormat = 'mp4' | 'gif' | 'frames';
export interface TurntableOptions extends Pick<StillRenderOptions,
  'width' | 'height' | 'exposure' | 'studioSettings' | 'onProgress' | 'signal'> {
  format: TurntableFormat;
  seconds: number;
  fps: number;
  direction?: 'clockwise' | 'counterclockwise';
}

export interface TurntableResult {
  blob: Blob;
  format: TurntableFormat;
  frames: number;
}

export function validateTurntableOptions(options: TurntableOptions): void {
  const { width, height, format, seconds, fps } = options;
  validateStillRenderOptions(options);
  if (!['mp4', 'gif', 'frames'].includes(format)) throw new RangeError('Unknown turntable format.');
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 12) {
    throw new RangeError('Use a duration of 1 to 12 whole seconds.');
  }
  if (!Number.isInteger(fps) || fps < 1 || fps > 30) {
    throw new RangeError('Use 1 to 30 whole frames per second.');
  }
  if (width > 1920 || height > 1920) throw new RangeError('Turntables support up to 1920 px per side.');
  if (format === 'mp4' && (width % 2 || height % 2)) {
    throw new RangeError('MP4 needs an even width and height.');
  }
  // These encoders hold compressed output in memory until the download is ready.
  if (format !== 'mp4' && width * height * fps * seconds > 120_000_000) {
    throw new RangeError('Use a smaller frame size, lower frame rate or shorter duration for GIF or PNG.');
  }
}

/** Half-open interval keeps a loop from pausing on the first frame. */
export function frameRotation(options: TurntableOptions, frame: number): number {
  const start = options.studioSettings?.placement?.y ?? 0;
  const sign = options.direction === 'counterclockwise' ? 1 : -1;
  return start + sign * 360 * frame / (options.fps * options.seconds);
}

type Canvas = ReturnType<typeof outputCanvas>;
interface Encoder {
  add(frame: number): Promise<void>;
  finish(): Promise<Blob>;
  cancel?(): Promise<void>;
}

async function mp4Encoder(canvas: Canvas, options: TurntableOptions): Promise<Encoder> {
  const { width, height, fps, studioSettings } = options;
  const { Output, Mp4OutputFormat, BufferTarget, CanvasSource, canEncodeVideo, QUALITY_HIGH } = await import('mediabunny');
  if (!await canEncodeVideo('avc', { width, height, frameRate: fps, quality: QUALITY_HIGH })) {
    throw new Error('This browser cannot encode H.264 at this size. Try a smaller size, GIF or PNG sequence.');
  }
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
  // H.264 has no alpha channel. Matte the transparent render on its chosen
  // background without turning a shadow-only floor into an opaque sweep.
  const matte = studioSettings?.transparent ? outputCanvas(width, height) : null;
  const context = matte?.getContext('2d');
  if (matte && !context) throw new Error('Could not prepare the video background.');
  const video = new CanvasSource(matte ?? canvas, { codec: 'avc', bitrate: QUALITY_HIGH, keyFrameInterval: 1 });
  output.addVideoTrack(video, { frameRate: fps });
  await output.start();
  return {
    async add(frame) {
      if (context && 'drawImage' in context) {
        context.fillStyle = studioSettings?.backgroundColor ?? '#ffffff';
        context.fillRect(0, 0, width, height);
        context.drawImage(canvas, 0, 0);
      }
      await video.add(frame / fps, 1 / fps);
    },
    async finish() {
      await output.finalize();
      if (!output.target.buffer) throw new Error('The video encoder produced no output.');
      return new Blob([output.target.buffer], { type: 'video/mp4' });
    },
    cancel: () => output.cancel(),
  };
}

async function gifEncoder(canvas: Canvas, options: TurntableOptions): Promise<Encoder> {
  const { GIFEncoder, quantize, applyPalette } = await import('gifenc');
  const { width, height, fps } = options;
  const format = options.studioSettings?.transparent ? 'rgba4444' : 'rgb565';
  const context = outputCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!context || !('drawImage' in context)) throw new Error('Could not create the GIF encoder canvas.');
  const gif = GIFEncoder();
  return {
    async add(frame) {
      context.clearRect(0, 0, width, height);
      context.drawImage(canvas, 0, 0);
      const { data } = context.getImageData(0, 0, width, height);
      const palette = quantize(data, 256, { format, oneBitAlpha: true });
      const transparentIndex = palette.findIndex(color => color[3] === 0);
      const indices = applyPalette(data, palette, format);
      // GIF stores delays in centiseconds. Carry fractional time forward.
      const delay = 10 * (Math.round(100 * (frame + 1) / fps) - Math.round(100 * frame / fps));
      gif.writeFrame(indices, width, height, { palette, delay, repeat: 0, dispose: 2,
        transparent: transparentIndex >= 0, transparentIndex: Math.max(0, transparentIndex) });
    },
    async finish() {
      gif.finish();
      return new Blob([gif.bytesView()], { type: 'image/gif' });
    },
  };
}

async function sequenceEncoder(canvas: Canvas): Promise<Encoder> {
  const { Zip, ZipPassThrough } = await import('fflate');
  const parts: BlobPart[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    parts.push(data as Uint8Array<ArrayBuffer>);
  });
  return {
    async add(frame) {
      const png = 'convertToBlob' in canvas
        ? await canvas.convertToBlob({ type: 'image/png' })
        : await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob =>
          blob ? resolve(blob) : reject(new Error('PNG encoding failed.')), 'image/png'));
      const file = new ZipPassThrough('frame-' + String(frame + 1).padStart(4, '0') + '.png');
      zip.add(file);
      file.push(new Uint8Array(await png.arrayBuffer()), true);
    },
    async finish() {
      zip.end();
      return new Blob(parts, { type: 'application/zip' });
    },
    async cancel() { zip.terminate(); },
  };
}

/** Reuse a single WebGL context, scene and camera throughout a full rotation.
 * Each frame is encoded before rendering the next. No raw frame list is retained. */
export async function renderTurntableLocal(source: StillRenderSource, options: TurntableOptions): Promise<TurntableResult> {
  const { width, height, fps, seconds, signal, format, studioSettings, onProgress } = options;
  if (signal?.aborted) throw new RenderCancelledError();
  const frames = fps * seconds;
  onProgress?.({ stage: 'preparing', progress: 0, sample: 0, samples: frames });
  const canvas = outputCanvas(width, height);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  let prepared: ReturnType<typeof prepareSceneForPathTracing> | undefined;
  let studio: ReturnType<typeof prepareStudioScene> | undefined;
  let encoder: Encoder | undefined;
  try {
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = options.exposure ?? .35;
    prepared = prepareSceneForPathTracing(source.scene, { preserveMaterialSides: true });
    studio = prepareStudioScene(prepared.scene, width / height, studioSettings, source.camera, true);
    studio.configureShadows(renderer);
    const placement = studioSettings?.placement ?? DEFAULT_PLACEMENT;
    encoder = format === 'mp4' ? await mp4Encoder(canvas, options)
      : format === 'gif' ? await gifEncoder(canvas, options) : await sequenceEncoder(canvas);
    for (let frame = 0; frame < frames; ++frame) {
      if (signal?.aborted) throw new RenderCancelledError();
      studio.update({ placement: { ...placement, y: frameRotation(options, frame) } });
      renderer.render(prepared.scene, studio.camera);
      await encoder.add(frame);
      onProgress?.({ stage: 'sampling', progress: (frame + 1) / frames, sample: frame + 1, samples: frames });
      if (typeof document !== 'undefined') await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (signal?.aborted) throw new RenderCancelledError();
    const blob = await encoder.finish();
    encoder = undefined;
    if (signal?.aborted) throw new RenderCancelledError();
    onProgress?.({ stage: 'complete', progress: 1, sample: frames, samples: frames });
    return { blob, format, frames };
  } finally {
    studio?.dispose();
    prepared?.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    await encoder?.cancel?.().catch(() => undefined);
  }
}
