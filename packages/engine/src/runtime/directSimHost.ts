import type {
  CommandPayloadComparator,
  InputPredictor,
} from '../sim/inputPredictor.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  DevBudgetAdvisorCallback,
  DevBudgetAdvisorConfig,
  SimModule,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { SimHostCore } from './hostCore.ts';
import type { TickClockPolicy } from './tickClockPolicy.ts';
import type { WorkerHostCallbacks, WorkerHostOptions } from './workerHost.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from './workerProtocol.ts';
import { WorkerRuntime, createDefaultScheduler } from './workerRuntime.ts';
import type { RuntimeScheduler, WorkerRuntimeOptions } from './workerRuntime.ts';

export interface DirectSimHostRollbackOptions<
  TConfig extends BaseSimConfig = BaseSimConfig,
  TCmd extends BaseSimCommand = BaseSimCommand,
> {
  /** Optional pluggable remote-input predictor for rollback mode. */
  readonly inputPredictor?: InputPredictor<TCmd>;
  /** Optional custom command payload comparator ignoring tick/seq for rollback prediction matching. */
  readonly commandComparator?: CommandPayloadComparator<TCmd>;
  /** Optional binary config encoder used to populate `configHex` on Sync-Test repro bundles. */
  readonly encodeConfig?: (config: TConfig) => Uint8Array;
  /** Optional binary command-stream encoder used to populate `replayStreamHex` on Sync-Test repro bundles. */
  readonly encodeReplayCommandStream?: (
    commands: readonly TCmd[],
    config?: TConfig,
  ) => Uint8Array;
  /** Optional callback fired when a Sync-Test hash mismatch emits a repro bundle. */
  readonly onSyncTestMismatch?: (bundle: SyncTestReproBundle<TCmd>) => void;
}

export interface DirectSimHostTimelineOptions {
  readonly snapshotIntervalTicks?: number;
  readonly maxSnapshots?: number;
  /** Optional byte budget for non-floor `Timeline` ring snapshots. */
  readonly maxTotalSnapshotBytes?: number;
}

export interface DirectSimHostBudgetAdvisorOptions extends DevBudgetAdvisorConfig {
  /** Required callback receiving opt-in dev budget advisor warnings. */
  readonly onWarning: DevBudgetAdvisorCallback;
}

export interface DirectSimHostTuningOptions {
  readonly bufferPoolSize?: number;
  readonly maxStepsPerPump?: number;
  readonly maxConfirmedEvents?: number;
  /** Optional pure tick-pacing policy (defaults to `FixedRateTickClockPolicy`). */
  readonly clockPolicy?: TickClockPolicy;
}

export interface DirectSimHostOptions<
  TConfig extends BaseSimConfig = BaseSimConfig,
  TCmd extends BaseSimCommand = BaseSimCommand,
  TWorldDelta = unknown,
  THud = undefined,
> {
  readonly tickHz?: number;
  readonly scheduler?: RuntimeScheduler;
  readonly onFrame?: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onFrame'];
  readonly onLiveTick?: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onLiveTick'];
  readonly onConfirmedTick?: WorkerHostCallbacks<
    TWorldDelta,
    THud,
    TCmd
  >['onConfirmedTick'];
  readonly onStatus?: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onStatus'];
  readonly onError?: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onError'];
  readonly rollback?: DirectSimHostRollbackOptions<TConfig, TCmd>;
  readonly timeline?: DirectSimHostTimelineOptions;
  readonly budgetAdvisor?: DirectSimHostBudgetAdvisorOptions;
  readonly tuning?: DirectSimHostTuningOptions;
}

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
    options: DirectSimHostOptions<TConfig, TCmd, TWorldDelta, THud> = {},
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

    const userScheduler = options.scheduler;
    const baseScheduler: RuntimeScheduler =
      userScheduler ?? createDefaultScheduler();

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

    const rollbackOpts = options.rollback;
    const timelineOpts = options.timeline;
    const tuningOpts = options.tuning;
    const budgetOpts = options.budgetAdvisor;

    // Explicit field mapping guarantees shared callbacks (`onSyncTestMismatch`,
    // `budgetAdvisor.onWarning`) bind strictly on SimHostCore and never double-fire.
    const runtimeOptions: WorkerRuntimeOptions<TCmd, TConfig> = {
      scheduler: wrappedScheduler,
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(tuningOpts?.bufferPoolSize !== undefined
        ? { bufferPoolSize: tuningOpts.bufferPoolSize }
        : {}),
      ...(tuningOpts?.maxStepsPerPump !== undefined
        ? { maxStepsPerPump: tuningOpts.maxStepsPerPump }
        : {}),
      ...(tuningOpts?.clockPolicy !== undefined
        ? { clockPolicy: tuningOpts.clockPolicy }
        : {}),
      ...(timelineOpts?.snapshotIntervalTicks !== undefined
        ? { snapshotIntervalTicks: timelineOpts.snapshotIntervalTicks }
        : {}),
      ...(timelineOpts?.maxSnapshots !== undefined
        ? { maxSnapshots: timelineOpts.maxSnapshots }
        : {}),
      ...(timelineOpts?.maxTotalSnapshotBytes !== undefined
        ? { maxTotalSnapshotBytes: timelineOpts.maxTotalSnapshotBytes }
        : {}),
      ...(rollbackOpts?.inputPredictor !== undefined
        ? { inputPredictor: rollbackOpts.inputPredictor }
        : {}),
      ...(rollbackOpts?.commandComparator !== undefined
        ? { commandComparator: rollbackOpts.commandComparator }
        : {}),
      ...(rollbackOpts?.encodeConfig !== undefined
        ? { encodeConfig: rollbackOpts.encodeConfig }
        : {}),
      ...(rollbackOpts?.encodeReplayCommandStream !== undefined
        ? { encodeReplayCommandStream: rollbackOpts.encodeReplayCommandStream }
        : {}),
    };

    const hostOptions: WorkerHostOptions<TWorldDelta, THud, TCmd> = {
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(userScheduler !== undefined
        ? { now: () => userScheduler.now() }
        : {}),
      ...(tuningOpts?.maxConfirmedEvents !== undefined
        ? { maxConfirmedEvents: tuningOpts.maxConfirmedEvents }
        : {}),
      ...(options.onFrame !== undefined ? { onFrame: options.onFrame } : {}),
      ...(options.onLiveTick !== undefined ? { onLiveTick: options.onLiveTick } : {}),
      ...(options.onConfirmedTick !== undefined
        ? { onConfirmedTick: options.onConfirmedTick }
        : {}),
      ...(options.onStatus !== undefined ? { onStatus: options.onStatus } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
      ...(rollbackOpts?.onSyncTestMismatch !== undefined
        ? { onSyncTestMismatch: rollbackOpts.onSyncTestMismatch }
        : {}),
      ...(budgetOpts !== undefined
        ? {
            onBudgetWarning: budgetOpts.onWarning,
            budgetAdvisor: {
              ...(budgetOpts.stepBudgetRatio !== undefined
                ? { stepBudgetRatio: budgetOpts.stepBudgetRatio }
                : {}),
              ...(budgetOpts.maxSnapshotBytes !== undefined
                ? { maxSnapshotBytes: budgetOpts.maxSnapshotBytes }
                : {}),
              ...(budgetOpts.stepWarningCooldownTicks !== undefined
                ? { stepWarningCooldownTicks: budgetOpts.stepWarningCooldownTicks }
                : {}),
            },
          }
        : {}),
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
