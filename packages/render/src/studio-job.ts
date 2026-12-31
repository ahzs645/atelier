import type { StudioSnapshot } from './snapshot';
import type { StillRenderOptions, StillRenderProgress, StillRenderResult } from './still';
import type { TurntableOptions, TurntableResult } from './turntable';

export type StudioTask =
  | { type: 'still'; options: Omit<StillRenderOptions, 'studioCamera' | 'studio' | 'onProgress' | 'signal' | 'finishSignal'> }
  | { type: 'turntable'; options: Omit<TurntableOptions, 'onProgress' | 'signal'> };
export type StudioJob = { type: 'start'; snapshot: StudioSnapshot; task: StudioTask } | { type: 'finish' };

export type StudioReply =
  | { type: 'ready' }
  | { type: 'unsupported'; reason: string }
  | { type: 'progress'; progress: StillRenderProgress }
  | { type: 'result'; result: StillRenderResult | TurntableResult }
  | { type: 'failed'; reason: string };
