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
