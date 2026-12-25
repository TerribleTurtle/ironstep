import type {
  BaseSimCommand,
  BaseSimConfig,
  SimModule,
} from '../sim/types.ts';
import { SimHostCore } from './hostCore.ts';
import type { WorkerHostOptions } from './workerHost.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from './workerProtocol.ts';
import { WorkerRuntime, createDefaultScheduler } from './workerRuntime.ts';
import type { RuntimeScheduler, WorkerRuntimeOptions } from './workerRuntime.ts';

export interface DirectSimHostOptions<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
  TConfig extends BaseSimConfig = BaseSimConfig,
> extends WorkerHostOptions<TWorldDelta, THud, TCmd>,
    WorkerRuntimeOptions<TCmd, TConfig> {}

/**
 * Zero-Worker, same-thread `SimHost` backed directly by `WorkerRuntime`.
 * Shares the exact timeline, snapshot, buffer-ring, remote-clock, `exportState()`,
 * and `query()` semantics of `WorkerHost` without spawning a Web Worker — ideal for
 * lightweight games, deterministic bots, headless tests, and interactive browser sandboxes.
 */
export class DirectSimHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> extends SimHostCore<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes> {
  public constructor(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    options: DirectSimHostOptions<TWorldDelta, THud, TCmd, TConfig> = {},
  ) {
    const inboundQueue: HostToWorkerMessage<TConfig, TCmd, TQueryReq>[] = [];
    const outboundQueue: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>[] =
      [];
    let runtimeDepth = 0;
    let draining = false;
    let closed = false;
    let onRuntimeMessage:
      | ((msg: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>) => void)
      | null = null;

    // Explicitly destructure host-only callbacks and shared SimHostCore/WorkerRuntime
    // callbacks (`onSyncTestMismatch`, `onBudgetWarning`, `budgetAdvisor`) so
    // WorkerRuntime and SimHostCore never double-fire on the same event.
    const {
      now,
      maxConfirmedEvents,
      onFrame,
      onLiveTick,
      onConfirmedTick,
      onStatus,
      onError,
      onSyncTestMismatch,
      onBudgetWarning,
      budgetAdvisor,
      scheduler,
      ...runtimeRest
    } = options;

    const baseScheduler: RuntimeScheduler = scheduler ?? createDefaultScheduler();

    const wrappedScheduler: RuntimeScheduler = {
      now: () => baseScheduler.now(),
      setTimeout: (callback, delayMs) =>
        baseScheduler.setTimeout(() => {
          if (closed) {
            return;
          }
          runtimeDepth++;
          try {
            callback();
          } finally {
            runtimeDepth--;
          }
          drain();
        }, delayMs),
      clearTimeout: (handle) => {
        baseScheduler.clearTimeout(handle);
      },
    };

    const runtimeOptions: WorkerRuntimeOptions<TCmd, TConfig> = {
      ...runtimeRest,
      scheduler: wrappedScheduler,
    };

    const resolvedNow =
      now ?? (scheduler !== undefined ? () => scheduler.now() : undefined);
    const hostOptions: WorkerHostOptions<TWorldDelta, THud, TCmd> = {
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(resolvedNow !== undefined ? { now: resolvedNow } : {}),
      ...(maxConfirmedEvents !== undefined ? { maxConfirmedEvents } : {}),
      ...(onFrame !== undefined ? { onFrame } : {}),
      ...(onLiveTick !== undefined ? { onLiveTick } : {}),
      ...(onConfirmedTick !== undefined ? { onConfirmedTick } : {}),
      ...(onStatus !== undefined ? { onStatus } : {}),
      ...(onError !== undefined ? { onError } : {}),
      ...(onSyncTestMismatch !== undefined ? { onSyncTestMismatch } : {}),
      ...(onBudgetWarning !== undefined ? { onBudgetWarning } : {}),
      ...(budgetAdvisor !== undefined ? { budgetAdvisor } : {}),
    };

    const flushPendingRecycles = (): void => {
      if (closed || inboundQueue.length === 0) {
        return;
      }
      const remaining: HostToWorkerMessage<TConfig, TCmd, TQueryReq>[] = [];
      for (let i = 0; i < inboundQueue.length; i++) {
        const msg = inboundQueue[i];
        if (msg === undefined) continue;
        if (msg.type === 'recycle') {
          runtimeDepth++;
          try {
            runtime.handleMessage(msg);
          } finally {
            runtimeDepth--;
          }
        } else {
          remaining.push(msg);
        }
      }
      inboundQueue.length = 0;
      for (let i = 0; i < remaining.length; i++) {
        const msg = remaining[i];
        if (msg !== undefined) {
          inboundQueue.push(msg);
        }
      }
    };

    const drain = (): void => {
      if (draining || runtimeDepth > 0 || closed || onRuntimeMessage === null) {
        return;
      }
      draining = true;
      try {
        while (!closed) {
          const inMsg = inboundQueue.shift();
          if (inMsg !== undefined) {
            runtimeDepth++;
            try {
              runtime.handleMessage(inMsg);
            } finally {
              runtimeDepth--;
            }
            continue;
          }
          const outMsg = outboundQueue.shift();
          if (outMsg !== undefined) {
            try {
              onRuntimeMessage(outMsg);
            } catch (err: unknown) {
              flushPendingRecycles();
              throw err;
            }
            continue;
          }
          break;
        }
      } finally {
        draining = false;
      }
    };

    const runtime = new WorkerRuntime<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >(
      sim,
      {
        postMessage(message) {
          if (closed) {
            return;
          }
          outboundQueue.push(message);
          if (runtimeDepth === 0 && !draining) {
            drain();
          }
        },
      },
      runtimeOptions,
    );

    super(
      {
        postMessage(message) {
          if (closed) {
            return;
          }
          inboundQueue.push(message);
          drain();
        },
        dispose() {
          closed = true;
          inboundQueue.length = 0;
          outboundQueue.length = 0;
          runtime.dispose();
        },
      },
      'DirectSimHost',
      hostOptions,
    );

    onRuntimeMessage = (msg) => {
      this.handleRuntimeMessage(msg);
    };
    if (outboundQueue.length > 0) {
      drain();
    }
  }
}
