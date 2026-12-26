import type {
  BaseSimCommand,
  BaseSimConfig,
  SimModule,
} from '../sim/types.ts';
import type {
  HostToWorkerMessage,
  WorkerMessageEventLike,
  WorkerToHostMessage,
  WorkerTransferableLike,
} from './workerProtocol.ts';
import { WorkerRuntime } from './workerRuntime.ts';
import type { WorkerRuntimeOptions } from './workerRuntime.ts';

/** Minimal dedicated-worker global scope contract for startSimWorker(). */
export interface DedicatedWorkerScopeLike<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  postMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>,
  ): void;
  postMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>,
    transfer: WorkerTransferableLike[],
  ): void;
  addEventListener(
    type: 'message',
    listener: (
      event: WorkerMessageEventLike<
        HostToWorkerMessage<TConfig, TCmd, TQueryReq>
      >,
    ) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (
      event: WorkerMessageEventLike<
        HostToWorkerMessage<TConfig, TCmd, TQueryReq>
      >,
    ) => void,
  ): void;
}

/**
 * Bootstrap a SimModule inside a Web Worker global scope.
 * Called by an app worker entrypoint (e.g. `src/game/worker.ts`) so `@terribleturtles/ironstep/runtime` stays game-agnostic.
 */
export function startSimWorker<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
>(
  sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
  options?: WorkerRuntimeOptions<TCmd, TConfig>,
  scope?: DedicatedWorkerScopeLike<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >,
): WorkerRuntime<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes> {
  const resolvedScope =
    scope ??
    resolveDedicatedWorkerScope<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >();
  const runtime = new WorkerRuntime(sim, resolvedScope, options);

  const onMessage = (
    event: WorkerMessageEventLike<
      HostToWorkerMessage<TConfig, TCmd, TQueryReq>
    >,
  ): void => {
    runtime.handleMessage(event.data);
  };
  resolvedScope.addEventListener('message', onMessage);

  const baseDispose = runtime.dispose.bind(runtime);
  let listenerDetached = false;
  runtime.dispose = (): void => {
    if (!listenerDetached) {
      listenerDetached = true;
      resolvedScope.removeEventListener('message', onMessage);
    }
    baseDispose();
  };

  return runtime;
}

/** Control handle returned by `startAsyncSimWorker()` for async WASM/module worker bootstrap. */
export interface AsyncSimWorkerHandle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  /** Resolves with the live `WorkerRuntime` once `createSim()` finishes, or `null` if disposed or init failed. */
  readonly ready: Promise<
    WorkerRuntime<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes> | null
  >;
  /** Return the active `WorkerRuntime` once ready, or `null` while booting / after failure or dispose. */
  getRuntime(): WorkerRuntime<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  > | null;
  /** Return the initialization error message if `createSim()` failed, otherwise `null`. */
  getError(): string | null;
  /** Detach the worker message listener immediately, drop buffered frames, and dispose any live runtime. */
  dispose(): void;
}

/**
 * Bootstrap an asynchronously initialized `SimModule` (e.g. `WebAssembly.instantiateStreaming()`)
 * inside a Web Worker global scope. Attaches the worker message listener synchronously before
 * invoking `createSim()`, buffers early `HostToWorkerMessage` frames in strict FIFO order until
 * ready, and surfaces initialization errors via `{ type: 'error', sessionId: 0 }` without dropping
 * early `init`/`loadSnapshot` commands or emitting unhandled Promise rejections.
 */
export function startAsyncSimWorker<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
>(
  createSim: () =>
    | Promise<SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>>
    | SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
  options?: WorkerRuntimeOptions<TCmd, TConfig>,
  scope?: DedicatedWorkerScopeLike<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >,
): AsyncSimWorkerHandle<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes> {
  const resolvedScope =
    scope ??
    resolveDedicatedWorkerScope<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >();

  type RuntimeType = WorkerRuntime<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >;
  const pendingMessages: HostToWorkerMessage<TConfig, TCmd, TQueryReq>[] = [];
  let runtime: RuntimeType | null = null;
  let activeBaseDispose: (() => void) | null = null;
  let draining = false;
  let disposed = false;
  let listenerDetached = false;
  let initError: string | null = null;

  const detachListenerOnce = (): void => {
    if (!listenerDetached) {
      listenerDetached = true;
      resolvedScope.removeEventListener('message', onMessage);
    }
  };

  const disposeAll = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    pendingMessages.length = 0;
    detachListenerOnce();
    const active = runtime;
    runtime = null;
    activeBaseDispose = null;
    if (active !== null) {
      active.dispose();
    }
  };

  const handleBootstrapError = (err: unknown): null => {
    const failedBaseDispose = activeBaseDispose;
    runtime = null;
    activeBaseDispose = null;
    if (failedBaseDispose !== null) {
      failedBaseDispose();
    }
    if (disposed) {
      return null;
    }
    const message = err instanceof Error ? err.message : String(err);
    initError = message;
    pendingMessages.length = 0;
    try {
      resolvedScope.postMessage({
        type: 'error',
        sessionId: 0,
        message,
      });
    } catch {
      // Ignore secondary transport failure if scope.postMessage itself caused the bootstrap error
    }
    return null;
  };

  const onMessage = (
    event: WorkerMessageEventLike<
      HostToWorkerMessage<TConfig, TCmd, TQueryReq>
    >,
  ): void => {
    if (disposed) {
      return;
    }
    const msg = event.data;
    if (runtime !== null && !draining) {
      runtime.handleMessage(msg);
      return;
    }
    if (msg.type === 'dispose') {
      disposeAll();
      return;
    }
    if (initError !== null) {
      if (
        msg.type === 'init' ||
        msg.type === 'loadSnapshot' ||
        msg.type === 'exportState' ||
        msg.type === 'query'
      ) {
        resolvedScope.postMessage({
          type: 'error',
          sessionId: 0,
          message: initError,
        });
      }
      return;
    }
    pendingMessages.push(msg);
  };

  resolvedScope.addEventListener('message', onMessage);

  let simPromise: Promise<
    SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>
  >;
  try {
    simPromise = Promise.resolve(createSim());
  } catch (err: unknown) {
    simPromise = Promise.reject(err);
  }

  const ready: Promise<RuntimeType | null> = simPromise
    .then((sim): RuntimeType | null => {
      if (disposed) {
        return null;
      }
      const nextRuntime = new WorkerRuntime(sim, resolvedScope, options);
      const baseDispose = nextRuntime.dispose.bind(nextRuntime);
      activeBaseDispose = baseDispose;
      nextRuntime.dispose = (): void => {
        disposed = true;
        pendingMessages.length = 0;
        detachListenerOnce();
        if (runtime === nextRuntime) {
          runtime = null;
          activeBaseDispose = null;
        }
        baseDispose();
      };
      runtime = nextRuntime;
      draining = true;
      try {
        while (pendingMessages.length > 0 && !disposed) {
          const queued = pendingMessages.shift();
          if (queued !== undefined) {
            nextRuntime.handleMessage(queued);
          }
        }
      } finally {
        draining = false;
      }
      return disposed ? null : nextRuntime;
    })
    .catch(handleBootstrapError);

  return {
    ready,
    getRuntime: () => (disposed ? null : runtime),
    getError: () => initError,
    dispose: disposeAll,
  };
}

function resolveDedicatedWorkerScope<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
>(): DedicatedWorkerScopeLike<
  TConfig,
  TCmd,
  TWorldDelta,
  THud,
  TQueryReq,
  TQueryRes
> {
  if (
    typeof DedicatedWorkerGlobalScope !== 'undefined' &&
    globalThis instanceof DedicatedWorkerGlobalScope
  ) {
    const workerGlobal = globalThis;
    return {
      postMessage(
        message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>,
        transfer?: WorkerTransferableLike[],
      ) {
        if (transfer !== undefined) {
          workerGlobal.postMessage(message, transfer);
        } else {
          workerGlobal.postMessage(message);
        }
      },
      addEventListener(
        type: 'message',
        listener: (
          event: WorkerMessageEventLike<
            HostToWorkerMessage<TConfig, TCmd, TQueryReq>
          >,
        ) => void,
      ) {
        workerGlobal.addEventListener(type, listener);
      },
      removeEventListener(
        type: 'message',
        listener: (
          event: WorkerMessageEventLike<
            HostToWorkerMessage<TConfig, TCmd, TQueryReq>
          >,
        ) => void,
      ) {
        workerGlobal.removeEventListener(type, listener);
      },
    };
  }
  throw new Error('startSimWorker must run inside a DedicatedWorkerGlobalScope');
}
