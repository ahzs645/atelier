import { watchConnection } from './connection';
import { createWriteQueue, DraftConflictError } from './revisions';

export interface LocalDocumentStoreOptions {
  dbName?: string;
  version?: number;
  /** Protect open documents against stale writes from other tabs. Use a
   * separate store instance for each independently editable session. */
  guardWrites?: boolean;
}

export interface LocalDocumentMetadata {
  id: string;
  name: string;
  updatedAt: string;
  /** Opaque comparison token, also suitable for deleting a listed draft. */
  revision?: string;
}

export interface LocalDocumentVersionMetadata {
  id: string;
  documentId: string;
  name: string;
  savedAt: string;
}

export interface DocumentAutosave {
  /** Restarts the debounce window after a document change. */
  schedule(): void;
  /** Saves the current snapshot immediately. */
  flush(): Promise<void>;
  dispose(): void;
}

export interface DocumentAutosaveOptions {
  debounceMs: number;
  /** Set false when attaching to a document that is already saved. */
  scheduleInitial?: boolean;
  /** Update a document list from this write without rereading all snapshots. */
  onSaved?: (metadata: LocalDocumentMetadata) => void;
}

interface StoredDocument<T> extends LocalDocumentMetadata {
  snapshot: T;
}

interface StoredDocumentVersion<T> extends LocalDocumentVersionMetadata {
  snapshot: T;
}

// Projects written before revision checks can be opened without a database
// upgrade. The first guarded save replaces this token with a unique revision.
function revisionOf(value: LocalDocumentMetadata): string {
  return value.revision ?? 'legacy:' + value.updatedAt;
}

const DOCUMENTS_STORE = 'documents';
const VERSIONS_STORE = 'versions';
const DOCUMENT_ID_INDEX = 'documentId';

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function versionId(): string {
  const randomId = globalThis.crypto?.randomUUID?.();
  if (randomId) return `version_${randomId.replaceAll('-', '')}`;
  return `version_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Browser-local documents and named snapshots.
 *
 * This uses a separate `atelier-documents` database so document schema
 * upgrades cannot conflict with independently configured history persistence.
 */
export class LocalDocumentStore<T> {
  readonly #dbName: string;
  readonly #version: number;
  #database: Promise<IDBDatabase> | null = null;
  #disposed = false;
  readonly #guardWrites: boolean;
  readonly #queue = createWriteQueue();
  readonly #opened = new Map<string, LocalDocumentMetadata>();

  constructor(options: LocalDocumentStoreOptions = {}) {
    this.#dbName = options.dbName ?? 'atelier-documents';
    this.#version = options.version ?? 1;
    this.#guardWrites = options.guardWrites ?? false;
  }

  /** Compare and change in the very same IndexedDB readwrite transaction.
   * A read in a separate transaction would leave a race between two tabs. */
  private async change(
    id: string,
    next: StoredDocument<T> | null,
    options: { expectedRevision?: string; autosaveActive?: () => boolean } = {},
  ): Promise<void> {
    const database = await this.open();
    const { expectedRevision, autosaveActive } = options;
    if (autosaveActive && !autosaveActive()) return;
    const transaction = database.transaction(DOCUMENTS_STORE, 'readwrite');
    const store = transaction.objectStore(DOCUMENTS_STORE);
    const write = () => next ? store.put(next) : store.delete(id);
    if (!this.#guardWrites && !autosaveActive) {
      write();
      await transactionDone(transaction);
      return;
    }
    const previous = expectedRevision ?? this.#opened.get(id)?.revision;
    const request = store.get(id) as IDBRequest<StoredDocument<T> | undefined>;
    let conflict = false;
    let cancelled = false;
    let writeError: unknown;
    request.onsuccess = () => {
      if (autosaveActive && !autosaveActive()) {
        cancelled = true;
        return;
      }
      const current = request.result;
      // Only a new save can create a missing record. A stale tab may never
      // recreate a deleted draft or overwrite a draft it hasn't opened.
      if (this.#guardWrites && (current ? revisionOf(current) !== previous : previous !== undefined || !next)) {
        conflict = true;
        return;
      }
      // Preserve the current name without a separate, racy read before autosave.
      if (autosaveActive && next && current) next.name = current.name;
      try {
        write();
      } catch (error) {
        writeError = error;
        transaction.abort();
      }
    };
    await transactionDone(transaction).catch((error: unknown) => {
      throw writeError ?? error;
    });
    if (conflict) throw new DraftConflictError();
    if (cancelled || !this.#guardWrites) return;
    if (next) {
      const { name, updatedAt, revision } = next;
      this.#opened.set(id, { id, name, updatedAt, revision });
    }
    // Retain an acknowledged revision after deletion. Any delayed autosave
    // for that editor still has to fail. New projects have fresh ids.
  }

  async save(
    id: string,
    name: string,
    snapshot: T,
  ): Promise<LocalDocumentMetadata> {
    return this.saveRecord(id, name, snapshot);
  }

  private async saveRecord(
    id: string,
    name: string,
    snapshot: T,
    autosaveActive?: () => boolean,
  ): Promise<LocalDocumentMetadata> {
    const metadata: LocalDocumentMetadata = { id, name, updatedAt: new Date().toISOString() };
    if (this.#guardWrites) metadata.revision = versionId();
    // Capture edits synchronously, before waiting for a queued write or open.
    const record: StoredDocument<T> = plain({ ...metadata, snapshot });
    const write = () => this.change(id, record, { autosaveActive });
    if (this.#guardWrites) await this.#queue.enqueue(write);
    else await write();
    metadata.name = record.name;
    return metadata;
  }

  /** A decoder can reject incompatible data before a guarded session
   * acknowledges its revision. A failed reload must keep the old guard. */
  async load(id: string, decode?: (snapshot: T) => T): Promise<T | null> {
    const read = async () => {
      const record = await this.loadRecord(id);
      if (!record) return null;
      const snapshot = decode ? decode(record.snapshot) : record.snapshot;
      if (this.#guardWrites) {
        this.#opened.set(id, { id, name: record.name, updatedAt: record.updatedAt, revision: revisionOf(record) });
      }
      return snapshot;
    };
    return this.#guardWrites ? this.#queue.enqueue(read) : read();
  }

  async list(): Promise<LocalDocumentMetadata[]> {
    const database = await this.open();
    const records = await requestResult(
      database
        .transaction(DOCUMENTS_STORE, 'readonly')
        .objectStore(DOCUMENTS_STORE)
        .getAll() as IDBRequest<Array<StoredDocument<T>>>,
    );
    return records
      .map(record => {
        const { id, name, updatedAt } = record;
        return this.#guardWrites ? { id, name, updatedAt, revision: revisionOf(record) } : { id, name, updatedAt };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** For an unopened document, pass the revision the user saw in list(). */
  async delete(id: string, expectedRevision?: string): Promise<void> {
    const remove = () => this.change(id, null, { expectedRevision });
    return this.#guardWrites ? this.#queue.enqueue(remove) : remove();
  }

  async saveVersion(
    documentId: string,
    name: string,
    snapshot: T,
  ): Promise<LocalDocumentVersionMetadata> {
    const metadata: LocalDocumentVersionMetadata = {
      id: versionId(),
      documentId,
      name,
      savedAt: new Date().toISOString(),
    };
    const record: StoredDocumentVersion<T> = plain({ ...metadata, snapshot });
    const database = await this.open();
    const transaction = database.transaction(VERSIONS_STORE, 'readwrite');
    transaction.objectStore(VERSIONS_STORE).put(record);
    await transactionDone(transaction);
    return metadata;
  }

  async listVersions(
    documentId: string,
  ): Promise<LocalDocumentVersionMetadata[]> {
    const database = await this.open();
    const request = database
      .transaction(VERSIONS_STORE, 'readonly')
      .objectStore(VERSIONS_STORE)
      .index(DOCUMENT_ID_INDEX)
      .getAll(documentId) as IDBRequest<Array<StoredDocumentVersion<T>>>;
    const records = await requestResult(request);
    return records
      .map(({ id, documentId: storedDocumentId, name, savedAt }) => ({
        id,
        documentId: storedDocumentId,
        name,
        savedAt,
      }))
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async loadVersion(id: string): Promise<T | null> {
    const database = await this.open();
    const record = await requestResult(
      database
        .transaction(VERSIONS_STORE, 'readonly')
        .objectStore(VERSIONS_STORE)
        .get(id) as IDBRequest<StoredDocumentVersion<T> | undefined>,
    );
    return record?.snapshot ?? null;
  }

  async deleteVersion(id: string): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(VERSIONS_STORE, 'readwrite');
    transaction.objectStore(VERSIONS_STORE).delete(id);
    await transactionDone(transaction);
  }

  /**
   * Creates a debounced autosave and by default schedules its first save immediately.
   * Call `schedule()` after later changes; `dispose()` cancels pending work.
   */
  autosave(
    documentId: string,
    getSnapshot: () => T,
    options: DocumentAutosaveOptions,
  ): DocumentAutosave {
    const debounceMs = Math.max(0, options.debounceMs);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const flush = async (): Promise<void> => {
      if (disposed) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const metadata = await this.saveRecord(documentId, documentId, getSnapshot(), () => !disposed);
      if (!disposed) options.onSaved?.(metadata);
    };
    const schedule = (): void => {
      if (disposed) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void flush().catch(() => {
          // Timer-driven autosave is best-effort; explicit flush reports errors.
        });
      }, debounceMs);
    };
    if (options.scheduleInitial !== false) schedule();
    return {
      schedule,
      flush,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
      },
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#database) {
      void this.#database
        .then((database) => database.close())
        .catch(() => {
          // A failed open has no resource to close.
        });
      this.#database = null;
    }
  }

  private async loadRecord(id: string): Promise<StoredDocument<T> | null> {
    const database = await this.open();
    const record = await requestResult(
      database
        .transaction(DOCUMENTS_STORE, 'readonly')
        .objectStore(DOCUMENTS_STORE)
        .get(id) as IDBRequest<StoredDocument<T> | undefined>,
    );
    return record ?? null;
  }

  private open(): Promise<IDBDatabase> {
    if (this.#disposed) {
      return Promise.reject(new Error('Document store disposed'));
    }
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable'));
    }
    if (this.#database) return this.#database;

    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let blocked = false;
      const request = indexedDB.open(this.#dbName, this.#version);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(DOCUMENTS_STORE)) {
          database.createObjectStore(DOCUMENTS_STORE, { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains(VERSIONS_STORE)) {
          const versions = database.createObjectStore(VERSIONS_STORE, {
            keyPath: 'id',
          });
          versions.createIndex(DOCUMENT_ID_INDEX, 'documentId', {
            unique: false,
          });
        }
      };
      request.onsuccess = () => {
        if (blocked || this.#disposed) {
          request.result.close();
          if (this.#disposed) reject(new Error('Document store disposed'));
          return;
        }
        resolve(request.result);
      };
      request.onerror = () =>
        reject(request.error ?? new Error('IndexedDB open failed'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('IndexedDB open blocked'));
      };
    });
    this.#database = opening;
    watchConnection(opening, () => {
      if (this.#database === opening) this.#database = null;
    });
    return opening;
  }
}
