/** Order reads, writes and deletes without poisoning the next operation on failure. */
export function createWriteQueue() {
  let tail = Promise.resolve()
  return {
    enqueue<T>(operation: () => Promise<T>): Promise<T> {
      const result = tail.then(operation)
      tail = result.then(() => undefined, () => undefined)
      return result
    },
    idle: () => tail,
  }
}

export interface DraftHeader<Summary> {
  revision: number
  summary: Summary
}

export class DraftConflictError extends Error {
  constructor() {
    super('Another editor saved a newer draft.')
    this.name = 'DraftConflictError'
  }
}

/**
 * One recovery slot per database. Applications own the payload format.
 * Storing the header separately avoids cloning the document to check a revision.
 * Compare and replace in a single transaction, including across browser tabs.
 */
export function createDraftStore<Summary>(name: string, timeoutMs = 5000) {
  type Header = DraftHeader<Summary>
  const storeName = 'draft'
  function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      let expired = false
      const fail = (error: Error) => {
        expired = true
        clearTimeout(timer)
        reject(error)
      }
      const timer = setTimeout(() => fail(new Error('Draft database did not open')), timeoutMs)
      request.onblocked = () => fail(new Error('Draft database upgrade blocked'))
      request.onerror = () => fail(request.error ?? new Error('Failed to open draft database'))
      request.onupgradeneeded = () => request.result.createObjectStore(storeName)
      request.onsuccess = () => {
        clearTimeout(timer)
        const db = request.result
        if (expired) return db.close()
        db.onversionchange = () => db.close()
        resolve(db)
      }
    })
  }

  async function transaction<T>(
    mode: IDBTransactionMode,
    perform: (store: IDBObjectStore, header: Header | undefined) => () => T,
  ): Promise<T> {
    const db = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const request = store.get('header')
        let result: () => T
        let failure: unknown
        const timer = setTimeout(() => {
          try {
            tx.abort()
            reject(new Error('Draft transaction timed out'))
          } catch { /* A commit is already completing. Its result still matters. */ }
        }, timeoutMs)
        request.onsuccess = () => {
          try {
            result = perform(store, request.result)
          } catch (error) {
            failure = error
            tx.abort()
          }
        }
        tx.oncomplete = () => {
          clearTimeout(timer)
          try { resolve(result()) } catch (error) { reject(error) }
        }
        tx.onabort = () => {
          clearTimeout(timer)
          reject(failure ?? tx.error ?? new Error('Draft transaction aborted'))
        }
      })
    } finally {
      db.close()
    }
  }

  return {
    read() {
      return transaction('readonly', (store, header) => {
        const body = store.get('payload')
        return () => {
          if (!header && body.result === undefined) return null
          if (!header || typeof body.result !== 'string' || !Number.isSafeInteger(header.revision) || header.revision < 1) {
            throw new Error('Incomplete draft')
          }
          return { ...header, payload: body.result as string }
        }
      })
    },
    /** Pass the last acknowledged revision, or zero for a new slot. */
    write(expected: number, summary: Summary, payload: string, preserveUnreadable = false) {
      return transaction('readwrite', (store, current) => {
        if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER ||
            (current ? current.revision !== expected || expected === 0 : expected !== 0)) {
          throw new DraftConflictError()
        }
        if (preserveUnreadable && current) {
          const old = store.get('payload')
          old.onsuccess = () => store.put({ ...current, payload: old.result }, 'unreadable-' + expected)
        }
        const header = { revision: expected + 1, summary }
        if (!current) {
          // An unreadable slot might have a body but no header. Never
          // overwrite it on an attempted first save after a failed read.
          store.add(payload, 'payload')
          store.add(header, 'header')
        } else {
          store.put(payload, 'payload')
          store.put(header, 'header')
        }
        return () => header
      })
    },
  }
}
