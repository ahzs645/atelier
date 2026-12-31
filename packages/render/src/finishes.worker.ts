import { bakeFinishPixels, type FinishInput, type FinishPixels } from './finish-pixels';

const channel = self as unknown as {
  postMessage(data: FinishPixels, transfer: Transferable[]): void;
  onmessage: (message: MessageEvent<FinishInput>) => void;
};
channel.onmessage = ({ data }) => {
  const finished = bakeFinishPixels(data);
  const transfer: Transferable[] = [finished.surface.buffer];
  for (const image of [finished.normal, finished.color, finished.sheen]) {
    if (image) transfer.push(image.buffer);
  }
  channel.postMessage(finished, transfer);
};
