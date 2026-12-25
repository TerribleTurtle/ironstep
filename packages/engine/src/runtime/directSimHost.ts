import type {
  BaseSimCommand,
  BaseSimConfig,
  RenderFrame,
  SimModule,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { SimHostCore } from './hostCore.ts';
import type {
  ExportStateOptions,
  InitFromSnapshotOptions,
  InitSessionOptions,
  SimHost,
  ViteHotLike,
  WorkerHostOptions,
} from './workerHost.ts';
import type {
  ConfirmedTickEvent,
  ExportedWorkerState,
  HostToWorkerMessage,
  PeerInputHintEntry,
  RemoteTickEntry,
  WorkerFrameKind,
  WorkerTelemetry,
  WorkerToHostMessage,
} from './workerProtocol.ts';
import { WorkerRuntime } from './workerRuntime.ts';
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
> implements SimHost<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>
{
  private readonly core: SimHostCore<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >;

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

    const baseScheduler: RuntimeScheduler = options.scheduler ?? {
      now: () => performance.now(),
      setTimeout: (callback, delayMs) => {
        const id = Number(globalThis.setTimeout(callback, delayMs));
        return { id };
      },
      clearTimeout: (handle) => {
        globalThis.clearTimeout(handle.id);
      },
    };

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
      ...(options.bufferPoolSize !== undefined
        ? { bufferPoolSize: options.bufferPoolSize }
        : {}),
      ...(options.snapshotIntervalTicks !== undefined
        ? { snapshotIntervalTicks: options.snapshotIntervalTicks }
        : {}),
      ...(options.maxSnapshots !== undefined
        ? { maxSnapshots: options.maxSnapshots }
        : {}),
      ...(options.maxTotalSnapshotBytes !== undefined
        ? { maxTotalSnapshotBytes: options.maxTotalSnapshotBytes }
        : {}),
      ...(options.maxStepsPerPump !== undefined
        ? { maxStepsPerPump: options.maxStepsPerPump }
        : {}),
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(options.inputPredictor !== undefined
        ? { inputPredictor: options.inputPredictor }
        : {}),
      ...(options.commandComparator !== undefined
        ? { commandComparator: options.commandComparator }
        : {}),
      ...(options.maxConfirmedEventsPerFlush !== undefined
        ? { maxConfirmedEventsPerFlush: options.maxConfirmedEventsPerFlush }
        : {}),
      ...(options.encodeConfig !== undefined
        ? { encodeConfig: options.encodeConfig }
        : {}),
      ...(options.encodeReplayCommandStream !== undefined
        ? { encodeReplayCommandStream: options.encodeReplayCommandStream }
        : {}),
      scheduler: wrappedScheduler,
    };

    const scheduler = options.scheduler;
    const resolvedNow =
      options.now ?? (scheduler !== undefined ? () => scheduler.now() : undefined);
    const hostOptions: WorkerHostOptions<TWorldDelta, THud, TCmd> = {
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(resolvedNow !== undefined ? { now: resolvedNow } : {}),
      ...(options.maxConfirmedEvents !== undefined
        ? { maxConfirmedEvents: options.maxConfirmedEvents }
        : {}),
      ...(options.onFrame !== undefined ? { onFrame: options.onFrame } : {}),
      ...(options.onLiveTick !== undefined ? { onLiveTick: options.onLiveTick } : {}),
      ...(options.onConfirmedTick !== undefined
        ? { onConfirmedTick: options.onConfirmedTick }
        : {}),
      ...(options.onStatus !== undefined ? { onStatus: options.onStatus } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
      ...(options.onSyncTestMismatch !== undefined
        ? { onSyncTestMismatch: options.onSyncTestMismatch }
        : {}),
      ...(options.onBudgetWarning !== undefined
        ? { onBudgetWarning: options.onBudgetWarning }
        : {}),
      ...(options.budgetAdvisor !== undefined
        ? { budgetAdvisor: options.budgetAdvisor }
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
      if (draining || runtimeDepth > 0 || closed) {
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
              core.handleRuntimeMessage(outMsg);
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

    const core = new SimHostCore<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >(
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

    this.core = core;
  }

  public isDisposed(): boolean {
    return this.core.isDisposed();
  }

  public getFrontFrame(): RenderFrame<TWorldDelta, THud> | null {
    return this.core.getFrontFrame();
  }

  public getLastFrameKind(): WorkerFrameKind | null {
    return this.core.getLastFrameKind();
  }

  public getTelemetry(): WorkerTelemetry | null {
    return this.core.getTelemetry();
  }

  public getConfirmedTick(): number {
    return this.core.getConfirmedTick();
  }

  public getLastSyncTestReproBundle(): SyncTestReproBundle<TCmd> | null {
    return this.core.getLastSyncTestReproBundle();
  }

  public drainConfirmedEvents(): readonly ConfirmedTickEvent<THud>[] {
    return this.core.drainConfirmedEvents();
  }

  /**
   * Compute render interpolation factor alpha in [0, 1] since the latest frame arrived.
   * Returns 1 while paused so units stay snapped to their authoritative tick positions.
   */
  public getInterpolationAlpha(nowMs?: number): number {
    return this.core.getInterpolationAlpha(nowMs);
  }

  public init(
    seed: number,
    config: TConfig,
    options?: InitSessionOptions,
  ): number {
    return this.core.init(seed, config, options);
  }

  public initFromSnapshot(
    seed: number,
    config: TConfig,
    options: InitFromSnapshotOptions<TCmd>,
  ): number {
    return this.core.initFromSnapshot(seed, config, options);
  }

  public enqueue(command: TCmd, branchId?: number): void {
    this.core.enqueue(command, branchId);
  }

  public enqueueBatch(commands: readonly TCmd[], branchId?: number): void {
    this.core.enqueueBatch(commands, branchId);
  }

  public setPaused(paused: boolean): void {
    this.core.setPaused(paused);
  }

  public setClockDilation(rateMultiplier: number): void {
    this.core.setClockDilation(rateMultiplier);
  }

  public setInputDelay(inputDelayTicks: number): void {
    this.core.setInputDelay(inputDelayTicks);
  }

  public stepOnce(): void {
    this.core.stepOnce();
  }

  public pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
    options?: { readonly confirmed?: boolean },
  ): void {
    this.core.pushRemoteTick(branchId, tick, commands, options);
  }

  public pushRemoteCatchup(
    branchId: number,
    ticks: readonly RemoteTickEntry<TCmd>[],
  ): void {
    this.core.pushRemoteCatchup(branchId, ticks);
  }

  public pushRemoteBranch(
    branchId: number,
    targetTick: number,
    pause?: boolean,
  ): void {
    this.core.pushRemoteBranch(branchId, targetTick, pause);
  }

  public pushPeerInputHints(
    branchId: number,
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
  ): void {
    this.core.pushPeerInputHints(branchId, senderSlot, entries);
  }

  public clearPeerInputHints(branchId: number, senderSlot: number): void {
    this.core.clearPeerInputHints(branchId, senderSlot);
  }

  public exportState(
    options?: ExportStateOptions,
  ): Promise<ExportedWorkerState<TCmd>> {
    return this.core.exportState(options);
  }

  public query(request: TQueryReq): Promise<TQueryRes> {
    return this.core.query(request);
  }

  public seek(targetTick: number, pause?: boolean): void {
    this.core.seek(targetTick, pause);
  }

  public branch(targetTick: number, pause?: boolean): void {
    this.core.branch(targetTick, pause);
  }

  public bindHmrDispose(hot: ViteHotLike | undefined): void {
    this.core.bindHmrDispose(hot);
  }

  public dispose(): void {
    this.core.dispose();
  }
}
