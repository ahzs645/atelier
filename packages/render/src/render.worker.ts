import { closeBitmaps, restoreStudio } from './snapshot';
import { renderStill, type StillRenderProgress } from './still';
import { renderTurntableLocal } from './turntable';
import type { StudioJob, StudioReply } from './studio-job';

const channel = self as unknown as {
  postMessage(message: StudioReply, transfer?: Transferable[]): void;
  onmessage: (event: MessageEvent<StudioJob>) => void;
};
const finish = new AbortController();

async function render(job: Extract<StudioJob, { type: 'start' }>) {
  let source: ReturnType<typeof restoreStudio> | undefined;
  try {
    source = restoreStudio(job.snapshot);
    const onProgress = (progress: StillRenderProgress) => channel.postMessage({ type: 'progress', progress });
    if (job.task.type === 'turntable') {
      const result = await renderTurntableLocal(source, { ...job.task.options, onProgress });
      channel.postMessage({ type: 'result', result });
    } else {
      const result = await renderStill(source, {
        ...job.task.options, studio: true, studioCamera: source.camera, finishSignal: finish.signal, onProgress,
      });
      channel.postMessage({ type: 'result', result }, [result.image.data.buffer]);
    }
  } catch (error) {
    channel.postMessage({ type: 'failed', reason: error instanceof Error ? error.message : String(error) });
  } finally {
    source?.dispose();
    closeBitmaps(job.snapshot.images);
  }
}

channel.onmessage = ({ data }) => {
  if (data.type === 'finish') finish.abort();
  else void render(data);
};

const probe = typeof OffscreenCanvas !== 'undefined' && new OffscreenCanvas(1, 1).getContext('webgl2');
if (!probe) {
  channel.postMessage({ type: 'unsupported', reason: 'WebGL 2 is unavailable in the worker.' });
} else {
  probe.getExtension('WEBGL_lose_context')?.loseContext();
  channel.postMessage({ type: 'ready' });
}
