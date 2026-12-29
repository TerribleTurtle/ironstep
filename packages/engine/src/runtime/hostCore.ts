import { DEFAULT_TICK_HZ, tickHzToMs, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  DevBudgetAdvisorCallback,
  DevBudgetAdvisorConfig,
  RenderFrame,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { defaultNowMs } from './monotonicClock.ts';
import type {
  ExportStateOptions,
  InitFromSnapshotOptions,
  InitSessionOptions,
  SimHost,
  ViteHotLike,
  WorkerHostCallbacks,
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
  WorkerTransferableLike,
} from './workerProtocol.ts';
import {
  MAX_CLOCK_DILATION_RATE,
  MIN_CLOCK_DILATION_RATE,
} from './workerRuntime.ts';

export const DEFAULT_MAX_CONFIRMED_EVENTS = 128 as const;

interface PendingExportRequest<TCmd extends BaseSimCommand> {
  readonly sessionId: number;
  readonly resolve: (value: ExportedWorkerState<TCmd>) => void;
  readonly reject: (reason: Error) => void;
}

interface PendingQueryRequest<TQueryRes> {
  readonly sessionId: number;
  readonly resolve: (value: TQueryRes) => void;
  readonly reject: (reason: Error) => void;
}

/** Internal message channel bridging SimHostCore to either a Web Worker or an in-process WorkerRuntime. */
export interface HostMessageSender<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TQueryReq = never,
> {
  postMessage(
    message: HostToWorkerMessage<TConfig, TCmd, TQueryReq>,
    transfer?: WorkerTransferableLike[],
  ): void;
  dispose(): void;
}

/**
 * Shared host session controller used by both `WorkerHost` and `DirectSimHost`.
 * Owns monotonic session IDs, buffer recycling, interpolation alpha, and session/dispose-safe
 * `exportState()` and `query()` RPC correlation.
 */
export class SimHostCore<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> implements SimHost<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>
{
  private readonly sender: HostMessageSender<TConfig, TCmd, TQueryReq>;
  private readonly hostLabel: string;
  private readonly defaultTickHz: number;
  private readonly now: () => number;
  private readonly onFrame: WorkerHostCallbacks<TWorldDelta, THud>['onFrame'];
  private readonly onLiveTick: WorkerHostCallbacks<TWorldDelta, THud>['onLiveTick'];
  private readonly onConfirmedTick: WorkerHostCallbacks<TWorldDelta, THud>['onConfirmedTick'];
  private readonly onStatus: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onStatus'];
  private readonly onError: WorkerHostCallbacks<TWorldDelta, THud, TCmd>['onError'];
  private readonly onSyncTestMismatch: WorkerHostCallbacks<
    TWorldDelta,
    THud,
    TCmd
  >['onSyncTestMismatch'];
  private readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
  private readonly budgetAdvisorConfig: DevBudgetAdvisorConfig | undefined;
  private readonly maxConfirmedEvents: number;

  private sessionId = 0;
  private tickMs: number;
  private clockRateMultiplier = 1;
  private nextExportRequestId = 1;
  private nextQueryRequestId = 1;
  private disposed = false;
  private frontFrame: RenderFrame<TWorldDelta, THud> | null = null;
  private lastFrameKind: WorkerFrameKind | null = null;
  private telemetry: WorkerTelemetry | null = null;
  private lastFrameReceivedMs = 0;
  private lastSyncTestReproBundle: SyncTestReproBundle<TCmd> | null = null;
  private readonly confirmedEventsQueue: ConfirmedTickEvent<THud>[] = [];
  private readonly pendingExports = new Map<number, PendingExportRequest<TCmd>>();
  private readonly pendingQueries = new Map<number, PendingQueryRequest<TQueryRes>>();

  protected constructor(
    sender: HostMessageSender<TConfig, TCmd, TQueryReq>,
    hostLabel: string,
    options: WorkerHostOptions<TWorldDelta, THud, TCmd> = {},
  ) {
    this.sender = sender;
    this.hostLabel = hostLabel;
    this.defaultTickHz = validateTickHz(options.tickHz ?? DEFAULT_TICK_HZ);
    this.tickMs = tickHzToMs(this.defaultTickHz);
    this.now = options.now ?? defaultNowMs;
    this.onFrame = options.onFrame;
    this.onLiveTick = options.onLiveTick;
    this.onConfirmedTick = options.onConfirmedTick;
    this.onStatus = options.onStatus;
    this.onError = options.onError;
    this.onSyncTestMismatch = options.onSyncTestMismatch;
    this.onBudgetWarning = options.onBudgetWarning;
    this.budgetAdvisorConfig = options.budgetAdvisor;
    const rawMaxConfirmed = options.maxConfirmedEvents ?? DEFAULT_MAX_CONFIRMED_EVENTS;
    if (!Number.isInteger(rawMaxConfirmed) || rawMaxConfirmed < 1) {
      throw new RangeError(
        `maxConfirmedEvents must be an integer >= 1, got ${rawMaxConfirmed}`,
      );
    }
    this.maxConfirmedEvents = rawMaxConfirmed;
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

  public getConfirmedTick(): number {
    if (this.telemetry === null) {
      return 0;
    }
    return this.telemetry.confirmedTick ?? this.telemetry.tick;
  }

  public getLastSyncTestReproBundle(): SyncTestReproBundle<TCmd> | null {
    return this.lastSyncTestReproBundle;
  }

  public drainConfirmedEvents(): readonly ConfirmedTickEvent<THud>[] {
    if (this.confirmedEventsQueue.length === 0) {
      return [];
    }
    const drained = this.confirmedEventsQueue.slice();
    this.confirmedEventsQueue.length = 0;
    return drained;
  }

  public getInterpolationAlpha(nowMs: number = this.now()): number {
    if (this.frontFrame === null || this.telemetry === null) {
      return 1;
    }
    if (this.telemetry.paused) {
      return 1;
    }
    const effectiveTickMs = this.tickMs / this.clockRateMultiplier;
    const elapsed = nowMs - this.lastFrameReceivedMs;
    if (elapsed <= 0) return 0;
    if (elapsed >= effectiveTickMs) return 1;
    return elapsed / effectiveTickMs;
  }

  public init(
    seed: number,
    config: TConfig,
    options: InitSessionOptions = {},
  ): number {
    const resolvedTickHz = validateTickHz(config.tickHz ?? this.defaultTickHz);
    this.tickMs = tickHzToMs(resolvedTickHz);
    const sessionId = this.beginSession();

    const msg: HostToWorkerMessage<TConfig, TCmd, TQueryReq> = {
      type: 'init',
      sessionId,
      seed: seed >>> 0,
      config,
      ...(options.clockMode !== undefined ? { clockMode: options.clockMode } : {}),
      ...(options.paused !== undefined ? { paused: options.paused } : {}),
      ...(options.rollback !== undefined ? { rollback: options.rollback } : {}),
      ...(this.onBudgetWarning !== undefined
        ? { budgetAdvisor: this.budgetAdvisorConfig ?? true }
        : {}),
    };
    this.sender.postMessage(msg);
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
    const msg: HostToWorkerMessage<TConfig, TCmd, TQueryReq> = {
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
      ...(options.rollback !== undefined ? { rollback: options.rollback } : {}),
      ...(this.onBudgetWarning !== undefined
        ? { budgetAdvisor: this.budgetAdvisorConfig ?? true }
        : {}),
    };

    if (
      options.transferSnapshot === true &&
      snap.buffer instanceof ArrayBuffer &&
      snap.byteOffset === 0 &&
      snap.byteLength === snap.buffer.byteLength
    ) {
      this.sender.postMessage(msg, [snap.buffer]);
    } else {
      this.sender.postMessage(msg);
    }
    return sessionId;
  }

  public enqueue(command: TCmd, branchId?: number): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'enqueue',
      sessionId: this.sessionId,
      command,
      ...(branchId !== undefined ? { branchId } : {}),
    });
  }

  public enqueueBatch(commands: readonly TCmd[], branchId?: number): void {
    this.assertNotDisposed();
    if (commands.length === 0) return;
    this.sender.postMessage({
      type: 'enqueueBatch',
      sessionId: this.sessionId,
      commands,
      ...(branchId !== undefined ? { branchId } : {}),
    });
  }

  public setPaused(paused: boolean): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'setPaused',
      sessionId: this.sessionId,
      paused,
    });
  }

  public setClockDilation(rateMultiplier: number): void {
    this.assertNotDisposed();
    if (!Number.isFinite(rateMultiplier)) {
      return;
    }
    const clamped = Math.max(
      MIN_CLOCK_DILATION_RATE,
      Math.min(MAX_CLOCK_DILATION_RATE, rateMultiplier),
    );
    this.clockRateMultiplier = clamped;
    this.sender.postMessage({
      type: 'setClockDilation',
      sessionId: this.sessionId,
      rateMultiplier: clamped,
    });
  }

  public setInputDelay(inputDelayTicks: number): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'setInputDelay',
      sessionId: this.sessionId,
      inputDelayTicks,
    });
  }

  public stepOnce(): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'stepOnce',
      sessionId: this.sessionId,
    });
  }

  public pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
    options?: { readonly confirmed?: boolean },
  ): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'remoteTick',
      sessionId: this.sessionId,
      branchId,
      tick,
      commands,
      ...(options?.confirmed !== undefined ? { confirmed: options.confirmed } : {}),
    });
  }

  public pushRemoteCatchup(
    branchId: number,
    ticks: readonly RemoteTickEntry<TCmd>[],
  ): void {
    this.assertNotDisposed();
    if (ticks.length === 0) return;
    this.sender.postMessage({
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
    this.sender.postMessage({
      type: 'remoteBranch',
      sessionId: this.sessionId,
      branchId: branchId >>> 0,
      targetTick,
      ...(pause !== undefined ? { pause } : {}),
    });
  }

  public pushPeerInputHints(
    branchId: number,
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
  ): void {
    this.assertNotDisposed();
    if (entries.length === 0) return;
    this.sender.postMessage({
      type: 'peerInputHints',
      sessionId: this.sessionId,
      branchId: branchId >>> 0,
      senderSlot: senderSlot >>> 0,
      entries,
    });
  }

  public clearPeerInputHints(branchId: number, senderSlot: number): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'clearPeerInputHints',
      sessionId: this.sessionId,
      branchId: branchId >>> 0,
      senderSlot: senderSlot >>> 0,
    });
  }

  public exportState(
    options: ExportStateOptions = {},
  ): Promise<ExportedWorkerState<TCmd>> {
    if (this.disposed) {
      return Promise.reject(new Error(`${this.hostLabel} has already been disposed`));
    }
    if (this.sessionId === 0) {
      return Promise.reject(
        new Error(`${this.hostLabel} session has not been initialized`),
      );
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
      try {
        this.sender.postMessage({
          type: 'exportState',
          sessionId: activeSession,
          requestId,
          ...(options.includeCommands === true ? { includeCommands: true } : {}),
          ...(options.targetTick !== undefined
            ? { targetTick: options.targetTick }
            : {}),
        });
      } catch (err: unknown) {
        this.pendingExports.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public query(request: TQueryReq): Promise<TQueryRes> {
    if (this.disposed) {
      return Promise.reject(new Error(`${this.hostLabel} has already been disposed`));
    }
    if (this.sessionId === 0) {
      return Promise.reject(
        new Error(`${this.hostLabel} session has not been initialized`),
      );
    }

    const requestId = this.nextQueryRequestId;
    this.nextQueryRequestId = ((this.nextQueryRequestId + 1) >>> 0) || 1;
    const activeSession = this.sessionId;

    return new Promise<TQueryRes>((resolve, reject) => {
      this.pendingQueries.set(requestId, {
        sessionId: activeSession,
        resolve,
        reject,
      });
      try {
        this.sender.postMessage({
          type: 'query',
          sessionId: activeSession,
          requestId,
          request,
        });
      } catch (err: unknown) {
        this.pendingQueries.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public seek(targetTick: number, pause = true): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'seek',
      sessionId: this.sessionId,
      targetTick,
      pause,
    });
  }

  public branch(targetTick: number, pause = false): void {
    this.assertNotDisposed();
    this.sender.postMessage({
      type: 'branch',
      sessionId: this.sessionId,
      targetTick,
      pause,
    });
  }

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
    this.lastSyncTestReproBundle = null;
    this.confirmedEventsQueue.length = 0;
    this.rejectPendingExports(
      new Error(`${this.hostLabel} disposed before exportState completed`),
    );
    this.rejectPendingQueries(
      new Error(`${this.hostLabel} disposed before query completed`),
    );
    this.sender.dispose();
  }

  protected handleTransportError(message: string): void {
    if (this.disposed) {
      return;
    }
    const err = new Error(message);
    this.rejectPendingExports(err);
    this.rejectPendingQueries(err);
    this.onError?.(message);
  }

  protected handleRuntimeMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>,
  ): void {
    if (this.disposed) {
      return;
    }

    if (message.type === 'error') {
      if (message.sessionId === this.sessionId || message.sessionId === 0) {
        const err = new Error(message.message);
        this.rejectPendingExports(err);
        this.rejectPendingQueries(err);
        if (message.syncTestRepro !== undefined) {
          this.lastSyncTestReproBundle = message.syncTestRepro;
          this.onSyncTestMismatch?.(message.syncTestRepro);
        }
        if (!this.disposed) {
          this.onError?.(message.message);
        }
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

    if (message.type === 'queryResult') {
      const pending = this.pendingQueries.get(message.requestId);
      if (pending !== undefined && pending.sessionId === this.sessionId) {
        this.pendingQueries.delete(message.requestId);
        pending.resolve(message.result);
      }
      return;
    }

    if (message.type === 'queryError') {
      const pending = this.pendingQueries.get(message.requestId);
      if (pending !== undefined && pending.sessionId === this.sessionId) {
        this.pendingQueries.delete(message.requestId);
        pending.reject(new Error(message.message));
      }
      return;
    }

    if (message.type === 'budgetWarning') {
      if (!this.disposed && (message.sessionId >>> 0) === this.sessionId) {
        this.onBudgetWarning?.(message.warning);
      }
      return;
    }

    if (message.type === 'status') {
      this.telemetry = message.telemetry;
      this.processConfirmedEvents(message.confirmedEvents, message.telemetry);
      if (!this.disposed && (message.sessionId >>> 0) === this.sessionId) {
        this.onStatus?.(message.telemetry);
      }
      return;
    }

    // Retire the previous front buffer and return non-empty Transferables to the runtime.
    // 0-byte frames use no-transfer mode on WorkerRuntime and are intentionally not recycled.
    const previousFrame = this.frontFrame;
    this.frontFrame = null;
    if (previousFrame !== null) {
      const retiredBuf = previousFrame.unitBuf;
      if (retiredBuf.byteLength > 0) {
        this.sender.postMessage(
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
    const expectedSession = this.sessionId;
    this.frontFrame = nextFrame;
    this.lastFrameKind = frameKind;
    this.telemetry = message.telemetry;
    this.lastFrameReceivedMs = this.now();
    if (
      !this.disposed &&
      this.sessionId === expectedSession &&
      (message.sessionId >>> 0) === expectedSession
    ) {
      this.onFrame?.(nextFrame, message.telemetry, frameKind);
    }
    this.processConfirmedEvents(
      message.confirmedEvents,
      message.telemetry,
      expectedSession,
    );
    if (
      frameKind === 'live' &&
      !this.disposed &&
      this.sessionId === expectedSession &&
      (message.sessionId >>> 0) === expectedSession
    ) {
      this.onLiveTick?.(nextFrame, message.telemetry);
    }
  }

  private processConfirmedEvents(
    events: readonly ConfirmedTickEvent<THud>[] | undefined,
    telemetry: WorkerTelemetry,
    expectedSession: number = this.sessionId,
  ): void {
    if (events === undefined || events.length === 0) {
      return;
    }
    for (let i = 0; i < events.length; i += 1) {
      if (this.disposed || this.sessionId !== expectedSession) {
        return;
      }
      const ev = events[i];
      if (ev === undefined) continue;
      if (this.confirmedEventsQueue.length >= this.maxConfirmedEvents) {
        this.confirmedEventsQueue.shift();
      }
      this.confirmedEventsQueue.push(ev);
      if (!this.disposed && this.sessionId === expectedSession) {
        this.onConfirmedTick?.(ev, telemetry);
      }
    }
  }

  private beginSession(): number {
    this.assertNotDisposed();
    this.rejectPendingExports(
      new Error(`${this.hostLabel} session superseded before exportState completed`),
    );
    this.rejectPendingQueries(
      new Error(`${this.hostLabel} session superseded before query completed`),
    );
    this.sessionId = ((this.sessionId + 1) >>> 0) || 1;
    this.clockRateMultiplier = 1;
    this.frontFrame = null;
    this.lastFrameKind = null;
    this.telemetry = null;
    this.lastSyncTestReproBundle = null;
    this.confirmedEventsQueue.length = 0;
    this.lastFrameReceivedMs = this.now();
    return this.sessionId;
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

  private rejectPendingQueries(reason: Error): void {
    if (this.pendingQueries.size === 0) {
      return;
    }
    const entries = Array.from(this.pendingQueries.values());
    this.pendingQueries.clear();
    for (let i = 0; i < entries.length; i++) {
      entries[i]?.reject(reason);
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`${this.hostLabel} has already been disposed`);
    }
  }
}
