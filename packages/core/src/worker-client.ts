export interface WorkerRequestOptions<Progress> {
  signal?: AbortSignal
  transfer?: Transferable[]
  onProgress?: (progress: Progress) => void
  timeoutMs?: number
}

type Response<T, P> = { result: T } | { progress: P } | { error: string }

/**
 * A single-flight client for dedicated workers with one terminal reply per
 * request. Sequential requests reuse the worker. Superseding a request kills
 * the busy worker so that CPU work stops even inside synchronous geometry.
 * Use @atelier/sim's solve hosts for multiplexed or stateful solver sessions.
 */
export function createWorkerClient<Result, Progress = never>(
  spawn: () => Worker,
  failure = 'The background worker stopped.',
) {
  let worker: Worker | undefined
  let cancel: (() => void) | undefined
  let closed = false

  function stop() {
    worker?.terminate()
    worker = undefined
  }
  function dispose() {
    closed = true
    cancel?.()
    stop()
  }
  function request(input: unknown, options: WorkerRequestOptions<Progress> = {}): Promise<Result> {
    const { signal, transfer, onProgress, timeoutMs } = options
    if (closed || signal?.aborted) return Promise.reject(new DOMException('Request cancelled', 'AbortError'))
    cancel?.()
    return new Promise<Result>((resolve, reject) => {
      const active = worker ??= spawn()
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (complete: () => void, terminate = false) => {
        if (cancel !== abort) return
        cancel = undefined
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        active.onmessage = active.onerror = active.onmessageerror = null
        if (terminate) stop()
        complete()
      }
      const fail = (error: unknown) => finish(() => reject(error), true)
      const abort = () => fail(new DOMException('Request cancelled', 'AbortError'))
      cancel = abort
      active.onmessage = ({ data }: MessageEvent<Response<Result, Progress>>) => {
        if (cancel !== abort) return
        try {
          if (data && 'error' in data && data.error) fail(new Error(data.error))
          else if (data && 'result' in data) finish(() => resolve(data.result))
          else if (data && 'progress' in data) onProgress?.(data.progress)
          else fail(new Error('Unexpected worker response'))
        } catch (error) { fail(error) }
      }
      active.onerror = active.onmessageerror = () => fail(new Error(failure))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) return abort()
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => fail(new DOMException('Worker timed out', 'TimeoutError')), timeoutMs)
      }
      try {
        if (transfer?.length) active.postMessage(input, transfer)
        else active.postMessage(input)
      } catch (error) { fail(error) }
    })
  }
  return { request, dispose }
}
