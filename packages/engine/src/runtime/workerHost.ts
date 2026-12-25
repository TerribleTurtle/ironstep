import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorCallback,
  DevBudgetAdvisorConfig,
  RenderFrame,
  RollbackConfig,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { SimHostCore } from './hostCore.ts';
import type { PresentationFrameSource } from './presentationDriver.ts';
import type {
  ConfirmedTickEvent,
  ExportedWorkerState,
  HostToWorkerMessage,
  PeerInputHintEntry,
  RemoteTickEntry,
  WorkerErrorEventLike,
  WorkerFrameKind,
  WorkerMessageEventLike,
  WorkerTelemetry,
  WorkerToHostMessage,
  WorkerTransferableLike,
} from './workerProtocol.ts';

/** Minimal Worker interface satisfied by native Web Worker and headless test harnesses. */
export interface WorkerLike<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  postMessage(message: HostToWorkerMessage<TConfig, TCmd, TQueryReq>): void;
  postMessage(
    message: HostToWorkerMessage<TConfig, TCmd, TQueryReq>,
    transfer: WorkerTransferableLike[],
  ): void;
  onmessage:
    | {
        bivarianceHack(
          this: unknown,
          event: WorkerMessageEventLike<
            WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>
          >,
        ): unknown;
      }['bivarianceHack']
    | null;
  onerror:
    | {
        bivarianceHack(this: unknown, event: WorkerErrorEventLike): unknown;
      }['bivarianceHack']
    | null;
  terminate(): void;
}

export interface WorkerHostCallbacks<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
> {
  readonly onFrame?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry,
    frameKind: WorkerFrameKind,
  ) => void;
  readonly onLiveTick?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry,
  ) => void;
  readonly onConfirmedTick?: (
    event: ConfirmedTickEvent<THud>,
    telemetry: WorkerTelemetry,
  ) => void;
  readonly onStatus?: (telemetry: WorkerTelemetry) => void;
  readonly onError?: (message: string) => void;
  readonly onSyncTestMismatch?: (bundle: SyncTestReproBundle<TCmd>) => void;
  /** Opt-in dev budget advisor callback (zero-cost when omitted). */
  readonly onBudgetWarning?: DevBudgetAdvisorCallback;
}

export interface WorkerHostOptions<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
> extends WorkerHostCallbacks<TWorldDelta, THud, TCmd> {
  readonly tickHz?: number;
  readonly now?: () => number;
  readonly maxConfirmedEvents?: number;
  /** Optional thresholds for the opt-in dev budget advisor (active only when `onBudgetWarning` is set). */
  readonly budgetAdvisor?: DevBudgetAdvisorConfig;
}

export interface InitSessionOptions {
  readonly clockMode?: ClockMode;
  readonly paused?: boolean;
  readonly rollback?: RollbackConfig;
}

export interface InitFromSnapshotOptions<TCmd extends BaseSimCommand> {
  readonly snapshotTick: number;
  readonly snapshot: Uint8Array;
  readonly expectedRootHash: number;
  readonly branchId?: number;
  readonly catchupTicks?: readonly RemoteTickEntry<TCmd>[];
  readonly clockMode?: ClockMode;
  readonly paused?: boolean;
  readonly transferSnapshot?: boolean;
  readonly rollback?: RollbackConfig;
}

export interface ExportStateOptions {
  readonly includeCommands?: boolean;
  /** Optional historical confirmed tick to serialize (`minReplayableTick <= targetTick <= confirmedTick`). */
  readonly targetTick?: number;
}

export interface ViteHotLike {
  dispose(cb: () => void): void;
}

/**
 * Shared simulation host contract implemented by both `WorkerHost` (Web Worker transport)
 * and `DirectSimHost` (same-thread in-process transport).
 * Compatible with `PresentationDriver` (`PresentationFrameSource`) and `LockstepClient`.
 */
export interface SimHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> extends PresentationFrameSource<TWorldDelta, THud> {
  isDisposed(): boolean;
  getFrontFrame(): RenderFrame<TWorldDelta, THud> | null;
  getLastFrameKind(): WorkerFrameKind | null;
  getTelemetry(): WorkerTelemetry | null;
  getConfirmedTick(): number;
  getLastSyncTestReproBundle?(): SyncTestReproBundle<TCmd> | null;
  drainConfirmedEvents(): readonly ConfirmedTickEvent<THud>[];
  getInterpolationAlpha(nowMs?: number): number;
  init(seed: number, config: TConfig, options?: InitSessionOptions): number;
  initFromSnapshot(
    seed: number,
    config: TConfig,
    options: InitFromSnapshotOptions<TCmd>,
  ): number;
  enqueue(command: TCmd, branchId?: number): void;
  enqueueBatch(commands: readonly TCmd[], branchId?: number): void;
  setPaused(paused: boolean): void;
  setClockDilation(rateMultiplier: number): void;
  setInputDelay(inputDelayTicks: number): void;
  stepOnce(): void;
  pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
    options?: { readonly confirmed?: boolean },
  ): void;
  pushRemoteCatchup(
    branchId: number,
    ticks: readonly RemoteTickEntry<TCmd>[],
  ): void;
  pushRemoteBranch(branchId: number, targetTick: number, pause?: boolean): void;
  pushPeerInputHints(
    branchId: number,
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
  ): void;
  clearPeerInputHints(branchId: number, senderSlot: number): void;
  exportState(options?: ExportStateOptions): Promise<ExportedWorkerState<TCmd>>;
  query(request: TQueryReq): Promise<TQueryRes>;
  seek(targetTick: number, pause?: boolean): void;
  branch(targetTick: number, pause?: boolean): void;
  bindHmrDispose(hot: ViteHotLike | undefined): void;
  dispose(): void;
}

/**
 * Main-thread host for a simulation Web Worker.
 * Manages the 3-buffer Transferable ArrayBuffer recycle loop, monotonic session IDs,
 * interpolation alpha timing, async state export/query RPCs, and clean worker.terminate()
 * disposal on teardown/HMR.
 */
export class WorkerHost<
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
    worker: WorkerLike<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    options: WorkerHostOptions<TWorldDelta, THud, TCmd> = {},
  ) {
    this.core = new SimHostCore<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >(
      {
        postMessage(message, transfer) {
          if (transfer !== undefined) {
            worker.postMessage(message, transfer);
          } else {
            worker.postMessage(message);
          }
        },
        dispose() {
          worker.onmessage = null;
          worker.onerror = null;
          try {
            worker.postMessage({ type: 'dispose' });
          } catch {
            // Ignore postMessage failures if the worker already crashed or closed.
          }
          worker.terminate();
        },
      },
      'WorkerHost',
      options,
    );

    worker.onmessage = (event) => {
      this.core.handleRuntimeMessage(event.data);
    };
    worker.onerror = (event) => {
      const msg = event.message || 'Worker runtime error';
      this.core.handleTransportError(msg);
    };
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

  /**
   * Register clean worker termination on Vite HMR module disposal.
   * Ensures live-reload never leaks orphan Web Workers.
   */
  public bindHmrDispose(hot: ViteHotLike | undefined): void {
    this.core.bindHmrDispose(hot);
  }

  public dispose(): void {
    this.core.dispose();
  }
}
