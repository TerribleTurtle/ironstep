import { SIM_TICK_MS } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  RenderFrame,
} from '../sim/types.ts';
import type {
  HostToWorkerMessage,
  RemoteTickEntry,
  WorkerTelemetry,
  WorkerToHostMessage,
} from './workerRuntime.ts';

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
    | ((event: MessageEvent<WorkerToHostMessage<TWorldDelta, THud>>) => void)
    | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

export interface WorkerHostCallbacks<TWorldDelta, THud = undefined> {
  readonly onFrame?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry,
  ) => void;
  readonly onStatus?: (telemetry: WorkerTelemetry) => void;
  readonly onError?: (message: string) => void;
}

export interface WorkerHostOptions<TWorldDelta, THud = undefined>
  extends WorkerHostCallbacks<TWorldDelta, THud> {
  readonly now?: () => number;
}

export interface InitSessionOptions {
  readonly clockMode?: ClockMode;
  readonly paused?: boolean;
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
  private readonly now: () => number;
  private readonly onFrame: WorkerHostCallbacks<TWorldDelta, THud>['onFrame'];
  private readonly onStatus: WorkerHostCallbacks<TWorldDelta, THud>['onStatus'];
  private readonly onError: WorkerHostCallbacks<TWorldDelta, THud>['onError'];

  private sessionId = 0;
  private disposed = false;
  private frontFrame: RenderFrame<TWorldDelta, THud> | null = null;
  private telemetry: WorkerTelemetry | null = null;
  private lastFrameReceivedMs = 0;

  private readonly boundOnMessage: (
    event: MessageEvent<WorkerToHostMessage<TWorldDelta, THud>>,
  ) => void;
  private readonly boundOnError: (event: ErrorEvent) => void;

  public constructor(
    worker: WorkerLike<TConfig, TCmd, TWorldDelta, THud>,
    options: WorkerHostOptions<TWorldDelta, THud> = {},
  ) {
    this.worker = worker;
    this.now = options.now ?? (() => performance.now());
    this.onFrame = options.onFrame;
    this.onStatus = options.onStatus;
    this.onError = options.onError;

    this.boundOnMessage = (event) => {
      this.handleWorkerMessage(event.data);
    };
    this.boundOnError = (event) => {
      const msg = event.message || 'Worker runtime error';
      this.onError?.(msg);
    };

    this.worker.onmessage = this.boundOnMessage;
    this.worker.onerror = this.boundOnError;
  }

  public getSessionId(): number {
    return this.sessionId;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getFrontFrame(): RenderFrame<TWorldDelta, THud> | null {
    return this.frontFrame;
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
    if (elapsed >= SIM_TICK_MS) return 1;
    return elapsed / SIM_TICK_MS;
  }

  public init(
    seed: number,
    config: TConfig,
    options: InitSessionOptions = {},
  ): number {
    this.assertNotDisposed();
    this.sessionId = ((this.sessionId + 1) >>> 0) || 1;
    this.frontFrame = null;
    this.telemetry = null;
    this.lastFrameReceivedMs = this.now();

    const msg: HostToWorkerMessage<TConfig, TCmd> = {
      type: 'init',
      sessionId: this.sessionId,
      seed: seed >>> 0,
      config,
      ...(options.clockMode !== undefined ? { clockMode: options.clockMode } : {}),
      ...(options.paused !== undefined ? { paused: options.paused } : {}),
    };
    this.worker.postMessage(msg);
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

  public setClockMode(clockMode: ClockMode): void {
    this.assertNotDisposed();
    this.worker.postMessage({
      type: 'setClockMode',
      sessionId: this.sessionId,
      clockMode,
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
    this.telemetry = null;

    this.worker.onmessage = null;
    this.worker.onerror = null;
    try {
      this.worker.postMessage({ type: 'dispose' });
    } catch {
      // Ignore postMessage failures if the worker already crashed or closed.
    }
    this.worker.terminate();
  }

  private handleWorkerMessage(message: WorkerToHostMessage<TWorldDelta, THud>): void {
    if (this.disposed) {
      return;
    }

    if (message.type === 'error') {
      if (message.sessionId === this.sessionId || message.sessionId === 0) {
        this.onError?.(message.message);
      }
      return;
    }

    if ((message.sessionId >>> 0) !== this.sessionId) {
      return;
    }

    if (message.type === 'status') {
      this.telemetry = message.telemetry;
      this.onStatus?.(message.telemetry);
      return;
    }

    // Retire the previous front buffer immediately and transfer ownership back to the Worker.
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
    this.frontFrame = nextFrame;
    this.telemetry = message.telemetry;
    this.lastFrameReceivedMs = this.now();
    this.onFrame?.(nextFrame, message.telemetry);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('WorkerHost has already been disposed');
    }
  }
}
