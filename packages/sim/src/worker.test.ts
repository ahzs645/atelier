import { describe, expect, it, vi } from "vitest";
import {
  createWorkerSteadySolverPlugin,
  serveSteadySolverPlugin,
  type SolveWorker,
  type SolveWorkerScope,
} from "./worker";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

class TestWorker implements SolveWorker {
  onmessage: SolveWorker["onmessage"] = null;
  onerror: SolveWorker["onerror"] = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  postMessage = vi.fn<(message: unknown) => void>();
  terminate = vi.fn();

  send(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function fixture(cancelMode: "message" | "terminate" = "terminate", signal?: AbortSignal) {
  const workers: TestWorker[] = [];
  const plugin = createWorkerSteadySolverPlugin<null, string, string, number>({
    id: "trial",
    cancelMode,
    createWorker() {
      const worker = new TestWorker();
      workers.push(worker);
      return worker;
    },
  });
  const first = plugin.prepare(null, { signal });
  const worker = workers[0];
  return {
    workers, worker, first,
    ready() {
      worker.send({ type: "ready" });
      return first;
    },
  };
}

describe("steady solver workers", () => {
  it("reuses a healthy worker and waits for a new solve before replacing a canceled one", async () => {
    const { workers, worker, ready } = fixture();
    const session = await ready();
    const first = session.solve("first");
    await flush();
    worker.send({ type: "result", requestId: 1, result: "done" });
    expect(await first).toBe("done");
    const controller = new AbortController();
    const stopped = session.solve("stop", { signal: controller.signal });
    await flush();
    expect(workers).toHaveLength(1);
    controller.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(1);
    const next = session.solve("next");
    const replacement = workers[1];
    replacement.send({ type: "ready" });
    await flush();
    replacement.send({ type: "result", requestId: 3, result: "new" });
    await expect(next).resolves.toBe("new");
    session.dispose();
    expect(replacement.terminate).toHaveBeenCalledOnce();
  });

  it("ignores queued errors from retired workers", async () => {
    const { worker, workers, ready } = fixture();
    const session = await ready();
    const controller = new AbortController();
    const canceled = session.solve("old", { signal: controller.signal });
    await flush();
    const lateFailure = worker.onerror!;
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    const next = session.solve("new");
    workers[1].send({ type: "ready" });
    await flush();
    lateFailure({ message: "old failure" } as ErrorEvent);
    workers[1].send({ type: "result", requestId: 2, result: "new" });
    await expect(next).resolves.toBe("new");
    session.dispose();
  });

  it("aborts while preparing a replacement without waiting for ready", async () => {
    const { workers, ready } = fixture();
    const session = await ready();
    const first = new AbortController(), second = new AbortController();
    const canceled = session.solve("first", { signal: first.signal });
    await flush();
    first.abort();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    const rejected = vi.fn();
    void session.solve("second", { signal: second.signal }).catch(rejected);
    second.abort();
    await flush();
    expect(rejected.mock.calls[0]?.[0]).toMatchObject({ name: "AbortError" });
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    session.dispose();
  });

  it("cancels preparation and releases the worker even if it never reports ready", async () => {
    const controller = new AbortController();
    const { worker, first } = fixture("terminate", controller.signal);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.onmessage).toBeNull();
  });

  it("rejects a throwing progress callback and stops the affected worker", async () => {
    const { worker, ready } = fixture();
    const session = await ready();
    const problem = new Error("preview closed");
    const result = session.solve("pose", { onProgress() { throw problem; } });
    await flush();
    worker.send({ type: "progress", requestId: 1, progress: 1 });
    await expect(result).rejects.toBe(problem);
    expect(worker.terminate).toHaveBeenCalledOnce();
    session.dispose();
  });

  it("releases a failed startup", async () => {
    const failed = fixture();
    failed.worker.send({ type: "error", message: "prepare failed" });
    await expect(failed.first).rejects.toThrow("prepare failed");
    expect(failed.worker.terminate).toHaveBeenCalledOnce();
    expect(failed.worker.onmessage).toBeNull();
  });

  it("rejects a failed transfer without leaving an abort handler that cancels later work", async () => {
    const { worker, ready } = fixture();
    const session = await ready();
    const controller = new AbortController();
    worker.postMessage.mockImplementationOnce(() => { throw new Error("clone failed"); });
    await expect(session.solve("bad", { signal: controller.signal })).rejects.toThrow("clone failed");
    const later = session.solve("good");
    await flush();
    controller.abort();
    worker.send({ type: "result", requestId: 2, result: "ok" });
    await expect(later).resolves.toBe("ok");
    expect(worker.terminate).not.toHaveBeenCalled();
    session.dispose();
  });

  it("settles a request disposed immediately after solve, before it can post", async () => {
    const { worker, ready } = fixture();
    const session = await ready();
    const rejected = vi.fn();
    void session.solve("queued").catch(rejected);
    session.dispose();
    await flush();
    expect(rejected.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringMatching(/disposed/i) });
    expect(worker.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "solve" }), undefined);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("rejects unreadable responses and retries on a fresh worker", async () => {
    const { worker, workers, ready } = fixture();
    const session = await ready();
    const rejected = vi.fn();
    void session.solve("unreadable").catch(rejected);
    await flush();
    worker.onmessageerror?.({} as MessageEvent);
    await flush();
    expect(rejected).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
    const next = session.solve("retry");
    workers[1].send({ type: "ready" });
    await flush();
    workers[1].send({ type: "result", requestId: 2, result: "recovered" });
    expect(await next).toBe("recovered");
    session.dispose();
  });

  it("cooperatively cancels only the matching piece and ignores stale progress", async () => {
    const { worker, ready } = fixture("message");
    const session = await ready();
    const controller = new AbortController();
    const onProgress = vi.fn();
    const removed = session.solve("left", { signal: controller.signal, onProgress });
    const kept = session.solve("right", { onProgress });
    await flush();
    controller.abort();
    await expect(removed).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "cancel", requestId: 1 });
    worker.send({ type: "progress", requestId: 1, progress: 1 });
    worker.send({ type: "progress", requestId: 2, progress: 2 });
    worker.send({ type: "result", requestId: 1, result: "left" });
    worker.send({ type: "result", requestId: 2, result: "right" });
    expect(await kept).toBe("right");
    expect(onProgress.mock.calls).toEqual([[2]]);
    expect(worker.terminate).not.toHaveBeenCalled();
    session.dispose();
  });

  it("sends a correlated error if posting the result fails", async () => {
    const postMessage = vi.fn((message: unknown) => {
      if ((message as { type: string }).type === "result") throw new Error("invalid transfer list");
    });
    const scope: SolveWorkerScope = { onmessage: null, postMessage };
    const close = serveSteadySolverPlugin(scope, {
      id: "trial", backend: "cpu",
      prepare: async () => ({ solve: async () => "done", dispose() {} }),
    });
    scope.onmessage!({ data: { type: "prepare", input: null } } as MessageEvent);
    await flush();
    scope.onmessage!({ data: { type: "solve", requestId: 42, query: "test" } } as MessageEvent);
    await flush();
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "error", requestId: 42, message: "invalid transfer list",
    });
    close();
  });
});
