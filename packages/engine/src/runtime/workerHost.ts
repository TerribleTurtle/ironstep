import { DEFAULT_TICK_HZ, tickHzToMs, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  RenderFrame,
} from '../sim/types.ts';
import type {
  ExportedWorkerState,
  HostToWorkerMessage,
  RemoteTickEntry,
  WorkerFrameKind,
  WorkerTelemetry,
  WorkerToHostMessage,
} from './workerProtocol.ts';

/** Minimal Worker interface satisfied by native Web Worker and test harnesses. */
export interface WorkerLike<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
> {
  postMessage(
    message: HostToWorkerMessage<TConfig, TCmd>,
    transfer?: Transferable[],
  ): void;
  onmessage:
    | ((event: MessageEvent<WorkerToHostMessage<TWorldDelta, THud, TCmd>>) => void)
    | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

export interface WorkerHostCallbacks<TWorldDelta, THud = undefined> {
  readonly onFrame?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry,
    frameKind: WorkerFrameKind,
  ) => void;
  readonly onLiveTick?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry,
  ) => void;
  readonly onStatus?: (telemetry: WorkerTelemetry) => void;
  readonly onError?: (message: string) => void;
}

export interface WorkerHostOptions<TWorldDelta, THud = undefined>
  extends WorkerHostCallbacks<TWorldDelta, THud> {
  readonly tickHz?: number;
  readonly now?: () => number;
}

export interface InitSessionOptions {
  readonly clockMode?: ClockMode;
  readonly paused?: boolean;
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
}

export interface ExportStateOptions {
  readonly includeCommands?: boolean;
}

interface PendingExportRequest<TCmd extends BaseSimCommand> {
  readonly sessionId: number;
  readonly resolve: (value: ExportedWorkerState<TCmd>) => void;
  readonly reject: (reason: Error) => void;
}

export interface ViteHotLike {
  dispose(cb: () => void): void;
}

/**
 * Main-thread host for a simulation Web Worker.
 * Manages the 3-buffer Transferable ArrayBuffer recycle loop, monotonic session IDs,
 * interpolation alpha timing, and clean worker.terminate() disposal on teardown/HMR.
 */
export class WorkerHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
> {
  private readonly worker: WorkerLike<TConfig, TCmd, TWorldDelta, THud>;
  private readonly defaultTickHz: number;
  private readonly now: () => number;
  private readonly onFrame: WorkerHostCallbacks<TWorldDelta, THud>['onFrame'];
  private readonly onLiveTick: WorkerHostCallbacks<TWorldDelta, THud>['onLiveTick'];
  private readonly onStatus: WorkerHostCallbacks<TWorldDelta, THud>['onStatus'];
  private readonly onError: WorkerHostCallbacks<TWorldDelta, THud>['onError'];

  private sessionId = 0;
  private tickMs: number;
  private nextExportRequestId = 1;
  private disposed = false;
  private frontFrame: RenderFrame<TWorldDelta, THud> | null = null;
  private lastFrameKind: WorkerFrameKind | null = null;
  private telemetry: WorkerTelemetry | null = null;
  private lastFrameReceivedMs = 0;
  private readonly pendingExports = new Map<number, PendingExportRequest<TCmd>>();

  private readonly boundOnMessage: (
    event: MessageEvent<WorkerToHostMessage<TWorldDelta, THud, TCmd>>,
  ) => void;
  private readonly boundOnError: (event: ErrorEvent) => void;

  public constructor(
    worker: WorkerLike<TConfig, TCmd, TWorldDelta, THud>,
    options: WorkerHostOptions<TWorldDelta, THud> = {},
  ) {
    this.worker = worker;
    this.defaultTickHz = validateTickHz(options.tickHz ?? DEFAULT_TICK_HZ);
    this.tickMs = tickHzToMs(this.defaultTickHz);
    this.now = options.now ?? (() => performance.now());
    this.onFrame = options.onFrame;
    this.onLiveTick = options.onLiveTick;
    this.onStatus = options.onStatus;
    this.onError = options.onError;

    this.boundOnMessage = (event) => {
      this.handleWorkerMessage(event.data);
    };
    this.boundOnError = (event) => {
      const msg = event.message || 'Worker runtime error';
      this.rejectPendingExports(new Error(msg));
      this.onError?.(msg);
    };

    this.worker.onmessage = this.boundOnMessage;
    this.worker.onerror = this.boundOnError;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getFrontFrame(): RenderFrame<TWorldDelta, THud> | null {
    return this.frontFrame;
  }

  public getLastFrameKind(): WorkerFrameKind | null {
    return this.lastFrameKind;
  }

  public getTelemetry(): WorkerTelemetry | null {
    return this.telemetry;
  }

  /**
   * Compute render interpolation factor alpha in [0, 1] since the latest frame arrived.
   * Returns 1 while paused so units stay snapped to their authoritative tick positions.
   */
  public getInterpolationAlpha(nowMs: number = this.now()): number {
    if (this.frontFrame === null || this.telemetry === null) {
      return 1;
    }
    if (this.telemetry.paused) {
      return 1;
    }
    const elapsed = nowMs - this.lastFrameReceivedMs;
    if (elapsed <= 0) return 0;
    if (elapsed >= this.tickMs) return 1;
    return elapsed / this.tickMs;
  }

  public init(
    seed: number,
    config: TConfig,
    options: InitSessionOptions = {},
  ): number {
    const resolvedTickHz = validateTickHz(config.tickHz ?? this.defaultTickHz);
    this.tickMs = tickHzToMs(resolvedTickHz);
    const sessionId = this.beginSession();

    const msg: HostToWorkerMessage<TConfig, TCmd> = {
      type: 'init',
      sessionId,
      seed: seed >>> 0,
      config,
      ...(options.clockMode !== undefined ? { clockMode: options.clockMode } : {}),
      ...(options.paused !== undefined ? { paused: options.paused } : {}),
    };
    this.worker.postMessage(msg);
    return sessionId;
  }

  public initFromSnapshot(
    seed: number,
    config: TConfig,
    options: InitFromSnapshotOptions<TCmd>,
  ): number {
    const resolvedTickHz = validateTickHz(config.tickHz ?? this.defaultTickHz);
    this.tickMs = tickHzToMs(resolvedTickHz);
    const sessionId = this.beginSession();

    const snap = options.snapshot;
    const msg: HostToWorkerMessage<TConfig, TCmd> = {
      type: 'loadSnapshot',
      sessionId,
      seed: seed >>> 0,
      config,
      snapshotTick: options.snapshotTick,
      snapshot: snap,
      expectedRootHash: options.expectedRootHash >>> 0,
      ...(options.branchId !== undefined ? { branchId: options.branchId >>> 0 } : {}),
      ...(options.catchupTicks !== undefined
        ? { catchupTicks: options.catchupTicks }
        : {}),
      clockMode: options.clockMode ?? 'remote',
      ...(options.paused !== undefined ? { paused: options.paused } : {}),
    };

    if (
      options.transferSnapshot === true &&
      snap.byteOffset === 0 &&
      snap.byteLength === snap.buffer.byteLength
    ) {
      this.worker.postMessage(msg, [snap.buffer]);
    } else {
      this.worker.postMessage(msg);
    }
    return sessionId;
  }

  private beginSession(): number {
    this.assertNotDisposed();
    this.rejectPendingExports(
      new Error('WorkerHost session superseded before exportState completed'),
    );
    this.sessionId = ((this.sessionId + 1) >>> 0) || 1;
    this.frontFrame = null;
    this.lastFrameKind = null;
    this.telemetry = null;
    this.lastFrameReceivedMs = this.now();
    return this.sessionId;
  }

  public enqueue(command: TCmd, branchId?: number): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'enqueue',
      sessionId: this.sessionId,
      command,
      ...(branchId !== undefined ? { branchId } : {}),
    });
  }

  public enqueueBatch(commands: readonly TCmd[], branchId?: number): void {
    this.assertNotDisposed();
    if (commands.length === 0) return;
    this.worker.postMessage({
      type: 'enqueueBatch',
      sessionId: this.sessionId,
      commands,
      ...(branchId !== undefined ? { branchId } : {}),
    });
  }

  public setPaused(paused: boolean): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'setPaused',
      sessionId: this.sessionId,
      paused,
    });
  }

  public stepOnce(): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'stepOnce',
      sessionId: this.sessionId,
    });
  }

  public pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
  ): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'remoteTick',
      sessionId: this.sessionId,
      branchId,
      tick,
      commands,
    });
  }

  public pushRemoteCatchup(
    branchId: number,
    ticks: readonly RemoteTickEntry<TCmd>[],
  ): void {
    this.assertNotDisposed();
    if (ticks.length === 0) return;
    this.worker.postMessage({
      type: 'remoteCatchup',
      sessionId: this.sessionId,
      branchId,
      ticks,
    });
  }

  public pushRemoteBranch(
    branchId: number,
    targetTick: number,
    pause?: boolean,
  ): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'remoteBranch',
      sessionId: this.sessionId,
      branchId: branchId >>> 0,
      targetTick,
      ...(pause !== undefined ? { pause } : {}),
    });
  }

  public exportState(
    options: ExportStateOptions = {},
  ): Promise<ExportedWorkerState<TCmd>> {
    if (this.disposed) {
      return Promise.reject(new Error('WorkerHost has already been disposed'));
    }
    if (this.sessionId === 0) {
      return Promise.reject(new Error('WorkerHost session has not been initialized'));
    }

    const requestId = this.nextExportRequestId;
    this.nextExportRequestId = ((this.nextExportRequestId + 1) >>> 0) || 1;
    const activeSession = this.sessionId;

    return new Promise<ExportedWorkerState<TCmd>>((resolve, reject) => {
      this.pendingExports.set(requestId, {
        sessionId: activeSession,
        resolve,
        reject,
      });
      this.worker.postMessage({
        type: 'exportState',
        sessionId: activeSession,
        requestId,
        ...(options.includeCommands === true ? { includeCommands: true } : {}),
      });
    });
  }

  public seek(targetTick: number, pause = true): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'seek',
      sessionId: this.sessionId,
      targetTick,
      pause,
    });
  }

  public branch(targetTick: number, pause = false): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'branch',
      sessionId: this.sessionId,
      targetTick,
      pause,
    });
  }

  /**
   * Register clean worker termination on Vite HMR module disposal.
   * Ensures live-reload never leaks orphan Web Workers.
   */
  public bindHmrDispose(hot: ViteHotLike | undefined): void {
    hot?.dispose(() => {
      this.dispose();
    });
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.frontFrame = null;
    this.lastFrameKind = null;
    this.telemetry = null;
    this.rejectPendingExports(
      new Error('WorkerHost disposed before exportState completed'),
    );

    this.worker.onmessage = null;
    this.worker.onerror = null;
    try {
      this.worker.postMessage({ type: 'dispose' });
    } catch {
      // Ignore postMessage failures if the worker already crashed or closed.
    }
    this.worker.terminate();
  }

  private handleWorkerMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd>,
  ): void {
    if (this.disposed) {
      return;
    }

    if (message.type === 'error') {
      if (message.sessionId === this.sessionId || message.sessionId === 0) {
        this.rejectPendingExports(new Error(message.message));
        this.onError?.(message.message);
      }
      return;
    }

    if ((message.sessionId >>> 0) !== this.sessionId) {
      return;
    }

    if (message.type === 'exportedState') {
      const pending = this.pendingExports.get(message.requestId);
      if (pending !== undefined && pending.sessionId === this.sessionId) {
        this.pendingExports.delete(message.requestId);
        pending.resolve(message);
      }
      return;
    }

    if (message.type === 'status') {
      this.telemetry = message.telemetry;
      this.onStatus?.(message.telemetry);
      return;
    }

    // Retire the previous front buffer and return non-empty Transferables to the Worker.
    // 0-byte frames use no-transfer mode on WorkerRuntime and are intentionally not recycled.
    const previousFrame = this.frontFrame;
    this.frontFrame = null;
    if (previousFrame !== null) {
      const retiredBuf = previousFrame.unitBuf;
      if (retiredBuf.byteLength > 0) {
        this.worker.postMessage(
          {
            type: 'recycle',
            sessionId: this.sessionId,
            buf: retiredBuf,
          },
          [retiredBuf],
        );
      }
    }

    const nextFrame: RenderFrame<TWorldDelta, THud> = {
      meta: message.meta,
      unitBuf: message.unitBuf,
    };
    const frameKind: WorkerFrameKind = message.frameKind;
    this.frontFrame = nextFrame;
    this.lastFrameKind = frameKind;
    this.telemetry = message.telemetry;
    this.lastFrameReceivedMs = this.now();
    this.onFrame?.(nextFrame, message.telemetry, frameKind);
    if (frameKind === 'live') {
      this.onLiveTick?.(nextFrame, message.telemetry);
    }
  }

  private rejectPendingExports(reason: Error): void {
    if (this.pendingExports.size === 0) {
      return;
    }
    const entries = Array.from(this.pendingExports.values());
    this.pendingExports.clear();
    for (let i = 0; i < entries.length; i++) {
      entries[i]?.reject(reason);
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('WorkerHost has already been disposed');
    }
  }
}
