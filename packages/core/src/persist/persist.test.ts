import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDbHistoryPersistence, persisted } from './index';

describe('persisted', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('works in memory if the browser denies access to the storage getter', () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', undefined);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Denied', 'SecurityError'); },
    });
    const value = persisted('setting', 1);
    value.set(2);
    expect(value.get()).toBe(2);
    value.dispose();
  });

  it('does not overwrite saved data after a failed read', () => {
    const setItem = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('temporary read failure'); },
      setItem,
    });
    const value = persisted('setting', 1);
    expect(setItem).not.toHaveBeenCalled();
    value.set(2);
    expect(setItem).toHaveBeenCalledWith('setting', '2');
    value.dispose();
  });

  it('only writes initial values for missing keys', () => {
    const setItem = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'saved' ? '3' : null,
      setItem,
    });
    expect(persisted('saved', 1).get()).toBe(3);
    expect(persisted('missing', 2).get()).toBe(2);
    expect(setItem.mock.calls).toEqual([['missing', '2']]);
  });

  it('acts as a framework-free store when localStorage is unavailable', () => {
    const value = persisted('test.setting', 1);
    const seen: number[] = [];
    const unsubscribe = value.subscribe((next) => seen.push(next));
    value.set(2);
    value.update((next) => next + 3);
    unsubscribe();
    value.set(10);

    expect(value.get()).toBe(10);
    expect(seen).toEqual([1, 2, 5]);
    value.dispose();
  });

  it('stops updates and notifications after disposal', () => {
    const value = persisted('test.disposed', 'before');
    const listener = vi.fn();
    value.subscribe(listener);
    value.dispose();
    value.set('after');
    expect(value.get()).toBe('before');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('IndexedDbHistoryPersistence', () => {
  it('reports unavailable IndexedDB as a rejected recoverable operation', async () => {
    const persistence = new IndexedDbHistoryPersistence();
    await expect(persistence.load('doc')).rejects.toThrow('IndexedDB is unavailable');
    persistence.dispose();
  });

  it('rejects operations after disposal without touching browser globals', async () => {
    const persistence = new IndexedDbHistoryPersistence();
    persistence.dispose();
    await expect(persistence.delete('doc')).rejects.toThrow('Persistence disposed');
  });
});
