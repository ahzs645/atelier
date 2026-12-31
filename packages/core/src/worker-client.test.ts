import { afterEach, expect, it, vi } from 'vitest'
import { createWorkerClient } from './worker-client'

function fixture() {
  const workers: Worker[] = []
  const spawn = vi.fn(() => {
    const worker = { postMessage: vi.fn(), terminate: vi.fn() } as unknown as Worker
    workers.push(worker)
    return worker
  })
  const reply = (i: number, data: unknown) => workers[i].onmessage?.({ data } as MessageEvent)
  const client = createWorkerClient<number, number>(spawn, 'Load failed')
  return { client, workers, spawn, reply }
}

afterEach(() => { vi.useRealTimers() })

it('starts lazily, forwards transfers and progress and reuses a finished worker', async () => {
  const { client, workers, spawn, reply } = fixture()
  expect(spawn).not.toHaveBeenCalled()
  const progress = vi.fn()
  const buffer = new ArrayBuffer(4)
  const pending = client.request(buffer, { onProgress: progress, transfer: [buffer] })
  expect(workers[0].postMessage).toHaveBeenCalledWith(buffer, [buffer])
  reply(0, { progress: 0 })
  expect(progress).toHaveBeenCalledWith(0)
  reply(0, { result: 1 })
  expect(await pending).toBe(1)
  const next = client.request(2)
  reply(0, { result: 0 })
  expect(await next).toBe(0)
  expect(spawn).toHaveBeenCalledOnce()
  client.dispose()
  client.dispose()
  expect(workers[0].terminate).toHaveBeenCalledOnce()
})

it('kills superseded work and ignores late progress, errors and results', async () => {
  const { client, workers, reply } = fixture()
  const progress = vi.fn()
  const first = client.request(1, { onProgress: progress })
  const stale = workers[0].onmessage!.bind(workers[0])
  const pending = client.request(2)
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  for (const data of [{ progress: 2 }, { error: 'late' }, { result: 1 }]) stale({ data } as MessageEvent)
  expect(progress).not.toHaveBeenCalled()
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  reply(1, { result: 2 })
  expect(await pending).toBe(2)
  client.dispose()
})

it('aborts, times out, fails closed on bad messages and can retry', async () => {
  vi.useFakeTimers()
  const { client, workers, reply } = fixture()
  const controller = new AbortController()
  const pending = client.request(1, { signal: controller.signal, timeoutMs: 100 })
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(vi.getTimerCount()).toBe(0)
  await expect(client.request(2, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  const slow = client.request(3, { timeoutMs: 100 })
  vi.advanceTimersByTime(100)
  await expect(slow).rejects.toMatchObject({ name: 'TimeoutError' })
  const broken = client.request(4)
  reply(2, { notAResult: 1 })
  await expect(broken).rejects.toThrow('Unexpected')
  const failed = client.request(5)
  workers[3].onerror?.({} as ErrorEvent)
  await expect(failed).rejects.toThrow('Load failed')
  const disposed = client.request(6)
  client.dispose()
  await expect(disposed).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.request(7)).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers).toHaveLength(5)
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce()
})
