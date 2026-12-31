import type { Doc, Id } from './doc';
import { createWriteQueue } from './persist/revisions';

export interface HistoryEntry<T> {
  doc: Doc<T>;
  label: string;
  at: number;
}

export interface HistoryPersistence<T> {
  save(
    docId: Id,
    undo: Array<HistoryEntry<T>>,
    redo: Array<HistoryEntry<T>>,
  ): Promise<void>;
  load(
    docId: Id,
  ): Promise<{ undo: Array<HistoryEntry<T>>; redo: Array<HistoryEntry<T>> } | null>;
  delete(docId: Id): Promise<void>;
}

export interface HistoryOptions {
  limit?: number;
  coalesceMs?: number;
  persist?: HistoryPersistence<unknown> | null;
  persistLimit?: number;
  now?: () => number;
  onError?: (message: string) => void;
}

const HISTORY_LIMIT = 100;
const COALESCE_MS = 800;
const PERSIST_LIMIT = 30;
const PERSIST_DEBOUNCE_MS = 800;

export class History<T> {
  readonly #limit: number;
  readonly #coalesceMs: number;
  readonly #persist: HistoryPersistence<unknown> | null;
  readonly #persistLimit: number;
  readonly #now: () => number;
  readonly #onError: ((message: string) => void) | undefined;

  #undo: Array<HistoryEntry<T>> = [];
  #redo: Array<HistoryEntry<T>> = [];
  #docId: Id | null = null;
  #persistTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #writes = new Map<Id, { queue: ReturnType<typeof createWriteQueue>; count: number }>();
  #revision = 0;
  #unsavedRevision: number | null = null;
  #disposed = false;
  #lastPushLabel: string | null = null;
  #lastPushAt = 0;

  constructor(opts: HistoryOptions = {}) {
    this.#limit = Math.max(0, opts.limit ?? HISTORY_LIMIT);
    this.#coalesceMs = Math.max(0, opts.coalesceMs ?? COALESCE_MS);
    this.#persist = opts.persist ?? null;
    this.#persistLimit = Math.max(0, opts.persistLimit ?? PERSIST_LIMIT);
    this.#now = opts.now ?? Date.now;
    this.#onError = opts.onError;
  }

  push(doc: Doc<T>, label: string): void {
    const now = this.#now();
    const coalesce =
      label === this.#lastPushLabel &&
      now - this.#lastPushAt < this.#coalesceMs &&
      this.#undo.length > 0;

    this.#lastPushLabel = label;
    this.#lastPushAt = now;

    if (coalesce) return;

    this.#undo.push({ doc, label, at: now });
    this.#redo = [];
    this.enforceLimit(this.#undo);
    this.schedulePersist();
  }

  undo(current: Doc<T>): Doc<T> | null {
    const entry = this.#undo.pop();
    if (!entry) return null;
    this.#lastPushLabel = null;
    this.#redo.push({
      doc: current,
      label: entry.label,
      at: this.#now(),
    });
    this.schedulePersist();
    return entry.doc;
  }

  redo(current: Doc<T>): Doc<T> | null {
    const entry = this.#redo.pop();
    if (!entry) return null;
    this.#lastPushLabel = null;
    this.#undo.push({
      doc: current,
      label: entry.label,
      at: this.#now(),
    });
    this.enforceLimit(this.#undo);
    this.schedulePersist();
    return entry.doc;
  }

  get undoLabel(): string | null {
    return this.#undo.at(-1)?.label ?? null;
  }

  get redoLabel(): string | null {
    return this.#redo.at(-1)?.label ?? null;
  }

  get labels(): readonly string[] {
    return this.#undo.map((entry) => entry.label);
  }

  reset(): void {
    this.#lastPushLabel = null;
    this.#undo = [];
    this.#redo = [];
    this.schedulePersist();
  }

  async bind(docId: Id): Promise<boolean> {
    if (this.#disposed) return false;
    // Capture the previous document's debounced save before changing either stack.
    this.persistPending();
    if (this.#docId !== null && this.#docId !== docId) {
      this.#unsavedRevision = null;
      this.#undo = [];
      this.#redo = [];
    }
    this.#lastPushLabel = null;
    this.#docId = docId;
    const revision = ++this.#revision;
    if (!this.#persist || this.#limit === 0) return false;
    const current = () => !this.#disposed && this.#revision === revision;

    try {
      const pending = this.#writes.get(docId);
      if (pending) {
        await pending.queue.idle();
        if (!current()) return false;
      }
      // A failed save left newer history in memory. Retry on the next bind
      // instead of replacing those edits with the last durable copy.
      if (this.#unsavedRevision !== null) return false;
      const record = await this.#persist.load(docId);
      if (!current() || !record || (record.undo.length === 0 && record.redo.length === 0)) {
        return false;
      }

      this.#undo = (record.undo as Array<HistoryEntry<T>>).slice(-this.#limit);
      this.#redo = (record.redo as Array<HistoryEntry<T>>).slice(-this.#limit);
      return true;
    } catch (error) {
      if (current()) this.reportError('Failed to restore history', error);
      return false;
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    }
  }

  private enforceLimit(stack: Array<HistoryEntry<T>>): void {
    if (stack.length > this.#limit) stack.splice(0, stack.length - this.#limit);
  }

  private schedulePersist(): void {
    // A local mutation supersedes even a restore that started before this debounce.
    this.#revision++;
    if (this.#disposed || this.#docId === null || !this.#persist) return;
    this.#unsavedRevision = this.#revision;
    if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => this.persistPending(), PERSIST_DEBOUNCE_MS);
  }

  private persistPending(): void {
    const persist = this.#persist;
    const docId = this.#docId;
    const revision = this.#unsavedRevision;
    if (!persist || docId === null || revision === null) return;
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    } else if (this.#writes.has(docId)) return;

    const undo = this.#persistLimit === 0 ? [] : this.#undo.slice(-this.#persistLimit);
    const redo = this.#persistLimit === 0 ? [] : this.#redo.slice(-this.#persistLimit);

    // A slow write must not overwrite a newer one or delay opening another document.
    const pending = this.#writes.get(docId) ?? { queue: createWriteQueue(), count: 0 };
    this.#writes.set(docId, pending);
    pending.count++;
    void pending.queue.enqueue(async () => {
      await persist.save(docId, undo, redo);
      if (this.#unsavedRevision === revision) this.#unsavedRevision = null;
    })
      .catch((error: unknown) => this.reportError('Failed to persist history', error))
      .finally(() => {
        if (--pending.count === 0) this.#writes.delete(docId);
      });
  }

  private reportError(message: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.#onError?.(`${message}: ${detail}`);
  }
}
