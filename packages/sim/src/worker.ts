import type { SolverContext } from "./runner";
import type {
  SteadySolverPlugin,
  SteadySolverSession,
} from "./steady";

export type SolveWorkerClientMessage<TInput, TQuery> =
  | { type: "prepare"; input: TInput }
  | { type: "solve"; requestId: number; query: TQuery }
  | { type: "cancel"; requestId: number }
  | { type: "dispose" };

export type SolveWorkerServerMessage<TResult, TProgress> =
  | { type: "ready" }
  | { type: "progress"; requestId: number; progress: TProgress }
  | { type: "result"; requestId: number; result: TResult }
  | { type: "error"; requestId?: number; message: string };

export interface SolveWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onmessageerror?: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface SolveWorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onmessageerror?: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface WorkerSteadySolverPluginOptions<TQuery> {
  id: string;
  createWorker: () => SolveWorker;
  /**
   * `message` sends a cooperative cancel and always discards late responses.
   * `terminate` stops the worker immediately. The next solve starts a fresh one.
   */
  cancelMode?: "message" | "terminate";
  transferQuery?: (query: TQuery) => Transferable[];
  mapError?: (message: string) => Error;
}

interface WorkerPending<TResult, TProgress> {
  resolve: (result: TResult) => void;
  reject: (error: unknown) => void;
  onProgress?: (progress: TProgress) => void;
  removeAbortListener: () => void;
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

/**
 * Creates a worker-backed steady plugin using the engine's request-correlated
 * prepare/solve/progress/result/error protocol.
 */
export function createWorkerSteadySolverPlugin<
  TInput,
  TQuery,
  TResult,
  TProgress = never,
>(
  options: WorkerSteadySolverPluginOptions<TQuery>,
): SteadySolverPlugin<TInput, TQuery, TResult, TProgress> {
  return {
    id: options.id,
    backend: "worker",
    prepare: async (input, context) => {
      let worker: SolveWorker | null = null;
      let ready: Promise<void>;
      let rejectReady: ((error: unknown) => void) | undefined;
      let nextRequestId = 0;
      let disposed = false;
      const pending = new Map<number, WorkerPending<TResult, TProgress>>();
      const mapError = options.mapError ?? ((message: string) => new Error(message));

      const take = (id: number) => {
        const request = pending.get(id);
        pending.delete(id);
        request?.removeAbortListener();
        return request;
      };

      const stop = (error: unknown, dispose = false) => {
        const retired = worker;
        worker = null;
        rejectReady?.(error);
        rejectReady = undefined;
        for (const id of pending.keys()) take(id)?.reject(error);
        if (!retired) return;
        retired.onmessage = retired.onmessageerror = retired.onerror = null;
        if (dispose) {
          try {
            retired.postMessage({ type: "dispose" } satisfies SolveWorkerClientMessage<TInput, TQuery>);
          } catch { /* A stopped worker still needs terminating. */ }
        }
        retired.terminate();
      };

      const spawn = (): Promise<void> => {
        const nextWorker = options.createWorker();
        worker = nextWorker;
        return new Promise<void>((resolve, reject) => {
          rejectReady = reject;
          nextWorker.onmessage = (event) => {
            if (worker !== nextWorker) return;
            const message = event.data as SolveWorkerServerMessage<TResult, TProgress>;
            if (message.type === "ready") {
              rejectReady = undefined;
              resolve();
            } else if (message.type === "error") {
              const error = mapError(message.message);
              if (message.requestId === undefined) stop(error);
              else take(message.requestId)?.reject(error);
            } else if (message.type === "result") {
              take(message.requestId)?.resolve(message.result);
            } else if (message.type === "progress") {
              pending.get(message.requestId)?.onProgress?.(message.progress);
            }
          };
          nextWorker.onerror = (event) => {
            if (worker === nextWorker) stop(mapError(event.message || "Steady solver worker failed"));
          };
          nextWorker.onmessageerror = () => {
            if (worker === nextWorker) stop(mapError("Cannot read the steady solver worker response"));
          };
          try {
            nextWorker.postMessage({ type: "prepare", input } satisfies SolveWorkerClientMessage<TInput, TQuery>);
          } catch (error) {
            stop(error);
          }
        });
      };

      const signal = context.signal;
      if (signal?.aborted) throw signal.reason ?? abortError();
      ready = spawn();
      const abortStartup = () => stop(signal?.reason ?? abortError());
      signal?.addEventListener("abort", abortStartup, { once: true });
      try {
        if (signal?.aborted) abortStartup();
        await ready;
        if (signal?.aborted) throw signal.reason ?? abortError();
      } finally {
        signal?.removeEventListener("abort", abortStartup);
      }

      const session: SteadySolverSession<TQuery, TResult, TProgress> = {
        solve: async (query, solveOptions = {}) => {
          if (disposed) throw new Error("Steady solver worker disposed");
          const { signal, onProgress } = solveOptions;
          if (signal?.aborted) throw signal.reason ?? abortError();
          if (!worker) ready = spawn();
          const requestId = ++nextRequestId;
          return new Promise<TResult>((resolve, reject) => {
            let posted = false;
            const cancel = (reason: unknown) => {
              if (!take(requestId)) return;
              reject(reason);
              if (options.cancelMode === "terminate") {
                stop(abortError());
              } else if (posted) {
                try {
                  worker?.postMessage({ type: "cancel", requestId } satisfies SolveWorkerClientMessage<TInput, TQuery>);
                } catch (error) {
                  stop(error);
                }
              }
            };
            // Register before waiting for a replacement worker so cancellation
            // and disposal also settle queries that have not been posted yet.
            const onAbort = () => cancel(signal?.reason ?? abortError());
            pending.set(requestId, {
              resolve, reject,
              onProgress(progress) {
                try { onProgress?.(progress); }
                catch (error) { cancel(error); }
              },
              removeAbortListener: () => signal?.removeEventListener("abort", onAbort),
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            void ready.then(() => {
              if (!pending.has(requestId)) return;
              try {
                const transfer = options.transferQuery?.(query);
                if (!pending.has(requestId)) return;
                posted = true;
                worker?.postMessage(
                  { type: "solve", requestId, query } satisfies SolveWorkerClientMessage<TInput, TQuery>,
                  transfer,
                );
              } catch (error) {
                take(requestId)?.reject(error);
              }
            }, (error: unknown) => take(requestId)?.reject(error));
            if (signal?.aborted) onAbort();
          });
        },
        dispose: () => {
          if (disposed) return;
          disposed = true;
          stop(new Error("Steady solver worker disposed"), true);
        },
      };
      return session;
    },
  };
}

export interface ServeSteadySolverOptions<TResult> {
  context?: SolverContext;
  transferResult?: (result: TResult) => Transferable[];
}

/**
 * Installs the worker side of the steady solve protocol.
 *
 * Cancel messages abort the session signal cooperatively. A client using
 * terminate cancellation needs no special server behavior.
 */
export function serveSteadySolverPlugin<
  TInput,
  TQuery,
  TResult,
  TProgress = never,
>(
  scope: SolveWorkerScope,
  plugin: SteadySolverPlugin<TInput, TQuery, TResult, TProgress>,
  options: ServeSteadySolverOptions<TResult> = {},
): () => void {
  let session: SteadySolverSession<TQuery, TResult, TProgress> | null = null;
  const controllers = new Map<number, AbortController>();
  let disposed = false;

  const postError = (message: string, requestId?: number): void => {
    scope.postMessage({
      type: "error",
      ...(requestId === undefined ? {} : { requestId }),
      message,
    } satisfies SolveWorkerServerMessage<TResult, TProgress>);
  };

  scope.onmessageerror = () => {
    if (!disposed) postError("Cannot read the steady solver worker request");
  };
  scope.onmessage = (event) => {
    if (disposed) return;
    const message = event.data as SolveWorkerClientMessage<TInput, TQuery>;
    if (message.type === "prepare") {
      void Promise.resolve()
        .then(() => plugin.prepare(message.input, options.context ?? {}))
        .then((prepared) => {
          if (disposed) {
            prepared.dispose();
            return;
          }
          session?.dispose();
          session = prepared;
          scope.postMessage({
            type: "ready",
          } satisfies SolveWorkerServerMessage<TResult, TProgress>);
        })
        .catch((error: unknown) =>
          postError(error instanceof Error ? error.message : String(error)),
        );
      return;
    }
    if (message.type === "cancel") {
      controllers.get(message.requestId)?.abort();
      controllers.delete(message.requestId);
      return;
    }
    if (message.type === "dispose") {
      disposed = true;
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      session?.dispose();
      session = null;
      return;
    }
    const activeSession = session;
    if (!activeSession) {
      postError("Steady solver worker is not prepared", message.requestId);
      return;
    }
    const controller = new AbortController();
    controllers.set(message.requestId, controller);
    void Promise.resolve()
      .then(() =>
        activeSession.solve(message.query, {
          signal: controller.signal,
          onProgress: (progress) => {
            if (!controllers.has(message.requestId)) return;
            scope.postMessage({
              type: "progress",
              requestId: message.requestId,
              progress,
            } satisfies SolveWorkerServerMessage<TResult, TProgress>);
          },
        }),
      )
      .then((result) => {
        if (!controllers.has(message.requestId)) return;
        // Keep the request live until the transfer succeeds. A clone error
        // must reach the caller through the same correlated error path.
        scope.postMessage(
          {
            type: "result",
            requestId: message.requestId,
            result,
          } satisfies SolveWorkerServerMessage<TResult, TProgress>,
          options.transferResult?.(result),
        );
        controllers.delete(message.requestId);
      })
      .catch((error: unknown) => {
        if (!controllers.delete(message.requestId)) return;
        postError(
          error instanceof Error ? error.message : String(error),
          message.requestId,
        );
      });
  };

  return () => {
    disposed = true;
    scope.onmessage = scope.onmessageerror = null;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    session?.dispose();
    session = null;
  };
}
