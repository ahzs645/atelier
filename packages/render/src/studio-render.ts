import { createStudioWorker } from './worker-factory';
import { closeBitmaps, snapshotStudio, UnsupportedSnapshot } from './snapshot';
import { RenderCancelledError, renderStill, validateStillRenderOptions } from './still';
import type { StillRenderSource, StillRenderOptions, StillRenderResult } from './still';
import type { StudioJob, StudioReply, StudioTask } from './studio-job';
import { renderTurntableLocal, validateTurntableOptions, type TurntableOptions, type TurntableResult } from './turntable';

export type StudioBackend = 'worker' | 'local';
interface BackendOptions {
  /** Require a worker, request the local renderer or negotiate support (default). */
  backend?: StudioBackend | 'auto';
  onBackend?: (backend: StudioBackend, fallbackReason?: string) => void;
}

export type StudioRenderOptions = BackendOptions & Omit<StillRenderOptions, 'studio' | 'studioCamera' | 'autoFrame'>;
export type StudioTurntableOptions = BackendOptions & TurntableOptions;

export async function renderStudio(
  source: StillRenderSource, options: StudioRenderOptions,
): Promise<StillRenderResult> {
  validateStillRenderOptions(options);
  const { signal, finishSignal, onProgress, onBackend, backend, ...settings } = options;
  const result = await runStudioJob(source, { type: 'still', options: settings },
    { signal, finishSignal, onProgress, onBackend, backend },
    () => renderStill(source, { ...settings, onProgress, signal, finishSignal,
      studio: true, studioCamera: source.camera }));
  if (!('image' in result)) throw new Error('Expected a still image from the renderer.');
  return result;
}

export async function renderTurntable(
  source: StillRenderSource, options: StudioTurntableOptions,
): Promise<TurntableResult> {
  validateTurntableOptions(options);
  const { signal, onProgress, onBackend, backend, ...settings } = options;
  const result = await runStudioJob(source, { type: 'turntable', options: settings },
    { signal, onProgress, onBackend, backend }, () => renderTurntableLocal(source, options));
  if (!('frames' in result)) throw new Error('Expected a turntable from the renderer.');
  return result;
}

/** Each worker owns a single job so a hard cancel also interrupts synchronous
 * BVH generation, GPU readback, media encoding or denoising. */
async function runStudioJob(
  source: StillRenderSource,
  task: StudioTask,
  controls: BackendOptions & Pick<StillRenderOptions, 'signal' | 'finishSignal' | 'onProgress'>,
  runLocal: () => Promise<StillRenderResult | TurntableResult>,
): Promise<StillRenderResult | TurntableResult> {
  const { signal, finishSignal, onProgress, onBackend, backend = 'auto' } = controls;
  if (signal?.aborted) throw new RenderCancelledError();
  const local = (reason?: string) => {
    if (signal?.aborted) throw new RenderCancelledError();
    if (backend === 'worker') throw new Error(reason ?? 'The render worker is unavailable.');
    onBackend?.('local', reason);
    return runLocal();
  };
  if (backend === 'local') return local();
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return local('This browser does not support background rendering.');
  }
  let worker: Worker;
  try {
    worker = createStudioWorker();
  } catch {
    return local('The browser blocked the render worker.');
  }
  try {
    return await new Promise<StillRenderResult | TurntableResult>((resolve, reject) => {
      let done = false;
      let started = false;
      const timeout = setTimeout(() => fail(new UnsupportedSnapshot('Worker startup timed out.')), 30000);
      const finish = () => worker.postMessage({ type: 'finish' } satisfies StudioJob);
      const cleanup = () => {
        done = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        finishSignal?.removeEventListener('abort', finish);
        worker.terminate();
      };
      const fail = (error: unknown) => {
        if (done) return;
        cleanup();
        reject(error);
      };
      const cancel = () => fail(new RenderCancelledError());
      const start = async () => {
        clearTimeout(timeout);
        const { snapshot, transfer } = await snapshotStudio(source, signal);
        if (done) {
          closeBitmaps(snapshot.images);
          return;
        }
        try {
          worker.postMessage({ type: 'start', snapshot, task } satisfies StudioJob, transfer);
        } catch {
          closeBitmaps(snapshot.images);
          throw new UnsupportedSnapshot('The scene could not be transferred to a worker.');
        }
        started = true;
        onBackend?.('worker');
        if (done) return; // The host may have cancelled from onBackend.
        if (finishSignal?.aborted) finish();
        else finishSignal?.addEventListener('abort', finish, { once: true });
      };
      worker.onmessage = ({ data }: MessageEvent<StudioReply>) => {
        if (done) return;
        switch (data.type) {
          case 'ready': void start().catch(fail); break;
          case 'unsupported': fail(new UnsupportedSnapshot(data.reason)); break;
          case 'progress':
            try { onProgress?.(data.progress); } catch (error) { fail(error); }
            break;
          case 'failed': fail(new Error(data.reason)); break;
          case 'result': cleanup(); resolve(data.result); break;
        }
      };
      worker.onerror = worker.onmessageerror = () => fail(started
        ? new Error('The background render stopped. Retry with the local renderer.')
        : new UnsupportedSnapshot('The render worker could not start.'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  } catch (error) {
    if (error instanceof UnsupportedSnapshot) return local(error.message);
    throw error;
  }
}
