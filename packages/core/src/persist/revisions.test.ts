import { describe, expect, it, vi } from 'vitest'
import { createWriteQueue, createDraftStore } from './revisions'

describe('recovery writes', () => {
  it('orders operations across failures and reports errors to their own callers', async () => {
    const writes = createWriteQueue()
    const calls: number[] = []
    const one = writes.enqueue(async () => { await Promise.resolve(); calls.push(1) })
    const two = writes.enqueue(async () => { calls.push(2); throw new Error('full') })
    const three = writes.enqueue(async () => calls.push(3))
    await expect(two).rejects.toThrow('full')
    await writes.idle()
    await one
    expect(await three).toBe(3)
    expect(calls).toEqual([1, 2, 3])
  })

  it('does not hang or leak a late database connection if an upgrade is blocked', async () => {
    const close = vi.fn()
    const request = { onblocked: () => {}, onsuccess: () => {}, result: { close } }
    vi.stubGlobal('indexedDB', { open: () => request })
    try {
      const read = createDraftStore('test').read()
      request.onblocked()
      await expect(read).rejects.toThrow(/blocked/)
      request.onsuccess()
      expect(close).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
