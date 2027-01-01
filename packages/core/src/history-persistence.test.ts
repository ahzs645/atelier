import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDoc } from './doc';
import { History, type HistoryPersistence } from './history';

const doc = (id: string, count: number) => createDoc({ count }, { id });
const saved = (id: string) => ({
  undo: [{ doc: doc(id, 3), label: 'Restored', at: 1 }],
  redo: [],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}
function store(): HistoryPersistence<unknown> {
  return { load: async () => null, save: async () => {}, delete: async () => {} };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('history during document changes', () => {
  it.each(['edit', 'reset', 'dispose'])('ignores a restore that arrives after %s', async action => {
    const read = deferred<ReturnType<typeof saved>>();
    const history = new History({ persist: { ...store(), load: () => read.promise } });
    const loading = history.bind('bag');
    await Promise.resolve();
    if (action === 'edit') history.push(doc('bag', 7), 'New work');
    else if (action === 'reset') history.reset();
    else history.dispose();
    read.resolve(saved('bag'));
    expect(await loading).toBe(false);
    expect(history.labels).toEqual(action === 'edit' ? ['New work'] : []);
    history.dispose();
  });

  it('never installs a previous document after the current restore resolved', async () => {
    const first = deferred<ReturnType<typeof saved>>();
    const save = vi.fn(store().save);
    const history = new History({
      persist: { ...store(), save, load: async id => id === 'bag' ? first.promise : saved(id) },
    });
    const loading = history.bind('bag');
    await Promise.resolve();
    expect(await history.bind('belt')).toBe(true);
    first.resolve(saved('bag'));
    expect(await loading).toBe(false);
    await vi.advanceTimersByTimeAsync(800);
    expect(save).not.toHaveBeenCalled();
    expect(history.undo(doc('belt', 8))?.meta.id).toBe('belt');
    history.dispose();
  });

  it('captures an outstanding save before binding an empty document', async () => {
    const save = vi.fn(store().save);
    const history = new History({ persist: { ...store(), save } });
    await history.bind('bag');
    history.push(doc('bag', 0), 'Add');
    history.push(doc('bag', 1), 'Move');
    history.undo(doc('bag', 2));
    await history.bind('belt');
    expect(history.labels).toEqual([]);
    expect(history.redoLabel).toBeNull();
    history.push(doc('belt', 0), 'Move');
    await vi.advanceTimersByTimeAsync(800);
    expect(save.mock.calls.map(([id, undo, redo]) => [
      id, undo.map(entry => entry.doc.meta.id), redo.map(entry => entry.doc.meta.id),
    ])).toEqual([['bag', ['bag'], ['bag']], ['belt', ['belt'], []]]);
    history.dispose();
  });

  it('finishes slow writes in order before reopening the same document', async () => {
    const gate = deferred<void>();
    let committed: string[] = [];
    const persist = store();
    const save = vi.fn<HistoryPersistence<unknown>['save']>(async (_id, undo) => {
      if (undo.length === 1) await gate.promise;
      committed = undo.map(entry => entry.label);
    });
    const read = vi.fn(persist.load);
    const history = new History({ persist: { ...persist, load: read, save } });
    await history.bind('bag');
    history.push(doc('bag', 0), 'One');
    await vi.advanceTimersByTimeAsync(800);
    history.push(doc('bag', 1), 'Two');
    await vi.advanceTimersByTimeAsync(800);
    const loading = history.bind('bag');
    expect(save).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    gate.resolve();
    await loading;
    expect(committed).toEqual(['One', 'Two']);
    expect(read).toHaveBeenCalledTimes(2);
    history.dispose();
  });

  it('keeps unsaved undo points after quota failure and retries on the next bind', async () => {
    let record: Awaited<ReturnType<HistoryPersistence<unknown>['load']>> = saved('bag');
    const save = vi.fn<HistoryPersistence<unknown>['save']>(async (_id, undo, redo) => {
      record = { undo, redo };
    }).mockRejectedValueOnce(new Error('quota full'));
    const load = vi.fn(async () => record);
    const onError = vi.fn();
    const history = new History({ persist: { ...store(), save, load }, onError });
    expect(await history.bind('bag')).toBe(true);
    history.push(doc('bag', 4), 'Fresh edit');
    expect(await history.bind('bag')).toBe(false);
    expect(history.labels).toEqual(['Restored', 'Fresh edit']);
    expect(onError).toHaveBeenCalledWith('Failed to persist history: quota full');
    expect(load).toHaveBeenCalledTimes(1);
    expect(await history.bind('bag')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(history.labels).toEqual(['Restored', 'Fresh edit']);
    history.dispose();
  });

  it('keeps another document usable and retries after a slow save fails', async () => {
    const gate = deferred<void>();
    const save = vi.fn(store().save).mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('storage full');
    });
    const onError = vi.fn();
    const history = new History({
      persist: { ...store(), save, load: async id => id === 'bag' ? null : saved(id) },
      onError,
    });
    await history.bind('bag');
    history.push(doc('bag', 0), 'One');
    await vi.advanceTimersByTimeAsync(800);
    history.push(doc('bag', 1), 'Two');
    expect(await history.bind('belt')).toBe(true);
    expect(history.undoLabel).toBe('Restored');
    expect(save).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith('Failed to persist history: storage full');
    expect(save.mock.calls[1][1].map(entry => entry.label)).toEqual(['One', 'Two']);
    history.dispose();
  });

  it('keeps an undo point when a fresh edit follows Undo with the same label', () => {
    const history = new History();
    history.push(doc('bag', 0), 'Add');
    history.push(doc('bag', 1), 'Move');
    const previous = history.undo(doc('bag', 2))!;
    history.push(previous, 'Move');
    expect(history.undo(doc('bag', 3))).toBe(previous);
    history.dispose();
  });

  it('honours zero limits on restore and persistence', async () => {
    const save = vi.fn(store().save);
    const persist = { ...store(), save, load: async () => saved('bag') };
    const disabled = new History({ persist, limit: 0 });
    expect(await disabled.bind('bag')).toBe(false);
    expect(disabled.undoLabel).toBeNull();
    disabled.dispose();
    const history = new History({ persist, persistLimit: 0 });
    await history.bind('bag');
    history.push(doc('bag', 4), 'Move');
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledWith('bag', [], []);
    history.dispose();
  });
});
