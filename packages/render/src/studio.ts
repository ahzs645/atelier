// Opt in to the worker and media encoders. Consumers of the legacy still
// renderer alone should never emit those assets into their production builds.
export * from './index';
export { renderStudio, renderTurntable } from './studio-render';
export type { StudioBackend, StudioRenderOptions, StudioTurntableOptions } from './studio-render';
export { validateTurntableOptions } from './turntable';
export type { TurntableFormat, TurntableResult } from './turntable';
