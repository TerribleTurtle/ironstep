import type {
  CommandPayloadComparator,
  InputPredictor,
} from '../sim/inputPredictor.ts';
import { Timeline } from '../sim/timeline.ts';
import {
  DEFAULT_BUDGET_SNAPSHOT_BYTES,
  DEFAULT_BUDGET_STEP_RATIO,
  DEFAULT_TICK_HZ,
  validateTickHz,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorCallback,
  DevBudgetAdvisorConfig,
  DevBudgetWarning,
  PackedFrameMeta,
  RollbackConfig,
  SimModule,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { RollbackDriver, SyncTestMismatchError } from './rollbackDriver.ts';
import type {
  ConfirmedTickEvent,
  HostToWorkerMessage,
  PeerInputHintEntry,
  RemoteTickEntry,
  WorkerFrameKind,
  WorkerMessageEventLike,
  WorkerTelemetry,
  WorkerToHostMessage,
  WorkerTransferableLike,
  WorkerTransport,
} from './workerProtocol.ts';

export type {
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
  WorkerTransport,
} from './workerProtocol.ts';

export const DEFAULT_BUFFER_POOL_SIZE = 3 as const;
export const DEFAULT_SNAPSHOT_INTERVAL_TICKS = 40 as const;
export const DEFAULT_MAX_SNAPSHOTS = 128 as const;
export const DEFAULT_MAX_STEPS_PER_PUMP = 4 as const;
export const DEFAULT_MAX_CONFIRMED_EVENTS_PER_FLUSH = 64 as const;
export const MIN_CLOCK_DILATION_RATE = 0.9 as const;
export const MAX_CLOCK_DILATION_RATE = 1.1 as const;

export interface RuntimeTimerHandle {
  readonly id: number;
}

export interface RuntimeScheduler {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle;
  clearTimeout(handle: RuntimeTimerHandle): void;
}

export interface WorkerRuntimeOptions<
  TCmd extends BaseSimCommand = BaseSimCommand,
  TConfig extends BaseSimConfig = BaseSimConfig,
> {
  readonly bufferPoolSize?: number;
  readonly snapshotIntervalTicks?: number;
  readonly maxSnapshots?: number;
  /** Optional byte budget for non-floor `Timeline` ring snapshots. */
  readonly maxTotalSnapshotBytes?: number;
  readonly maxStepsPerPump?: number;
  readonly tickHz?: number;
  readonly scheduler?: RuntimeScheduler;
  /** Optional pluggable remote-input predictor for rollback mode (injected in Worker, never across postMessage). */
  readonly inputPredictor?: InputPredictor<TCmd>;
  /** Optional custom command payload comparator ignoring tick/seq for rollback prediction matching. */
  readonly commandComparator?: CommandPayloadComparator<TCmd>;
  /** Maximum confirmed tick events attached per host flush (defaults to `64`). */
  readonly maxConfirmedEventsPerFlush?: number;
  /** Optional binary config encoder used to populate `configHex` on Sync-Test repro bundles. */
  readonly encodeConfig?: (config: TConfig) => Uint8Array;
  /** Optional binary command-stream encoder used to populate `replayStreamHex` on Sync-Test repro bundles. */
  readonly encodeReplayCommandStream?: (
    commands: readonly TCmd[],
    config?: TConfig,
  ) => Uint8Array;
  /** Optional callback fired inside the runtime when a Sync-Test hash mismatch emits a repro bundle. */
  readonly onSyncTestMismatch?: (bundle: SyncTestReproBundle<TCmd>) => void;
  /** Optional opt-in dev budget advisor callback (zero-cost when omitted). */
  readonly onBudgetWarning?: DevBudgetAdvisorCallback;
  /** Optional thresholds for the opt-in dev budget advisor. */
  readonly budgetAdvisor?: DevBudgetAdvisorConfig;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

function createDefaultScheduler(): RuntimeScheduler {
  return {
    now: () => performance.now(),
    setTimeout: (callback, delayMs) => {
      const id = Number(globalThis.setTimeout(callback, delayMs));
      return { id };
    },
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle.id);
    },
  };
}

/**
 * Worker-side simulation runtime driving any deterministic SimModule.
 * Supports pluggable local (20Hz self-timed) vs. remote (server-pushed) clocks,
 * a 3-buffer Transferable ArrayBuffer ring, and 100x+ rewind/branch seeking
 * that skips intermediate render-frame packs.
 */
export class WorkerRuntime<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  private readonly sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>;
  private readonly transport: WorkerTransport<TWorldDelta, THud, TCmd, TQueryRes>;
  private readonly scheduler: RuntimeScheduler;
  private readonly bufferPoolSize: number;
  private readonly explicitSnapshotIntervalTicks: number | undefined;
  private snapshotIntervalTicks: number;
  private readonly maxStepsPerPump: number;
  private readonly defaultTickHz: number;
  private readonly timeline: Timeline<TCmd>;
  private readonly inputPredictor: InputPredictor<TCmd> | undefined;
  private readonly commandComparator: CommandPayloadComparator<TCmd> | undefined;
  private readonly maxConfirmedEventsPerFlush: number;
  private readonly encodeConfig: ((config: TConfig) => Uint8Array) | undefined;
  private readonly encodeReplayCommandStream:
    | ((commands: readonly TCmd[], config?: TConfig) => Uint8Array)
    | undefined;
  private readonly onSyncTestMismatch:
    | ((bundle: SyncTestReproBundle<TCmd>) => void)
    | undefined;
  private readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
  private readonly runtimeBudgetAdvisorConfig: DevBudgetAdvisorConfig | undefined;

  private budgetAdvisorActive = false;
  private hostBudgetAdvisorActive = false;
  private budgetStepRatio: number = DEFAULT_BUDGET_STEP_RATIO;
  private budgetMaxSnapshotBytes: number = DEFAULT_BUDGET_SNAPSHOT_BYTES;
  private budgetStepCooldownTicks: number = DEFAULT_TICK_HZ;
  private lastStepBudgetWarnTick = -1;
  private warnedMissingSerializeInto = false;
  private lastWarnedSnapshotBytes = 0;

  private rollbackDriver: RollbackDriver<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  > | null = null;
  private readonly pendingConfirmedEvents: ConfirmedTickEvent<THud>[] = [];
  private lastEmittedConfirmedTick = -1;
  private readonly speculativeHudRing: (
    | {
        readonly branchId: number;
        readonly tick: number;
        readonly rootHash: number;
        readonly hud: THud | undefined;
      }
    | null
  )[] = new Array(64).fill(null);
  private scratchHudBuffer: ArrayBuffer | null = null;

  private sessionId = 0;
  private initialized = false;
  private disposed = false;
  private seed = 0;
  private config: TConfig | null = null;
  private tickHz: number;
  private clockRateMultiplier = 1;

  private clockMode: ClockMode = 'local';
  private paused = false;
  private currentTick = 0;
  private maxRecordedTick = 0;
  private confirmedRemoteTick = 0;
  private readonly unconfirmedRemoteStates = new Map<
    number,
    {
      readonly hashes: ReturnType<
        SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']
      >;
      readonly snapshot: Uint8Array;
      readonly hud: THud | undefined;
    }
  >();
  private activeUnits = 0;
  private nextLocalSeq = 0;

  private unitBufferBytes = 0;
  private freeBuffers: ArrayBuffer[] = [];
  private lastPackedWorldVersion = -1;
  private lastPackedTerrainVersion = -1;
  private pendingFrameFlush = false;
  private pendingFrameKind: WorkerFrameKind = 'seek';

  private timerHandle: RuntimeTimerHandle | null = null;
  private loopAnchorMs = 0;
  private loopStepCount = 0;
  private nextTickDeadlineMs = 0;

  private lastSimMs = 0;
  private simEmaMs = 0;
  private droppedFrameCount = 0;
  private lastSeekTicks = 0;
  private lastSeekMs = 0;

  public constructor(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    transport: WorkerTransport<TWorldDelta, THud, TCmd, TQueryRes>,
    options: WorkerRuntimeOptions<TCmd, TConfig> = {},
  ) {
    const bufferPoolSize = options.bufferPoolSize ?? DEFAULT_BUFFER_POOL_SIZE;
    const defaultTickHz = validateTickHz(options.tickHz ?? DEFAULT_TICK_HZ);
    const explicitSnapshotIntervalTicks = options.snapshotIntervalTicks;
    const snapshotIntervalTicks =
      explicitSnapshotIntervalTicks ??
      Math.max(
        1,
        Math.round(
          DEFAULT_SNAPSHOT_INTERVAL_TICKS * (defaultTickHz / DEFAULT_TICK_HZ),
        ),
      );
    const maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    const maxStepsPerPump = options.maxStepsPerPump ?? DEFAULT_MAX_STEPS_PER_PUMP;
    const maxConfirmedEventsPerFlush =
      options.maxConfirmedEventsPerFlush ?? DEFAULT_MAX_CONFIRMED_EVENTS_PER_FLUSH;

    if (!Number.isInteger(bufferPoolSize) || bufferPoolSize < 1) {
      throw new RangeError(`bufferPoolSize must be >= 1, got ${bufferPoolSize}`);
    }
    if (!Number.isInteger(snapshotIntervalTicks) || snapshotIntervalTicks < 1) {
      throw new RangeError(
        `snapshotIntervalTicks must be >= 1, got ${snapshotIntervalTicks}`,
      );
    }
    if (!Number.isInteger(maxStepsPerPump) || maxStepsPerPump < 1) {
      throw new RangeError(`maxStepsPerPump must be >= 1, got ${maxStepsPerPump}`);
    }
    if (
      !Number.isInteger(maxConfirmedEventsPerFlush) ||
      maxConfirmedEventsPerFlush < 1
    ) {
      throw new RangeError(
        `maxConfirmedEventsPerFlush must be >= 1, got ${maxConfirmedEventsPerFlush}`,
      );
    }

    this.sim = sim;
    this.transport = transport;
    this.scheduler = options.scheduler ?? createDefaultScheduler();
    this.bufferPoolSize = bufferPoolSize;
    this.explicitSnapshotIntervalTicks = explicitSnapshotIntervalTicks;
    this.snapshotIntervalTicks = snapshotIntervalTicks;
    this.maxStepsPerPump = maxStepsPerPump;
    this.defaultTickHz = defaultTickHz;
    this.tickHz = defaultTickHz;
    this.timeline = new Timeline<TCmd>({
      maxSnapshots,
      ...(options.maxTotalSnapshotBytes !== undefined
        ? { maxTotalSnapshotBytes: options.maxTotalSnapshotBytes }
        : {}),
    });
    this.inputPredictor = options.inputPredictor;
    this.commandComparator = options.commandComparator;
    this.maxConfirmedEventsPerFlush = maxConfirmedEventsPerFlush;
    this.encodeConfig = options.encodeConfig;
    this.encodeReplayCommandStream = options.encodeReplayCommandStream;
    this.onSyncTestMismatch = options.onSyncTestMismatch;
    this.onBudgetWarning = options.onBudgetWarning;
    this.runtimeBudgetAdvisorConfig = options.budgetAdvisor;
  }

  public getTelemetry(): WorkerTelemetry {
    const confirmedTick =
      this.clockMode === 'rollback' && this.rollbackDriver !== null
        ? this.rollbackDriver.getConfirmedTick()
        : this.clockMode === 'remote'
          ? this.confirmedRemoteTick
          : this.currentTick;
    const rollback =
      this.rollbackDriver !== null ? this.rollbackDriver.getTelemetry() : undefined;

    return {
      sessionId: this.sessionId,
      tick: this.currentTick,
      minReplayableTick: this.timeline.minReplayableTick,
      maxRecordedTick: this.maxRecordedTick,
      branchId: this.timeline.branchId,
      paused: this.paused,
      clockMode: this.clockMode,
      activeUnits: this.activeUnits,
      simMs: this.lastSimMs,
      simEmaMs: this.simEmaMs,
      snapshotCount: this.timeline.getSnapshotCount(),
      freeBufferCount: this.freeBuffers.length,
      droppedFrameCount: this.droppedFrameCount,
      lastSeekTicks: this.lastSeekTicks,
      lastSeekMs: this.lastSeekMs,
      confirmedTick,
      ...(rollback !== undefined ? { rollback } : {}),
    };
  }

  public handleMessage(message: HostToWorkerMessage<TConfig, TCmd, TQueryReq>): void {
    if (this.disposed) {
      return;
    }

    try {
      switch (message.type) {
        case 'init':
          this.handleInit(
            message.sessionId,
            message.seed,
            message.config,
            message.clockMode ?? 'local',
            message.paused ?? false,
            message.rollback,
            message.budgetAdvisor,
          );
          return;

        case 'loadSnapshot':
          this.handleLoadSnapshot(message);
          return;

        case 'enqueue':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleEnqueue(message.command, message.branchId);
          return;

        case 'enqueueBatch':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleEnqueueBatch(message.commands, message.branchId);
          return;

        case 'setPaused':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleSetPaused(message.paused);
          return;

        case 'stepOnce':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleStepOnce();
          return;

        case 'remoteTick':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteTicks(
            message.branchId,
            [{ tick: message.tick, commands: message.commands }],
            'live',
            message.confirmed !== false,
          );
          return;

        case 'remoteCatchup':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteTicks(message.branchId, message.ticks, 'catchup', true);
          return;

        case 'remoteBranch':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteBranch(message.branchId, message.targetTick, message.pause);
          return;

        case 'peerInputHints':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handlePeerInputHints(message.branchId, message.senderSlot, message.entries);
          return;

        case 'clearPeerInputHints':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleClearPeerInputHints(message.branchId, message.senderSlot);
          return;

        case 'seek':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleSeek(message.targetTick, message.pause ?? true);
          return;

        case 'branch':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleBranch(message.targetTick, message.pause ?? false);
          return;

        case 'exportState':
          this.handleExportState(
            message.sessionId,
            message.requestId,
            message.includeCommands ?? false,
            message.targetTick,
          );
          return;

        case 'query':
          this.handleQuery(message.sessionId, message.requestId, message.request);
          return;

        case 'setClockDilation':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleSetClockDilation(message.rateMultiplier);
          return;

        case 'setInputDelay':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleSetInputDelay(message.inputDelayTicks);
          return;

        case 'recycle':
          this.handleRecycle(message.sessionId, message.buf);
          return;

        case 'dispose':
          this.dispose();
          return;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const syncTestRepro =
        err instanceof SyncTestMismatchError
          ? (this.rollbackDriver?.getLastSyncTestReproBundle() ?? undefined)
          : undefined;
      this.transport.postMessage({
        type: 'error',
        sessionId: this.sessionId,
        message: msg,
        ...(syncTestRepro !== undefined ? { syncTestRepro } : {}),
      });
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearTimer();
    this.freeBuffers.length = 0;
    this.timeline.clear(0);
    this.rollbackDriver = null;
    this.pendingConfirmedEvents.length = 0;
    this.speculativeHudRing.fill(null);
    this.unconfirmedRemoteStates.clear();
    this.initialized = false;
  }

  private isActiveSession(sessionId: number): boolean {
    return this.initialized && (sessionId >>> 0) === this.sessionId;
  }

  private setupRollbackDriver(
    clockMode: ClockMode,
    rollbackConfig: RollbackConfig | undefined,
    baseTick: number,
    hashes: ReturnType<SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']>,
  ): void {
    const syncTestActive =
      (rollbackConfig?.syncTest?.fixedFrames ?? 0) > 0 ||
      rollbackConfig?.syncTest?.chaos === true;
    if (clockMode === 'rollback' || syncTestActive) {
      const activeConfig = this.config;
      let configHex = '';
      if (this.encodeConfig !== undefined && activeConfig !== null) {
        try {
          configHex = bytesToHex(this.encodeConfig(activeConfig));
        } catch {
          configHex = '';
        }
      }
      const streamEncoder = this.encodeReplayCommandStream;
      const encodeStreamForSession =
        streamEncoder !== undefined
          ? (commands: readonly TCmd[]): Uint8Array =>
              streamEncoder(commands, activeConfig ?? undefined)
          : undefined;
      this.rollbackDriver = new RollbackDriver<
        TConfig,
        TCmd,
        TWorldDelta,
        THud,
        TQueryReq,
        TQueryRes
      >({
        ...(rollbackConfig !== undefined ? { config: rollbackConfig } : {}),
        ...(this.inputPredictor !== undefined
          ? { inputPredictor: this.inputPredictor }
          : {}),
        ...(this.commandComparator !== undefined
          ? { commandComparator: this.commandComparator }
          : {}),
        ...(() => {
          const maxSnapBytes = this.sim.getMaxSnapshotByteLength?.();
          return maxSnapBytes !== undefined &&
            Number.isInteger(maxSnapBytes) &&
            maxSnapBytes > 0
            ? { initialSlotByteCapacity: maxSnapBytes }
            : {};
        })(),
        seed: this.seed,
        configHex,
        ...(encodeStreamForSession !== undefined
          ? { encodeReplayCommandStream: encodeStreamForSession }
          : {}),
        ...(this.onSyncTestMismatch !== undefined
          ? { onSyncTestMismatch: this.onSyncTestMismatch }
          : {}),
      });
      this.rollbackDriver.reset(baseTick, this.sim, hashes);
    } else {
      this.rollbackDriver = null;
    }
  }

  private handleInit(
    sessionId: number,
    seed: number,
    config: TConfig,
    clockMode: ClockMode,
    paused: boolean,
    rollbackConfig?: RollbackConfig,
    hostBudgetAdvisor?: DevBudgetAdvisorConfig | true,
  ): void {
    this.clearTimer();
    this.initialized = false;
    this.sessionId = sessionId >>> 0;
    this.freeBuffers = [];
    this.timeline.clear(0);
    this.seed = seed >>> 0;
    const resolvedTickHz = validateTickHz(config.tickHz ?? this.defaultTickHz);
    this.tickHz = resolvedTickHz;
    this.snapshotIntervalTicks =
      this.explicitSnapshotIntervalTicks ??
      Math.max(
        1,
        Math.round(
          DEFAULT_SNAPSHOT_INTERVAL_TICKS * (resolvedTickHz / DEFAULT_TICK_HZ),
        ),
      );
    this.config = { ...config };
    this.clockMode = clockMode;
    this.paused = paused;
    this.resetSessionCounters(0);
    this.configureBudgetAdvisor(hostBudgetAdvisor);

    this.sim.init(this.seed, this.config);
    this.sim.setBranchId?.(0);
    const initHashes = this.sim.hash();
    const initSnapshot = this.sim.serialize();
    this.timeline.saveSnapshot(0, initSnapshot, initHashes);
    this.setupRollbackDriver(clockMode, rollbackConfig, 0, initHashes);

    this.allocateBufferPool();

    this.initialized = true;
    this.checkSessionBudgetOnInit(initSnapshot.byteLength);
    this.emitFrame('seek');
    this.syncLocalLoop();
  }

  private handleLoadSnapshot(
    message: Extract<
      HostToWorkerMessage<TConfig, TCmd, TQueryReq>,
      { readonly type: 'loadSnapshot' }
    >,
  ): void {
    this.clearTimer();
    this.initialized = false;
    this.sessionId = message.sessionId >>> 0;
    this.freeBuffers = [];
    this.timeline.clear(0);

    const snapshotTick = message.snapshotTick;
    if (!Number.isInteger(snapshotTick) || snapshotTick < 0 || snapshotTick > 0xffffffff) {
      throw new RangeError(
        `WorkerRuntime.loadSnapshot invalid snapshotTick: ${snapshotTick}`,
      );
    }
    const nextBranchId = (message.branchId ?? 0) >>> 0;

    this.sim.deserialize(message.snapshot);
    const simTick = this.sim.getTick?.();
    if (simTick !== undefined && simTick !== snapshotTick) {
      throw new Error(
        `WorkerRuntime.loadSnapshot tick mismatch: snapshot has tick ${simTick}, expected ${snapshotTick}`,
      );
    }

    const hashes = this.sim.hash();
    const actualRoot = hashes.root >>> 0;
    const expectedRoot = message.expectedRootHash >>> 0;
    if (actualRoot !== expectedRoot) {
      const actualHex = actualRoot.toString(16).padStart(8, '0');
      const expectedHex = expectedRoot.toString(16).padStart(8, '0');
      throw new Error(
        `WorkerRuntime.loadSnapshot root hash mismatch at tick ${snapshotTick}: got 0x${actualHex}, expected 0x${expectedHex}`,
      );
    }

    const resolvedTickHz = validateTickHz(message.config.tickHz ?? this.defaultTickHz);
    this.tickHz = resolvedTickHz;
    this.snapshotIntervalTicks =
      this.explicitSnapshotIntervalTicks ??
      Math.max(
        1,
        Math.round(
          DEFAULT_SNAPSHOT_INTERVAL_TICKS * (resolvedTickHz / DEFAULT_TICK_HZ),
        ),
      );
    this.sim.setBranchId?.(nextBranchId);
    this.seed = message.seed >>> 0;
    this.config = { ...message.config };
    this.clockMode = message.clockMode ?? 'remote';
    this.paused = message.paused ?? false;
    this.resetSessionCounters(snapshotTick);
    this.configureBudgetAdvisor(message.budgetAdvisor);

    this.timeline.hydrateFromSnapshot(
      snapshotTick,
      message.snapshot,
      hashes,
      nextBranchId,
    );
    this.allocateBufferPool();
    this.checkSessionBudgetOnInit(message.snapshot.byteLength);

    const catchupTicks = message.catchupTicks;
    if (catchupTicks !== undefined && catchupTicks.length > 0) {
      const t0 = this.scheduler.now();
      const advanced = this.advanceRemoteTickEntries(nextBranchId, catchupTicks, true);
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.lastSeekTicks = advanced;
      this.lastSeekMs = elapsed;
      if (advanced > 0) {
        this.recordSimTiming(elapsed / advanced);
      }
    }
    this.confirmedRemoteTick = this.currentTick;
    this.lastEmittedConfirmedTick = this.currentTick;

    const hydratedHashes = this.currentTick === snapshotTick ? hashes : this.sim.hash();
    this.setupRollbackDriver(
      this.clockMode,
      message.rollback,
      this.currentTick,
      hydratedHashes,
    );

    this.initialized = true;
    this.emitFrame('catchup');
    this.syncLocalLoop();
  }

  private resetSessionCounters(tick: number): void {
    this.currentTick = tick;
    this.maxRecordedTick = tick;
    this.confirmedRemoteTick = tick;
    this.unconfirmedRemoteStates.clear();
    this.activeUnits = 0;
    this.nextLocalSeq = 0;
    this.clockRateMultiplier = 1;
    this.pendingConfirmedEvents.length = 0;
    this.speculativeHudRing.fill(null);
    this.lastEmittedConfirmedTick = tick;
    this.lastSimMs = 0;
    this.simEmaMs = 0;
    this.droppedFrameCount = 0;
    this.lastSeekTicks = 0;
    this.lastSeekMs = 0;
    this.lastPackedWorldVersion = -1;
    this.lastPackedTerrainVersion = -1;
    this.pendingFrameFlush = false;
    this.pendingFrameKind = 'seek';
  }

  private allocateBufferPool(): void {
    const requestedBytes = this.sim.getRenderBufferByteLength();
    if (!Number.isInteger(requestedBytes) || requestedBytes < 0) {
      throw new RangeError(
        `SimModule.getRenderBufferByteLength() must return a non-negative integer, got ${requestedBytes}`,
      );
    }
    this.unitBufferBytes = requestedBytes;
    this.freeBuffers = [];
    if (requestedBytes === 0) {
      // Explicit no-transfer mode: 0-byte frames never borrow from or drain the recycle pool.
      return;
    }
    for (let i = 0; i < this.bufferPoolSize; i++) {
      this.freeBuffers.push(new ArrayBuffer(requestedBytes));
    }
  }

  private assertLocalClockForMutation(action: string): void {
    if (this.clockMode !== 'local') {
      throw new Error(
        `WorkerRuntime cannot execute local "${action}" while clockMode is "${this.clockMode}"`,
      );
    }
  }

  private handleEnqueue(command: TCmd, packetBranchId?: number): void {
    if (this.clockMode === 'remote') {
      throw new Error(
        'WorkerRuntime cannot execute local "enqueue" while clockMode is "remote"',
      );
    }
    if (
      packetBranchId !== undefined &&
      !this.timeline.isCurrentBranch(packetBranchId)
    ) {
      return;
    }

    if (this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      this.rollbackDriver.enqueueLocalCommand(command);
      return;
    }

    // Issuing a new live command while previewing an earlier tick forks the branch cleanly.
    this.forkIfPreviewing();

    this.recordLocalCommand(command);
  }

  private handleEnqueueBatch(
    commands: readonly TCmd[],
    packetBranchId?: number,
  ): void {
    if (this.clockMode === 'remote') {
      throw new Error(
        'WorkerRuntime cannot execute local "enqueueBatch" while clockMode is "remote"',
      );
    }
    if (
      packetBranchId !== undefined &&
      !this.timeline.isCurrentBranch(packetBranchId)
    ) {
      return;
    }

    let hasDefinedCommand = false;
    for (let i = 0; i < commands.length; i++) {
      if (commands[i] !== undefined) {
        hasDefinedCommand = true;
        break;
      }
    }
    if (!hasDefinedCommand) {
      return;
    }

    if (this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (cmd !== undefined) {
          this.rollbackDriver.enqueueLocalCommand(cmd);
        }
      }
      return;
    }

    // Validate and fork once before recording the batch so commands 2..N are not dropped
    // after branchAt() increments timeline.branchId.
    this.forkIfPreviewing();

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        this.recordLocalCommand(cmd);
      }
    }
  }

  private forkIfPreviewing(): void {
    if (this.currentTick < this.maxRecordedTick) {
      this.timeline.branchAt(this.currentTick);
      this.sim.setBranchId?.(this.timeline.branchId);
      this.maxRecordedTick = this.currentTick;
      this.lastPackedWorldVersion = -1;
    }
  }

  private recordLocalCommand(command: TCmd): void {
    const scheduledTick =
      command.tick > this.currentTick ? command.tick : this.currentTick + 1;
    const seq = this.nextLocalSeq;
    this.nextLocalSeq = (this.nextLocalSeq + 1) >>> 0;

    const stamped: TCmd = {
      ...command,
      tick: scheduledTick,
      seq,
    };
    this.timeline.recordCommand(stamped);
  }

  private handleSetPaused(paused: boolean): void {
    if (this.paused === paused) {
      if (paused && this.clockMode === 'rollback' && this.rollbackDriver !== null) {
        if (this.rollbackDriver.snapToConfirmed(this.sim)) {
          this.currentTick = this.rollbackDriver.getConfirmedTick();
          this.lastPackedWorldVersion = -1;
          this.lastPackedTerrainVersion = -1;
          this.emitFrame('seek');
          return;
        }
      }
      this.emitStatus();
      return;
    }
    this.paused = paused;
    if (paused && this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      const snapped = this.rollbackDriver.snapToConfirmed(this.sim);
      this.syncLocalLoop();
      if (snapped) {
        this.currentTick = this.rollbackDriver.getConfirmedTick();
        this.lastPackedWorldVersion = -1;
        this.lastPackedTerrainVersion = -1;
        this.emitFrame('seek');
        return;
      }
    } else {
      this.syncLocalLoop();
    }
    this.emitStatus();
  }

  private handleSetClockDilation(rateMultiplier: number): void {
    if (!Number.isFinite(rateMultiplier)) {
      return;
    }
    const clamped = Math.max(
      MIN_CLOCK_DILATION_RATE,
      Math.min(MAX_CLOCK_DILATION_RATE, rateMultiplier),
    );
    if (clamped === this.clockRateMultiplier) {
      return;
    }
    const oldRate = this.clockRateMultiplier;
    this.clockRateMultiplier = clamped;

    if (
      this.initialized &&
      !this.disposed &&
      !this.paused &&
      this.isSelfTimedClockMode()
    ) {
      const now = this.scheduler.now();
      const remainingMs = Math.max(0, this.nextTickDeadlineMs - now);
      const scaledRemaining = remainingMs * (oldRate / clamped);
      const effectiveTickMs = 1000 / (this.tickHz * clamped);
      this.loopAnchorMs = now + scaledRemaining - effectiveTickMs;
      this.loopStepCount = 1;
      this.nextTickDeadlineMs = now + scaledRemaining;
      this.scheduleNextPump(scaledRemaining);
    }
  }

  private handleSetInputDelay(inputDelayTicks: number): void {
    if (this.rollbackDriver !== null) {
      this.rollbackDriver.setInputDelayTicks(inputDelayTicks);
    }
  }

  private handleStepOnce(): void {
    this.assertLocalClockForMutation('stepOnce');
    this.paused = true;
    this.clearTimer();
    this.advanceSingleTick();
    this.emitFrame('live');
  }

  private handlePeerInputHints(
    branchId: number,
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
  ): void {
    if (
      !this.timeline.isCurrentBranch(branchId) ||
      this.clockMode !== 'rollback' ||
      this.rollbackDriver === null ||
      this.paused ||
      entries.length === 0
    ) {
      return;
    }

    const t0 = this.scheduler.now();
    const result = this.rollbackDriver.applyPeerInputHints(
      senderSlot,
      entries,
      this.sim,
      () => this.scheduler.now(),
    );
    if (result.didRollback) {
      this.lastPackedWorldVersion = -1;
      this.lastPackedTerrainVersion = -1;
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.recordSimTiming(elapsed);
      this.emitFrame('live');
    }
  }

  private handleClearPeerInputHints(branchId: number, senderSlot: number): void {
    if (
      !this.timeline.isCurrentBranch(branchId) ||
      this.clockMode !== 'rollback' ||
      this.rollbackDriver === null
    ) {
      return;
    }
    const t0 = this.scheduler.now();
    const result = this.rollbackDriver.clearPeerHintsForSlot(
      senderSlot,
      this.sim,
      () => this.scheduler.now(),
    );
    if (result.didRollback) {
      this.lastPackedWorldVersion = -1;
      this.lastPackedTerrainVersion = -1;
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.recordSimTiming(elapsed);
      this.emitFrame('live');
    }
  }

  private sampleCurrentHudSnapshot(): THud | undefined {
    if (
      this.scratchHudBuffer === null ||
      this.scratchHudBuffer.byteLength !== this.unitBufferBytes
    ) {
      this.scratchHudBuffer = new ArrayBuffer(this.unitBufferBytes);
    }
    return this.sim.packRenderFrame(
      this.scratchHudBuffer,
      this.lastPackedWorldVersion,
      this.lastPackedTerrainVersion,
    ).hud;
  }

  private lookupCachedHud(
    tick: number,
    hashes: ReturnType<
      SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']
    >,
  ): { readonly found: true; readonly hud: THud | undefined } | { readonly found: false } {
    const uTick = tick >>> 0;
    const cached = this.speculativeHudRing[uTick % 64];
    if (
      cached !== null &&
      cached !== undefined &&
      cached.branchId === this.timeline.branchId &&
      cached.tick === uTick &&
      cached.rootHash === (hashes.root >>> 0)
    ) {
      return { found: true, hud: cached.hud };
    }
    return { found: false };
  }

  private resolveConfirmedHud(
    tick: number,
    hashes: ReturnType<
      SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']
    >,
    simIsAtConfirmedTick = true,
  ): THud | undefined {
    const hit = this.lookupCachedHud(tick, hashes);
    if (hit.found) {
      return hit.hud;
    }
    if (simIsAtConfirmedTick) {
      return this.sampleCurrentHudSnapshot();
    }
    if (this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      return this.rollbackDriver.withRestoredRingTick(
        tick >>> 0,
        this.sim,
        () => this.sampleCurrentHudSnapshot(),
      );
    }
    return undefined;
  }

  private handleRemoteTicks(
    branchId: number,
    entries: readonly RemoteTickEntry<TCmd>[],
    requestedKind: WorkerFrameKind,
    isConfirmed = true,
  ): void {
    if (!this.timeline.isCurrentBranch(branchId)) {
      return;
    }
    if (entries.length === 0) {
      return;
    }

    if (this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      if (!isConfirmed) {
        return;
      }
      const t0 = this.scheduler.now();
      const emitConfirmed = requestedKind === 'live';
      const result = this.rollbackDriver.applyAuthoritativeTicks(
        branchId,
        entries,
        this.sim,
        this.timeline,
        this.snapshotIntervalTicks,
        () => this.scheduler.now(),
        (confirmedTick, hashes, simIsAtConfirmedTick) => {
          if (emitConfirmed) {
            this.pushConfirmedEvent(
              confirmedTick,
              hashes,
              this.resolveConfirmedHud(
                confirmedTick,
                hashes,
                simIsAtConfirmedTick ?? true,
              ),
            );
          }
        },
        (targetTick) => {
          const nearest = this.timeline.findNearestSnapshot(targetTick);
          this.restoreAndReplayHeadless(nearest, targetTick, false);
        },
      );
      if (result.confirmedCount === 0 && !result.didRollback) {
        return;
      }

      const prevCurrentTick = this.currentTick;
      this.maxRecordedTick = this.rollbackDriver.getConfirmedTick();
      if (!emitConfirmed && this.maxRecordedTick > this.lastEmittedConfirmedTick) {
        this.lastEmittedConfirmedTick = this.maxRecordedTick;
      }
      this.currentTick = this.rollbackDriver.getPredictedTick();

      if (result.didRollback) {
        this.lastPackedWorldVersion = -1;
        this.lastPackedTerrainVersion = -1;
        const elapsed = Math.max(0, this.scheduler.now() - t0);
        this.recordSimTiming(elapsed);
        if (this.budgetAdvisorActive) {
          this.checkSnapshotSizeBudget(
            this.rollbackDriver.getLastSnapshotBytes(),
            this.currentTick,
          );
        }
        this.emitFrame(requestedKind === 'catchup' ? 'catchup' : 'live');
      } else if (this.currentTick !== prevCurrentTick) {
        const elapsed = Math.max(0, this.scheduler.now() - t0);
        this.recordSimTiming(elapsed / Math.max(1, this.currentTick - prevCurrentTick));
        if (this.budgetAdvisorActive) {
          this.checkSnapshotSizeBudget(
            this.rollbackDriver.getLastSnapshotBytes(),
            this.currentTick,
          );
        }
        const resolvedKind: WorkerFrameKind =
          requestedKind === 'live' && this.currentTick - prevCurrentTick === 1
            ? 'live'
            : 'catchup';
        this.emitFrame(resolvedKind);
      } else {
        // Speculative prediction matched: flush confirmed events + telemetry without repacking a redundant frame.
        if (this.budgetAdvisorActive) {
          this.checkSnapshotSizeBudget(
            this.rollbackDriver.getLastSnapshotBytes(),
            this.currentTick,
          );
        }
        this.emitStatus();
      }
      return;
    }

    const wasPreviewing = this.currentTick < this.maxRecordedTick;
    const prevConfirmedRemoteTick = this.confirmedRemoteTick;
    const t0 = this.scheduler.now();
    const advanced = this.advanceRemoteTickEntries(branchId, entries, isConfirmed);

    let maxIncomingTick = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry !== undefined && entry.tick > maxIncomingTick) {
        maxIncomingTick = entry.tick >>> 0;
      }
    }

    if (isConfirmed) {
      const confirmedTarget = Math.min(this.currentTick, maxIncomingTick);
      if (confirmedTarget > this.confirmedRemoteTick) {
        this.confirmedRemoteTick = confirmedTarget;
      }
      if (requestedKind === 'live' && this.confirmedRemoteTick > prevConfirmedRemoteTick) {
        const deferCurrentToEmitFrame =
          advanced === 1 &&
          !wasPreviewing &&
          this.confirmedRemoteTick === this.currentTick &&
          !this.unconfirmedRemoteStates.has(this.currentTick);
        const flushEnd = deferCurrentToEmitFrame
          ? this.confirmedRemoteTick - 1
          : this.confirmedRemoteTick;
        for (let t = prevConfirmedRemoteTick + 1; t <= flushEnd; t += 1) {
          const saved = this.unconfirmedRemoteStates.get(t);
          const savedHash =
            saved?.hashes ?? (t === this.currentTick ? this.sim.hash() : undefined);
          if (savedHash !== undefined) {
            const savedHud =
              saved !== undefined
                ? saved.hud
                : this.resolveConfirmedHud(t, savedHash, t === this.currentTick);
            this.pushConfirmedEvent(t, savedHash, savedHud);
          }
        }
      } else if (
        this.confirmedRemoteTick > prevConfirmedRemoteTick &&
        this.confirmedRemoteTick > this.lastEmittedConfirmedTick
      ) {
        this.lastEmittedConfirmedTick = this.confirmedRemoteTick;
      }
      if (this.confirmedRemoteTick >= this.currentTick) {
        this.unconfirmedRemoteStates.clear();
      } else {
        for (const tick of this.unconfirmedRemoteStates.keys()) {
          if (tick < this.confirmedRemoteTick) {
            this.unconfirmedRemoteStates.delete(tick);
          }
        }
      }
    }

    if (advanced > 0) {
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.recordSimTiming(elapsed / advanced);
      const resolvedKind: WorkerFrameKind =
        requestedKind === 'live' && advanced === 1 && !wasPreviewing ? 'live' : 'catchup';
      this.emitFrame(resolvedKind);
    } else if (isConfirmed && this.confirmedRemoteTick > prevConfirmedRemoteTick) {
      this.emitStatus();
    }
  }

  private advanceRemoteTickEntries(
    branchId: number,
    entries: readonly RemoteTickEntry<TCmd>[],
    isConfirmed = true,
  ): number {
    let advanced = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (entry.tick <= this.maxRecordedTick) continue;

      if (this.currentTick < this.maxRecordedTick) {
        const nearest = this.timeline.findNearestSnapshot(this.maxRecordedTick);
        const canStepDirectly =
          nearest === null || nearest.tick <= this.currentTick;
        if (canStepDirectly) {
          this.replayHeadlessRange(
            this.currentTick + 1,
            this.maxRecordedTick,
            false,
          );
        } else {
          this.restoreAndReplayHeadless(nearest, this.maxRecordedTick, false);
        }
        this.lastPackedWorldVersion = -1;
      }

      for (let c = 0; c < entry.commands.length; c++) {
        const cmd = entry.commands[c];
        if (cmd !== undefined && (cmd.tick >>> 0) > this.maxRecordedTick) {
          this.timeline.acceptCommand(branchId, cmd);
        }
      }

      // Catch up linearly if the remote packet skipped empty ticks.
      while (this.currentTick < entry.tick) {
        if (
          !isConfirmed &&
          this.currentTick === this.confirmedRemoteTick &&
          !this.unconfirmedRemoteStates.has(this.confirmedRemoteTick)
        ) {
          this.recordUnconfirmedRemoteState(this.confirmedRemoteTick);
        }
        const nextTick = this.currentTick + 1;
        const cmds = this.timeline.getCommandsForTick(nextTick);
        this.sim.step(nextTick, cmds);
        this.currentTick = nextTick;
        if (this.currentTick > this.maxRecordedTick) {
          this.maxRecordedTick = this.currentTick;
        }
        this.maybeSaveSnapshot(nextTick);
        if (isConfirmed) {
          this.confirmedRemoteTick = nextTick;
        } else {
          this.recordUnconfirmedRemoteState(nextTick);
        }
        advanced++;
      }
    }
    return advanced;
  }

  private recordUnconfirmedRemoteState(tick: number): void {
    if (this.unconfirmedRemoteStates.size >= 32) {
      for (const existingTick of this.unconfirmedRemoteStates.keys()) {
        if (existingTick !== this.confirmedRemoteTick) {
          this.unconfirmedRemoteStates.delete(existingTick);
          break;
        }
      }
    }
    this.unconfirmedRemoteStates.set(tick, {
      hashes: this.sim.hash(),
      snapshot: this.sim.serialize().slice(),
      hud: this.sampleCurrentHudSnapshot(),
    });
  }

  private handleRemoteBranch(
    branchId: number,
    rawTargetTick: number,
    pause?: boolean,
  ): void {
    if (!Number.isInteger(branchId) || branchId < 0 || branchId > 0xffffffff) {
      throw new RangeError(`WorkerRuntime.remoteBranch invalid branchId: ${branchId}`);
    }
    const nextBranchId = branchId >>> 0;
    if (nextBranchId <= this.timeline.branchId) {
      return;
    }

    const minTick = this.timeline.minReplayableTick;
    if (
      !Number.isInteger(rawTargetTick) ||
      rawTargetTick < minTick ||
      rawTargetTick > this.maxRecordedTick
    ) {
      throw new RangeError(
        `WorkerRuntime.remoteBranch targetTick (${rawTargetTick}) outside replayable range [${minTick}, ${this.maxRecordedTick}]`,
      );
    }

    this.executeBranchRewind(rawTargetTick, nextBranchId, pause);
  }

  private handleSeek(rawTargetTick: number, pause: boolean): void {
    if (this.clockMode === 'rollback') {
      throw new Error(
        'WorkerRuntime cannot execute local "seek" while clockMode is "rollback"',
      );
    }
    const targetTick = this.clampTick(rawTargetTick);
    const t0 = this.scheduler.now();

    let ticksReplayed = 0;
    if (targetTick !== this.currentTick) {
      const nearest = this.timeline.findNearestSnapshot(targetTick);
      const canAdvanceFromCurrent =
        targetTick > this.currentTick &&
        (nearest === null || nearest.tick <= this.currentTick);

      if (canAdvanceFromCurrent) {
        ticksReplayed = this.replayHeadlessRange(this.currentTick + 1, targetTick, false);
      } else {
        ticksReplayed = this.restoreAndReplayHeadless(nearest, targetTick, false);
      }
    }

    this.lastSeekTicks = ticksReplayed;
    this.lastSeekMs = Math.max(0, this.scheduler.now() - t0);
    this.lastStepBudgetWarnTick = -1;
    if (pause) {
      this.paused = true;
    }
    this.syncLocalLoop();
    this.lastPackedWorldVersion = -1;
    this.emitFrame('seek');
  }

  private handleBranch(rawTargetTick: number, pause: boolean): void {
    this.assertLocalClockForMutation('branch');
    const targetTick = this.clampTick(rawTargetTick);
    this.executeBranchRewind(targetTick, undefined, pause);
  }

  private executeBranchRewind(
    targetTick: number,
    explicitBranchId: number | undefined,
    pause: boolean | undefined,
  ): void {
    const t0 = this.scheduler.now();
    const plan =
      explicitBranchId !== undefined
        ? this.timeline.branchAt(targetTick, explicitBranchId)
        : this.timeline.branchAt(targetTick);
    const ticksReplayed = this.restoreAndReplayHeadless(
      plan.baseSnapshot,
      plan.replayToTick,
      true,
    );
    this.sim.setBranchId?.(plan.branchId);

    this.maxRecordedTick = targetTick;
    this.confirmedRemoteTick = targetTick;
    this.unconfirmedRemoteStates.clear();
    this.lastSeekTicks = ticksReplayed;
    this.lastSeekMs = Math.max(0, this.scheduler.now() - t0);
    this.lastStepBudgetWarnTick = -1;
    if (this.rollbackDriver !== null) {
      this.rollbackDriver.resetOnBranch(targetTick, this.sim, this.sim.hash());
    }
    this.pendingConfirmedEvents.length = 0;
    this.speculativeHudRing.fill(null);
    this.lastEmittedConfirmedTick = targetTick;
    if (pause !== undefined) {
      this.paused = pause;
    }
    this.syncLocalLoop();
    this.lastPackedWorldVersion = -1;
    this.emitFrame('seek');
  }

  private handleExportState(
    sessionId: number,
    requestId: number,
    includeCommands: boolean,
    targetTick?: number,
  ): void {
    if ((sessionId >>> 0) !== this.sessionId) {
      return;
    }
    if (!Number.isInteger(requestId) || requestId < 0) {
      throw new RangeError(`WorkerRuntime.exportState invalid requestId: ${requestId}`);
    }
    if (!this.initialized) {
      throw new Error('WorkerRuntime session is not initialized');
    }

    if (targetTick !== undefined) {
      const confirmedUpper =
        this.clockMode === 'rollback' && this.rollbackDriver !== null
          ? this.rollbackDriver.getConfirmedTick()
          : this.clockMode === 'remote'
            ? this.confirmedRemoteTick
            : this.currentTick;
      if (
        Number.isInteger(targetTick) &&
        targetTick >= this.timeline.minReplayableTick &&
        targetTick <= confirmedUpper
      ) {
        const uTarget = targetTick >>> 0;
        const postHistorical = (
          snapshot: Uint8Array,
          hashes: ReturnType<
            SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']
          >,
        ): void => {
          const owned =
            snapshot.byteOffset === 0 &&
            snapshot.byteLength === snapshot.buffer.byteLength
              ? snapshot
              : snapshot.slice();
          this.transport.postMessage(
            {
              type: 'exportedState',
              sessionId: this.sessionId,
              requestId,
              tick: uTarget,
              branchId: this.timeline.branchId,
              minReplayableTick: this.timeline.minReplayableTick,
              maxRecordedTick: this.maxRecordedTick,
              hashes,
              snapshot: owned,
              ...(includeCommands
                ? {
                    commands: this.timeline
                      .getAllCommands()
                      .filter((c) => (c.tick >>> 0) <= uTarget),
                  }
                : {}),
            },
            owned.buffer instanceof ArrayBuffer ? [owned.buffer] : undefined,
          );
        };

        if (this.rollbackDriver !== null) {
          const fromRing = this.rollbackDriver.exportConfirmedStateAtTick(uTarget);
          if (fromRing !== null) {
            postHistorical(fromRing.snapshot, fromRing.hashes);
            return;
          }
          if (uTarget === this.rollbackDriver.getConfirmedTick()) {
            const confirmedNow = this.rollbackDriver.exportConfirmedState(this.sim);
            postHistorical(confirmedNow.snapshot, confirmedNow.hashes);
            return;
          }
        } else if (uTarget === this.currentTick) {
          this.sim.setBranchId?.(this.timeline.branchId);
          postHistorical(this.sim.serialize().slice(), this.sim.hash());
          return;
        }

        const unconfirmedEntry = this.unconfirmedRemoteStates.get(uTarget);
        if (unconfirmedEntry !== undefined) {
          postHistorical(
            unconfirmedEntry.snapshot.slice(),
            unconfirmedEntry.hashes,
          );
          return;
        }

        const nearest = this.timeline.findNearestSnapshot(uTarget);
        if (nearest !== null) {
          if (nearest.tick === uTarget) {
            postHistorical(nearest.bytes.slice(), nearest.hashes);
            return;
          }
          const savedSimBytes = this.sim.serialize().slice();
          const savedTick = this.currentTick;
          this.sim.deserialize(nearest.bytes);
          this.sim.setBranchId?.(this.timeline.branchId);
          for (let t = nearest.tick + 1; t <= uTarget; t += 1) {
            this.sim.step(t, this.timeline.getCommandsForTick(t));
          }
          const targetSnap = this.sim.serialize().slice();
          const targetHashes = this.sim.hash();
          this.sim.deserialize(savedSimBytes);
          this.sim.setBranchId?.(this.timeline.branchId);
          this.currentTick = savedTick;
          postHistorical(targetSnap, targetHashes);
          return;
        }
      }
    }

    if (this.clockMode === 'rollback' && this.rollbackDriver !== null) {
      const confirmed = this.rollbackDriver.exportConfirmedState(this.sim);
      this.transport.postMessage(
        {
          type: 'exportedState',
          sessionId: this.sessionId,
          requestId,
          tick: confirmed.tick,
          branchId: this.timeline.branchId,
          minReplayableTick: this.timeline.minReplayableTick,
          maxRecordedTick: this.maxRecordedTick,
          hashes: confirmed.hashes,
          snapshot: confirmed.snapshot,
          ...(includeCommands ? { commands: this.timeline.getAllCommands() } : {}),
        },
        confirmed.snapshot.buffer instanceof ArrayBuffer
          ? [confirmed.snapshot.buffer]
          : undefined,
      );
      return;
    }

    if (this.clockMode === 'remote' && this.confirmedRemoteTick !== this.currentTick) {
      const confirmedState = this.unconfirmedRemoteStates.get(
        this.confirmedRemoteTick,
      );
      if (confirmedState !== undefined) {
        const snapshotCopy = confirmedState.snapshot.slice();
        this.transport.postMessage(
          {
            type: 'exportedState',
            sessionId: this.sessionId,
            requestId,
            tick: this.confirmedRemoteTick,
            branchId: this.timeline.branchId,
            minReplayableTick: this.timeline.minReplayableTick,
            maxRecordedTick: this.confirmedRemoteTick,
            hashes: confirmedState.hashes,
            snapshot: snapshotCopy,
            ...(includeCommands
              ? {
                  commands: this.timeline
                    .getAllCommands()
                    .filter((c) => (c.tick >>> 0) <= this.confirmedRemoteTick),
                }
              : {}),
          },
          snapshotCopy.buffer instanceof ArrayBuffer
            ? [snapshotCopy.buffer]
            : undefined,
        );
        return;
      }
    }

    this.sim.setBranchId?.(this.timeline.branchId);
    const rawBytes = this.sim.serialize();
    const ownedBytes =
      rawBytes.byteOffset === 0 && rawBytes.byteLength === rawBytes.buffer.byteLength
        ? rawBytes
        : rawBytes.slice();
    const hashes = this.sim.hash();

    this.transport.postMessage(
      {
        type: 'exportedState',
        sessionId: this.sessionId,
        requestId,
        tick: this.currentTick,
        branchId: this.timeline.branchId,
        minReplayableTick: this.timeline.minReplayableTick,
        maxRecordedTick: this.maxRecordedTick,
        hashes,
        snapshot: ownedBytes,
        ...(includeCommands ? { commands: this.timeline.getAllCommands() } : {}),
      },
      ownedBytes.buffer instanceof ArrayBuffer ? [ownedBytes.buffer] : undefined,
    );
  }

  private handleQuery(
    sessionId: number,
    requestId: number,
    request: TQueryReq,
  ): void {
    if ((sessionId >>> 0) !== this.sessionId) {
      return;
    }
    if (!Number.isInteger(requestId) || requestId < 0) {
      throw new RangeError(`WorkerRuntime.query invalid requestId: ${requestId}`);
    }
    if (!this.initialized) {
      this.transport.postMessage({
        type: 'queryError',
        sessionId: this.sessionId,
        requestId,
        message: 'WorkerRuntime session is not initialized',
      });
      return;
    }
    const queryFn = this.sim.query;
    if (queryFn === undefined) {
      this.transport.postMessage({
        type: 'queryError',
        sessionId: this.sessionId,
        requestId,
        message: 'SimModule does not implement query()',
      });
      return;
    }
    try {
      const result = queryFn.call(this.sim, request);
      this.transport.postMessage({
        type: 'queryResult',
        sessionId: this.sessionId,
        requestId,
        result,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.transport.postMessage({
        type: 'queryError',
        sessionId: this.sessionId,
        requestId,
        message: msg,
      });
    }
  }

  private handleRecycle(sessionId: number, buf: ArrayBuffer): void {
    if (!this.initialized || (sessionId >>> 0) !== this.sessionId) {
      return;
    }
    if (this.unitBufferBytes === 0 || buf.byteLength !== this.unitBufferBytes) {
      return;
    }
    if (this.freeBuffers.length < this.bufferPoolSize) {
      this.freeBuffers.push(buf);
    }
    if (this.pendingFrameFlush) {
      this.emitFrame(this.pendingFrameKind);
    }
  }

  private restoreAndReplayHeadless(
    baseSnapshot: ReturnType<Timeline<TCmd>['findNearestSnapshot']>,
    targetTick: number,
    saveMissingSnapshots: boolean,
  ): number {
    if (baseSnapshot !== null) {
      this.sim.deserialize(baseSnapshot.bytes);
      this.sim.setBranchId?.(this.timeline.branchId);
      this.currentTick = baseSnapshot.tick;
      return this.replayHeadlessRange(
        baseSnapshot.tick + 1,
        targetTick,
        saveMissingSnapshots,
      );
    }

    if (this.timeline.minReplayableTick > 0) {
      throw new Error(
        `WorkerRuntime missing floor snapshot at minReplayableTick=${this.timeline.minReplayableTick}`,
      );
    }
    if (this.config === null) {
      throw new Error('WorkerRuntime missing config for genesis restore');
    }
    this.sim.init(this.seed, this.config);
    this.sim.setBranchId?.(this.timeline.branchId);
    this.currentTick = 0;
    return this.replayHeadlessRange(1, targetTick, saveMissingSnapshots);
  }

  private replayHeadlessRange(
    fromTick: number,
    toTick: number,
    saveMissingSnapshots: boolean,
  ): number {
    let count = 0;
    for (let t = fromTick; t <= toTick; t++) {
      const cmds = this.timeline.getCommandsForTick(t);
      this.sim.step(t, cmds);
      this.currentTick = t;
      if (saveMissingSnapshots) {
        this.maybeSaveSnapshot(t);
      }
      count++;
    }
    return count;
  }

  private advanceSingleTick(): void {
    const nextTick = this.currentTick + 1;
    const cmds = this.timeline.getCommandsForTick(nextTick);
    const t0 = this.scheduler.now();
    this.sim.step(nextTick, cmds);
    const elapsed = Math.max(0, this.scheduler.now() - t0);
    this.currentTick = nextTick;
    if (this.currentTick > this.maxRecordedTick) {
      this.maxRecordedTick = this.currentTick;
    }
    if (this.rollbackDriver !== null) {
      const hashes = this.sim.hash();
      const ranSyncTest = this.rollbackDriver.recordAndVerifyLocalTick(
        this.sim,
        nextTick,
        hashes,
        this.timeline,
        () => this.scheduler.now(),
      );
      if (ranSyncTest) {
        this.lastPackedWorldVersion = -1;
        this.lastPackedTerrainVersion = -1;
      }
      if (nextTick > 0 && nextTick % this.snapshotIntervalTicks === 0) {
        const snap = this.sim.serialize();
        this.timeline.saveSnapshot(nextTick, snap, hashes);
        if (this.budgetAdvisorActive) {
          this.checkSnapshotSizeBudget(snap.byteLength, nextTick);
        }
      }
    } else {
      this.maybeSaveSnapshot(nextTick);
    }
    this.recordSimTiming(elapsed);
  }

  private stepRollbackSpeculativeTick(): boolean {
    if (this.rollbackDriver === null) {
      return false;
    }
    const t0 = this.scheduler.now();
    const stepped = this.rollbackDriver.stepSpeculativeTick(
      this.sim,
      this.timeline,
      () => this.scheduler.now(),
    );
    if (!stepped) {
      return false;
    }
    const elapsed = Math.max(0, this.scheduler.now() - t0);
    this.currentTick = this.rollbackDriver.getPredictedTick();
    if (this.rollbackDriver.isSyncTestEnabled()) {
      this.lastPackedWorldVersion = -1;
      this.lastPackedTerrainVersion = -1;
    }
    this.recordSimTiming(elapsed);
    if (this.budgetAdvisorActive) {
      this.checkSnapshotSizeBudget(
        this.rollbackDriver.getLastSnapshotBytes(),
        this.currentTick,
      );
    }
    return true;
  }

  private isSelfTimedClockMode(): boolean {
    return this.clockMode === 'local' || this.clockMode === 'rollback';
  }

  private maybeSaveSnapshot(tick: number): void {
    if (tick > 0 && tick % this.snapshotIntervalTicks === 0) {
      const snap = this.sim.serialize();
      this.timeline.saveSnapshot(tick, snap, this.sim.hash());
      if (this.budgetAdvisorActive) {
        this.checkSnapshotSizeBudget(snap.byteLength, tick);
      }
    }
  }

  private recordSimTiming(elapsedMs: number): void {
    this.lastSimMs = elapsedMs;
    this.simEmaMs =
      this.simEmaMs === 0 ? elapsedMs : this.simEmaMs * 0.85 + elapsedMs * 0.15;
    if (this.budgetAdvisorActive) {
      this.checkStepBudget(elapsedMs);
    }
  }

  private configureBudgetAdvisor(
    hostConfig: DevBudgetAdvisorConfig | true | undefined,
  ): void {
    this.hostBudgetAdvisorActive = hostConfig !== undefined;
    this.budgetAdvisorActive =
      this.hostBudgetAdvisorActive || this.onBudgetWarning !== undefined;
    this.lastStepBudgetWarnTick = -1;
    this.warnedMissingSerializeInto = false;
    this.lastWarnedSnapshotBytes = 0;
    if (!this.budgetAdvisorActive) {
      return;
    }
    const merged: DevBudgetAdvisorConfig = {
      ...(this.runtimeBudgetAdvisorConfig ?? {}),
      ...(hostConfig !== undefined && hostConfig !== true ? hostConfig : {}),
    };
    const rawRatio = merged.stepBudgetRatio;
    this.budgetStepRatio =
      rawRatio !== undefined && Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 1
        ? rawRatio
        : DEFAULT_BUDGET_STEP_RATIO;
    const rawMaxBytes = merged.maxSnapshotBytes;
    this.budgetMaxSnapshotBytes =
      rawMaxBytes !== undefined && Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1
        ? Math.trunc(rawMaxBytes)
        : DEFAULT_BUDGET_SNAPSHOT_BYTES;
    const rawCooldown = merged.stepWarningCooldownTicks;
    this.budgetStepCooldownTicks =
      rawCooldown !== undefined && Number.isFinite(rawCooldown) && rawCooldown >= 0
        ? Math.trunc(rawCooldown)
        : this.tickHz;
  }

  private emitBudgetWarning(warning: DevBudgetWarning): void {
    if (this.hostBudgetAdvisorActive) {
      this.transport.postMessage({
        type: 'budgetWarning',
        sessionId: this.sessionId,
        warning,
      });
    }
    this.onBudgetWarning?.(warning);
  }

  private checkSessionBudgetOnInit(initialSnapshotBytes: number): void {
    if (!this.budgetAdvisorActive) {
      return;
    }
    if (!this.warnedMissingSerializeInto && this.sim.serializeInto === undefined) {
      this.warnedMissingSerializeInto = true;
      this.emitBudgetWarning({
        code: 'missing_serialize_into',
        severity: 'warn',
        message:
          'SimModule does not implement serializeInto(); rollback and timeline snapshots will allocate per tick.',
        measured: 0,
        threshold: 1,
        tick: this.currentTick,
      });
    }
    const declaredMax = this.sim.getMaxSnapshotByteLength?.();
    const observedBytes =
      declaredMax !== undefined && Number.isFinite(declaredMax)
        ? Math.max(initialSnapshotBytes, Math.trunc(declaredMax))
        : initialSnapshotBytes;
    this.checkSnapshotSizeBudget(observedBytes, this.currentTick);
  }

  private checkSnapshotSizeBudget(byteLength: number, tick: number): void {
    if (byteLength <= this.budgetMaxSnapshotBytes) {
      return;
    }
    if (
      this.lastWarnedSnapshotBytes > 0 &&
      byteLength < Math.ceil(this.lastWarnedSnapshotBytes * 1.25)
    ) {
      return;
    }
    this.lastWarnedSnapshotBytes = byteLength;
    this.emitBudgetWarning({
      code: 'snapshot_oversized',
      severity: 'warn',
      message: `Snapshot size ${byteLength} B exceeds ${this.budgetMaxSnapshotBytes} B budget; consider compacting SoA state or enabling compression.`,
      measured: byteLength,
      threshold: this.budgetMaxSnapshotBytes,
      tick,
    });
  }

  private checkStepBudget(elapsedMs: number): void {
    const tickPeriodMs = 1000 / this.tickHz;
    const thresholdMs = tickPeriodMs * this.budgetStepRatio;
    if (elapsedMs <= thresholdMs) {
      return;
    }
    if (
      this.lastStepBudgetWarnTick >= 0 &&
      this.currentTick >= this.lastStepBudgetWarnTick &&
      this.currentTick - this.lastStepBudgetWarnTick < this.budgetStepCooldownTicks
    ) {
      return;
    }
    this.lastStepBudgetWarnTick = this.currentTick;
    this.emitBudgetWarning({
      code: 'step_budget_exceeded',
      severity: 'warn',
      message: `Sim step took ${elapsedMs.toFixed(2)} ms (> ${Math.round(this.budgetStepRatio * 100)}% of ${tickPeriodMs.toFixed(1)} ms tick budget at ${this.tickHz} Hz).`,
      measured: elapsedMs,
      threshold: thresholdMs,
      tick: this.currentTick,
    });
  }

  private syncLocalLoop(): void {
    this.clearTimer();
    if (
      !this.initialized ||
      this.disposed ||
      this.paused ||
      !this.isSelfTimedClockMode()
    ) {
      return;
    }
    const effectiveTickMs = 1000 / (this.tickHz * this.clockRateMultiplier);
    this.loopAnchorMs = this.scheduler.now();
    this.loopStepCount = 1;
    this.nextTickDeadlineMs = this.loopAnchorMs + effectiveTickMs;
    this.scheduleNextPump(effectiveTickMs);
  }

  private scheduleNextPump(delayMs: number): void {
    this.clearTimer();
    const clampedDelay = delayMs > 0 ? Math.ceil(delayMs) : 0;
    this.timerHandle = this.scheduler.setTimeout(() => {
      this.timerHandle = null;
      this.pumpLocalLoop();
    }, clampedDelay);
  }

  private pumpLocalLoop(): void {
    if (
      !this.initialized ||
      this.disposed ||
      this.paused ||
      !this.isSelfTimedClockMode()
    ) {
      return;
    }

    const now = this.scheduler.now();
    const effectiveHz = this.tickHz * this.clockRateMultiplier;
    const effectiveTickMs = 1000 / effectiveHz;
    let steps = 0;

    try {
      while (now >= this.nextTickDeadlineMs && steps < this.maxStepsPerPump) {
        if (this.clockMode === 'rollback') {
          const stepped = this.stepRollbackSpeculativeTick();
          if (!stepped) {
            // Rollback window is full: hold speculative clock until authoritative confirmation arrives.
            this.loopAnchorMs = now;
            this.loopStepCount = 1;
            this.nextTickDeadlineMs = now + effectiveTickMs;
            break;
          }
        } else {
          this.advanceSingleTick();
        }
        this.loopStepCount++;
        this.nextTickDeadlineMs =
          this.loopAnchorMs + (this.loopStepCount * 1000) / effectiveHz;
        steps++;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const syncTestRepro =
        err instanceof SyncTestMismatchError
          ? (this.rollbackDriver?.getLastSyncTestReproBundle() ?? undefined)
          : undefined;
      this.transport.postMessage({
        type: 'error',
        sessionId: this.sessionId,
        message: msg,
        ...(syncTestRepro !== undefined ? { syncTestRepro } : {}),
      });
      this.paused = true;
      this.clearTimer();
      return;
    }

    // Clamp drift if the host woke from a long sleep/suspension.
    const afterNow = this.scheduler.now();
    if (afterNow - this.nextTickDeadlineMs > effectiveTickMs * this.maxStepsPerPump) {
      this.loopAnchorMs = afterNow;
      this.loopStepCount = 1;
      this.nextTickDeadlineMs = afterNow + effectiveTickMs;
    }

    if (steps > 0) {
      this.emitFrame('live');
    }

    if (
      !this.disposed &&
      !this.paused &&
      this.isSelfTimedClockMode() &&
      this.timerHandle === null
    ) {
      const nextDelay = Math.max(0, this.nextTickDeadlineMs - this.scheduler.now());
      this.scheduleNextPump(nextDelay);
    }
  }

  private clearTimer(): void {
    if (this.timerHandle !== null) {
      this.scheduler.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }

  private popFreeBuffer(): ArrayBuffer | null {
    while (this.freeBuffers.length > 0) {
      const candidate = this.freeBuffers.pop();
      if (candidate !== undefined && candidate.byteLength === this.unitBufferBytes) {
        return candidate;
      }
    }
    return null;
  }

  private emitFrame(frameKind: WorkerFrameKind): boolean {
    let unitBuf: ArrayBuffer;
    let transfer: WorkerTransferableLike[] | undefined;

    if (this.unitBufferBytes === 0) {
      // No-transfer mode: 0-byte frames skip the recycle pool so WorkerHost cannot deadlock it.
      unitBuf = new ArrayBuffer(0);
      transfer = undefined;
    } else {
      const pooled = this.popFreeBuffer();
      if (pooled === null) {
        this.droppedFrameCount = (this.droppedFrameCount + 1) >>> 0;
        this.pendingFrameFlush = true;
        this.pendingFrameKind = frameKind;
        if (
          this.clockMode !== 'rollback' &&
          frameKind === 'live' &&
          this.currentTick > this.lastEmittedConfirmedTick &&
          (this.clockMode !== 'remote' || this.currentTick <= this.confirmedRemoteTick)
        ) {
          const dropHashes = this.sim.hash();
          const cachedHud = this.lookupCachedHud(this.currentTick, dropHashes);
          this.pushConfirmedEvent(
            this.currentTick,
            dropHashes,
            cachedHud.found ? cachedHud.hud : undefined,
          );
        }
        this.emitStatus();
        return false;
      }
      unitBuf = pooled;
      transfer = [unitBuf];
    }

    this.pendingFrameFlush = false;
    const packed = this.sim.packRenderFrame(
      unitBuf,
      this.lastPackedWorldVersion,
      this.lastPackedTerrainVersion,
    );
    this.lastPackedWorldVersion = packed.worldVersion;
    if (packed.terrainVersion !== undefined) {
      this.lastPackedTerrainVersion = packed.terrainVersion;
    }
    this.activeUnits = packed.activeUnits;

    const activeBranch = this.timeline.branchId;
    const meta: PackedFrameMeta<TWorldDelta, THud> =
      packed.branchId === activeBranch
        ? packed
        : { ...packed, branchId: activeBranch };

    const uFrameTick = meta.tick >>> 0;
    this.speculativeHudRing[uFrameTick % 64] = {
      branchId: activeBranch,
      tick: uFrameTick,
      rootHash: meta.hashes.root >>> 0,
      hud: meta.hud,
    };

    if (
      this.clockMode !== 'rollback' &&
      frameKind === 'live' &&
      meta.tick > this.lastEmittedConfirmedTick &&
      (this.clockMode !== 'remote' || meta.tick <= this.confirmedRemoteTick)
    ) {
      this.pushConfirmedEvent(meta.tick, meta.hashes, meta.hud);
    }

    const confirmedEvents = this.drainPendingConfirmedEvents();

    const message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes> = {
      type: 'frame',
      sessionId: this.sessionId,
      meta,
      unitBuf,
      telemetry: this.getTelemetry(),
      frameKind,
      ...(confirmedEvents !== undefined ? { confirmedEvents } : {}),
    };
    if (transfer !== undefined) {
      this.transport.postMessage(message, transfer);
    } else {
      this.transport.postMessage(message);
    }
    return true;
  }

  private emitStatus(): void {
    const confirmedEvents = this.drainPendingConfirmedEvents();
    this.transport.postMessage({
      type: 'status',
      sessionId: this.sessionId,
      telemetry: this.getTelemetry(),
      ...(confirmedEvents !== undefined ? { confirmedEvents } : {}),
    });
  }

  private pushConfirmedEvent(
    tick: number,
    hashes: ReturnType<SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>['hash']>,
    hud?: THud,
  ): void {
    const uTick = tick >>> 0;
    if (uTick <= this.lastEmittedConfirmedTick) {
      return;
    }
    this.lastEmittedConfirmedTick = uTick;
    if (this.pendingConfirmedEvents.length >= this.maxConfirmedEventsPerFlush) {
      this.pendingConfirmedEvents.shift();
    }
    this.pendingConfirmedEvents.push({
      sessionId: this.sessionId,
      branchId: this.timeline.branchId,
      tick: uTick,
      hashes,
      ...(hud !== undefined ? { hud } : {}),
    });
  }

  private drainPendingConfirmedEvents(): readonly ConfirmedTickEvent<THud>[] | undefined {
    if (this.pendingConfirmedEvents.length === 0) {
      return undefined;
    }
    const batch = this.pendingConfirmedEvents.slice();
    this.pendingConfirmedEvents.length = 0;
    return batch;
  }

  private clampTick(tick: number): number {
    const minTick = this.timeline.minReplayableTick;
    if (!Number.isFinite(tick)) {
      return minTick;
    }
    const floored = Math.floor(tick);
    if (floored <= minTick) {
      return minTick;
    }
    return floored > this.maxRecordedTick ? this.maxRecordedTick : floored;
  }
}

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
