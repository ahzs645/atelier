export {
  createDoc,
  makeUid,
  withContent,
  type Doc,
  type DocMeta,
  type ElementKind,
  type Id,
} from './doc';
export { DerivationGraph } from './derivation';
export { createDraftStore, createWriteQueue, DraftConflictError, type DraftHeader } from './persist/revisions';
export { createWorkerClient, type WorkerRequestOptions } from './worker-client';
export { interactiveBudget, previewScale, type DeviceTraits } from './budget';
export { watchSurface, watchVisibility, sizeCanvas, type SurfaceFrame, type SurfaceVisibility } from './surface';
export { Selection } from './selection';
export {
  CommandRegistry,
  type CommandContext,
  type CommandDef,
  type CommandResult,
} from './command';
export {
  History,
  type HistoryEntry,
  type HistoryOptions,
  type HistoryPersistence,
} from './history';
export {
  Editor,
  Transaction,
  type EditorEvent,
  type EditorOptions,
} from './editor';
export { installAutomationApi } from './automation';
export {
  IndexedDbHistoryPersistence,
  LocalDocumentStore,
  persisted,
  type DocumentAutosave,
  type DocumentAutosaveOptions,
  type LocalDocumentMetadata,
  type LocalDocumentStoreOptions,
  type LocalDocumentVersionMetadata,
  type Persisted,
} from './persist/index';
