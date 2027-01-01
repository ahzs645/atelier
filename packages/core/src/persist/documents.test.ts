import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDoc } from '../doc';
import { IndexedDbHistoryPersistence, LocalDocumentStore } from './index';

interface StoreState {
  keyPath: string;
  records: Map<IDBValidKey, unknown>;
  indexes: Map<string, string>;
}

class MemoryRequest<T> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  succeed(result: T): void {
    this.result = result;
    this.onsuccess?.(new Event('success'));
  }
}

class MemoryTransaction {
  error: DOMException | null = null;
  oncomplete: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onabort: ((event: Event) => void) | null = null;
  #pending = 0;

  constructor(readonly stores: Map<string, StoreState>) {}

  abort(): void {
    this.onabort?.(new Event('abort'));
  }

  objectStore(name: string): IDBObjectStore {
    const state = this.stores.get(name);
    if (!state) throw new Error(`Missing object store ${name}`);
    return new MemoryObjectStore(state, this) as unknown as IDBObjectStore;
  }

  run<T>(operation: () => T): IDBRequest<T> {
    const request = new MemoryRequest<T>();
    this.#pending += 1;
    queueMicrotask(() => {
      request.succeed(operation());
      this.#pending -= 1;
      if (this.#pending === 0) {
        queueMicrotask(() => this.oncomplete?.(new Event('complete')));
      }
    });
    return request as unknown as IDBRequest<T>;
  }
}

class MemoryIndex {
  constructor(
    readonly state: StoreState,
    readonly transaction: MemoryTransaction,
    readonly keyPath: string,
  ) {}

  getAll(key?: IDBValidKey): IDBRequest<unknown[]> {
    return this.transaction.run(() =>
      [...this.state.records.values()].filter((value) => {
        if (key === undefined) return true;
        const record = value as Record<string, unknown>;
        return record[this.keyPath] === key;
      }),
    );
  }
}

class MemoryObjectStore {
  constructor(
    readonly state: StoreState,
    readonly transaction: MemoryTransaction,
  ) {}

  createIndex(name: string, keyPath: string): IDBIndex {
    this.state.indexes.set(name, keyPath);
    return new MemoryIndex(
      this.state,
      this.transaction,
      keyPath,
    ) as unknown as IDBIndex;
  }

  index(name: string): IDBIndex {
    const keyPath = this.state.indexes.get(name);
    if (!keyPath) throw new Error(`Missing index ${name}`);
    return new MemoryIndex(
      this.state,
      this.transaction,
      keyPath,
    ) as unknown as IDBIndex;
  }

  put(value: unknown): IDBRequest<IDBValidKey> {
    return this.transaction.run(() => {
      const record = value as Record<string, unknown>;
      const key = record[this.state.keyPath] as IDBValidKey;
      this.state.records.set(key, value);
      return key;
    });
  }

  get(key: IDBValidKey): IDBRequest<unknown> {
    return this.transaction.run(() => this.state.records.get(key));
  }

  getAll(): IDBRequest<unknown[]> {
    return this.transaction.run(() => [...this.state.records.values()]);
  }

  delete(key: IDBValidKey): IDBRequest<undefined> {
    return this.transaction.run(() => {
      this.state.records.delete(key);
      return undefined;
    });
  }
}

class MemoryDatabase {
  readonly stores = new Map<string, StoreState>();
  onversionchange: ((event: Event) => void) | null = null;

  get objectStoreNames(): Pick<DOMStringList, 'contains'> {
    return { contains: (name) => this.stores.has(name) };
  }

  createObjectStore(
    name: string,
    options?: IDBObjectStoreParameters,
  ): IDBObjectStore {
    const state: StoreState = {
      keyPath: String(options?.keyPath ?? 'id'),
      records: new Map(),
      indexes: new Map(),
    };
    this.stores.set(name, state);
    return new MemoryObjectStore(
      state,
      new MemoryTransaction(this.stores),
    ) as unknown as IDBObjectStore;
  }

  transaction(): IDBTransaction {
    return new MemoryTransaction(this.stores) as unknown as IDBTransaction;
  }

  close(): void {}
}

class MemoryOpenRequest extends MemoryRequest<IDBDatabase> {
  onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null = null;
  onblocked: ((event: Event) => void) | null = null;
}

class MemoryIndexedDb {
  readonly databases = new Map<string, MemoryDatabase>();

  open(name: string): IDBOpenDBRequest {
    const request = new MemoryOpenRequest();
    queueMicrotask(() => {
      let database = this.databases.get(name);
      const upgrade = database === undefined;
      if (!database) {
        database = new MemoryDatabase();
        this.databases.set(name, database);
      }
      request.result = database as unknown as IDBDatabase;
      if (upgrade) {
        request.onupgradeneeded?.(
          new Event('upgradeneeded') as IDBVersionChangeEvent,
        );
      }
      request.succeed(database as unknown as IDBDatabase);
    });
    return request as unknown as IDBOpenDBRequest;
  }
}

interface TestDocument {
  value: number;
  nested?: { label: string };
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new MemoryIndexedDb() as unknown as IDBFactory);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(['documents', 'history'])('%s connections', kind => {
  const createStore = () => kind === 'history'
    ? new IndexedDbHistoryPersistence()
    : new LocalDocumentStore<TestDocument>();

  it('can retry after a blocked open and closes its late connection', async () => {
    const blocked = new MemoryOpenRequest();
    const open = vi.spyOn(indexedDB, 'open')
      .mockReturnValueOnce(blocked as unknown as IDBOpenDBRequest);
    const store = createStore();
    const loading = store.load('doc-1');
    blocked.onblocked?.(new Event('blocked'));
    await expect(loading).rejects.toThrow('blocked');
    expect(await store.load('doc-1')).toBeNull();
    const stale = new MemoryDatabase();
    const close = vi.spyOn(stale, 'close');
    blocked.succeed(stale as unknown as IDBDatabase);
    expect(close).toHaveBeenCalledOnce();
    expect(await store.load('doc-1')).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it.each(['versionchange', 'close'])('reopens after %s', async event => {
    const open = vi.spyOn(indexedDB, 'open');
    const store = createStore();
    await store.load('doc-1');
    const database = (open.mock.results[0].value as IDBOpenDBRequest).result;
    const close = vi.spyOn(database, 'close');
    if (event === 'versionchange') {
      database.onversionchange?.(new Event(event) as IDBVersionChangeEvent);
      expect(close).toHaveBeenCalledOnce();
    } else {
      database.onclose?.(new Event(event));
    }
    expect(await store.load('doc-1')).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    store.dispose();
  });
});

it('captures history entries before another edit while opening', async () => {
  const store = new IndexedDbHistoryPersistence<TestDocument>();
  const doc = createDoc({ value: 1 }, { id: 'doc-1' });
  const saving = store.save('doc-1', [{ doc, label: 'Move', at: 1 }], []);
  doc.content.value = 2;
  await saving;
  expect((await store.load('doc-1'))?.undo[0].doc.content).toEqual({ value: 1 });
  store.dispose();
});

describe('LocalDocumentStore', () => {
  it('reports a failed flush and allows a retry', async () => {
    const store = new LocalDocumentStore<TestDocument>();
    await store.save('doc-1', 'Before', { value: 1 });
    const autosave = store.autosave('doc-1', () => ({ value: 2 }), { debounceMs: 1000 });
    vi.spyOn(MemoryObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    await expect(autosave.flush()).rejects.toThrow('Storage full');
    expect(await store.load('doc-1')).toEqual({ value: 1 });
    await autosave.flush();
    expect(await store.load('doc-1')).toEqual({ value: 2 });
    autosave.dispose();
    store.dispose();
  });

  it('captures a document and its named version before another edit', async () => {
    const store = new LocalDocumentStore<TestDocument>();
    const snapshot = { value: 1 };
    const saving = store.save('doc-1', 'First', snapshot);
    const version = store.saveVersion('doc-1', 'Before edit', snapshot);
    snapshot.value = 2;
    await saving;
    const { id } = await version;
    expect(await store.load('doc-1')).toEqual({ value: 1 });
    expect(await store.loadVersion(id)).toEqual({ value: 1 });
    store.dispose();
  });

  it('takes the snapshot at flush even if the document changes during open', async () => {
    const store = new LocalDocumentStore<TestDocument>();
    const snapshot = { value: 1 };
    const autosave = store.autosave('doc-1', () => snapshot, { debounceMs: 1000 });
    const saving = autosave.flush();
    snapshot.value = 2;
    await saving;
    expect(await store.load('doc-1')).toEqual({ value: 1 });
    autosave.dispose();
    store.dispose();
  });

  it.each(['save', 'delete'])('keeps a later explicit %s during autosave', async action => {
    const store = new LocalDocumentStore<TestDocument>();
    await store.save('doc-1', 'First', { value: 1 });
    const autosave = store.autosave('doc-1', () => ({ value: 2 }), { debounceMs: 1000 });
    const saving = autosave.flush();
    // Let the autosave transaction start but leave its name lookup pending.
    await Promise.resolve();
    if (action === 'save') await store.save('doc-1', 'Renamed', { value: 3 });
    else await store.delete('doc-1');
    await saving;
    expect(await store.load('doc-1')).toEqual(action === 'save' ? { value: 3 } : null);
    if (action === 'save') expect(await store.list()).toMatchObject([{ name: 'Renamed' }]);
    autosave.dispose();
    store.dispose();
  });

  it('saves, lists, loads, and deletes documents', async () => {
    const store = new LocalDocumentStore<TestDocument>({
      dbName: 'documents-crud',
    });
    const metadata = await store.save('doc-1', 'First', {
      value: 1,
      nested: { label: 'saved' },
    });

    expect(metadata).toMatchObject({ id: 'doc-1', name: 'First' });
    expect(await store.load('doc-1')).toEqual({
      value: 1,
      nested: { label: 'saved' },
    });
    expect(await store.list()).toEqual([metadata]);

    await store.delete('doc-1');
    expect(await store.load('doc-1')).toBeNull();
    store.dispose();
  });

  it('saves, lists, loads, and deletes named versions', async () => {
    const store = new LocalDocumentStore<TestDocument>({
      dbName: 'document-versions',
    });
    const first = await store.saveVersion(
      'doc-1',
      'Before edit',
      { value: 1 },
    );
    const second = await store.saveVersion(
      'doc-1',
      'After edit',
      { value: 2 },
    );
    await store.saveVersion('doc-2', 'Other document', { value: 3 });

    expect((await store.listVersions('doc-1')).map((item) => item.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(await store.loadVersion(second.id)).toEqual({ value: 2 });

    await store.deleteVersion(second.id);
    expect(await store.loadVersion(second.id)).toBeNull();
    store.dispose();
  });

  it('debounces autosave and preserves an existing document name', async () => {
    vi.useFakeTimers();
    const store = new LocalDocumentStore<TestDocument>({
      dbName: 'document-autosave',
    });
    await store.save('doc-1', 'Named document', { value: 0 });
    let value = 1;
    const getSnapshot = vi.fn(() => ({ value }));
    const autosave = store.autosave('doc-1', getSnapshot, {
      debounceMs: 50,
    });

    value = 2;
    autosave.schedule();
    await vi.advanceTimersByTimeAsync(49);
    expect(getSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1));

    expect(await store.load('doc-1')).toEqual({ value: 2 });
    expect(await store.list()).toMatchObject([
      { id: 'doc-1', name: 'Named document' },
    ]);
    autosave.dispose();
    store.dispose();
  });

  it('cancels a pending autosave on dispose', async () => {
    vi.useFakeTimers();
    const store = new LocalDocumentStore<TestDocument>({
      dbName: 'document-autosave-dispose',
    });
    const getSnapshot = vi.fn(() => ({ value: 1 }));
    const autosave = store.autosave('doc-1', getSnapshot, {
      debounceMs: 20,
    });

    autosave.dispose();
    await vi.advanceTimersByTimeAsync(20);
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(await store.load('doc-1')).toBeNull();
    store.dispose();
  });
});

describe('guarded document sessions', () => {
  const session = () => new LocalDocumentStore<TestDocument>({ guardWrites: true });
  it('rejects a competing save even after refreshing the list, then permits an explicit reload', async () => {
    const a = session(), b = session();
    await a.save('doc', 'Carton', { value: 1 });
    expect(await b.load('doc')).toEqual({ value: 1 });
    await a.save('doc', 'Carton', { value: 2 });
    expect((await b.list())[0].revision).toBeDefined();
    await expect(b.save('doc', 'Carton', { value: 3 })).rejects.toMatchObject({ name: 'DraftConflictError' });
    expect(await b.load('doc')).toEqual({ value: 2 });
    await b.save('doc', 'Carton', { value: 4 });
    expect(await a.load('doc')).toEqual({ value: 4 });
  });

  it('keeps the previous guard when a new revision cannot be decoded', async () => {
    const a = session(), b = session();
    await a.save('doc', 'Draft', { value: 0 });
    await b.load('doc');
    await a.save('doc', 'Draft', { value: 1 });
    await expect(b.load('doc', () => { throw new Error('Unsupported file'); })).rejects.toThrow('Unsupported file');
    await expect(b.save('doc', 'Draft', { value: 2 })).rejects.toMatchObject({ name: 'DraftConflictError' });
    expect(await a.load('doc')).toEqual({ value: 1 });
  });

  it('captures queued saves immediately and keeps a pending rename during autosave', async () => {
    const store = session();
    await store.save('doc', 'First', { value: 0 });
    const snapshot = { value: 1 };
    const saving = store.save('doc', 'Second', snapshot);
    snapshot.value = 2;
    await saving;
    expect(await store.load('doc')).toEqual({ value: 1 });

    const renamed = store.save('doc', 'Third', snapshot);
    const binding = store.autosave('doc', () => snapshot, { debounceMs: 1000 });
    const flushed = binding.flush();
    snapshot.value = 3;
    await Promise.all([renamed, flushed]);
    expect(await store.load('doc')).toEqual({ value: 2 });
    expect(await store.list()).toMatchObject([{ name: 'Third' }]);
    binding.dispose();
    store.dispose();
  });

  it.each([false, true])('publishes only committed metadata (guardWrites: %s)', async guardWrites => {
    const a = new LocalDocumentStore<TestDocument>({ guardWrites });
    await a.save('doc', 'Carton', { value: 0 });
    const saved: unknown[] = [];
    const binding = a.autosave('doc', () => ({ value: 1 }), {
      debounceMs: 1, scheduleInitial: false, onSaved: metadata => saved.push(metadata),
    });
    await binding.flush();
    binding.dispose();
    expect(saved).toEqual(await a.list());
    expect(saved[0]).not.toHaveProperty('snapshot');
  });

  it('prevents stale deletion and stale resurrection while allowing deletion from a current listing', async () => {
    const a = session(), b = session();
    const saved = await a.save('doc', 'First', { value: 1 });
    await a.save('doc', 'First', { value: 2 });
    await expect(b.delete('doc', saved.revision)).rejects.toMatchObject({ name: 'DraftConflictError' });
    await b.delete('doc', (await b.list())[0].revision);
    await expect(a.save('doc', 'First', { value: 3 })).rejects.toMatchObject({ name: 'DraftConflictError' });
    expect(await b.list()).toEqual([]);
    await a.save('copy', 'Independent', { value: 3 });
    expect(await b.load('copy')).toEqual({ value: 3 });
  });

  it('opens legacy documents, serializes local writes and guards timer-driven snapshots', async () => {
    const old = new LocalDocumentStore<TestDocument>();
    await old.save('doc', 'Legacy', { value: 0 });
    const a = session(), b = session();
    await expect(a.save('doc', 'Legacy', { value: 1 })).rejects.toMatchObject({ name: 'DraftConflictError' });
    await a.load('doc');
    await b.load('doc');
    const previous = (await b.list())[0];
    const watcher = b.autosave('doc', () => ({ value: 4 }), { debounceMs: 0, scheduleInitial: false });
    await new Promise(resolve => setTimeout(resolve, 1));
    expect((await b.list())[0]).toEqual(previous);
    await Promise.all([a.save('doc', 'Legacy', { value: 1 }), a.save('doc', 'Legacy', { value: 2 })]);
    await expect(watcher.flush()).rejects.toMatchObject({ name: 'DraftConflictError' });
    expect(await old.load('doc')).toEqual({ value: 2 });
    watcher.dispose();
  });
});
