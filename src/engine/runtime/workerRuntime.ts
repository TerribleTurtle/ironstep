import { Timeline } from '../sim/timeline.ts';
import {
  SIM_TICK_MS,
  UNIT_STRIDE_BYTES,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  PackedFrameMeta,
  SimModule,
  SubsystemHashes,
} from '../sim/types.ts';

export const DEFAULT_BUFFER_POOL_SIZE = 3 as const;
export const DEFAULT_SNAPSHOT_INTERVAL_TICKS = 40 as const;
export const DEFAULT_MAX_SNAPSHOTS = 128 as const;
export const DEFAULT_MAX_STEPS_PER_PUMP = 4 as const;

export interface WorkerTelemetry {
  readonly sessionId: number;
  readonly tick: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly branchId: number;
  readonly paused: boolean;
  readonly clockMode: ClockMode;
  readonly activeUnits: number;
  readonly simMs: number;
  readonly simEmaMs: number;
  readonly snapshotCount: number;
  readonly freeBufferCount: number;
  readonly droppedFrameCount: number;
  readonly lastSeekTicks: number;
  readonly lastSeekMs: number;
}

export interface RemoteTickEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface ExportedWorkerState<TCmd extends BaseSimCommand = BaseSimCommand> {
  readonly sessionId: number;
  readonly requestId: number;
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly hashes: SubsystemHashes;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly TCmd[];
}

export type HostToWorkerMessage<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> =
  | {
      readonly type: 'init';
      readonly sessionId: number;
      readonly seed: number;
      readonly config: TConfig;
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
    }
  | {
      readonly type: 'loadSnapshot';
      readonly sessionId: number;
      readonly seed: number;
      readonly config: TConfig;
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly RemoteTickEntry<TCmd>[];
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
    }
  | {
      readonly type: 'enqueue';
      readonly sessionId: number;
      readonly branchId?: number;
      readonly command: TCmd;
    }
  | {
      readonly type: 'enqueueBatch';
      readonly sessionId: number;
      readonly branchId?: number;
      readonly commands: readonly TCmd[];
    }
  | {
      readonly type: 'setPaused';
      readonly sessionId: number;
      readonly paused: boolean;
    }
  | {
      readonly type: 'stepOnce';
      readonly sessionId: number;
    }
  | {
      readonly type: 'setClockMode';
      readonly sessionId: number;
      readonly clockMode: ClockMode;
    }
  | {
      readonly type: 'remoteTick';
      readonly sessionId: number;
      readonly branchId: number;
      readonly tick: number;
      readonly commands: readonly TCmd[];
    }
  | {
      readonly type: 'remoteCatchup';
      readonly sessionId: number;
      readonly branchId: number;
      readonly ticks: readonly RemoteTickEntry<TCmd>[];
    }
  | {
      readonly type: 'remoteBranch';
      readonly sessionId: number;
      readonly branchId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'seek';
      readonly sessionId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'branch';
      readonly sessionId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'exportState';
      readonly sessionId: number;
      readonly requestId: number;
      readonly includeCommands?: boolean;
    }
  | {
      readonly type: 'recycle';
      readonly sessionId: number;
      readonly buf: ArrayBuffer;
    }
  | {
      readonly type: 'dispose';
    };

export type WorkerToHostMessage<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
> =
  | {
      readonly type: 'frame';
      readonly sessionId: number;
      readonly meta: PackedFrameMeta<TWorldDelta, THud>;
      readonly unitBuf: ArrayBuffer;
      readonly telemetry: WorkerTelemetry;
    }
  | {
      readonly type: 'status';
      readonly sessionId: number;
      readonly telemetry: WorkerTelemetry;
    }
  | ({
      readonly type: 'exportedState';
    } & ExportedWorkerState<TCmd>)
  | {
      readonly type: 'error';
      readonly sessionId: number;
      readonly message: string;
    };

export interface WorkerTransport<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
> {
  postMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd>,
    transfer?: Transferable[],
  ): void;
}

export interface RuntimeTimerHandle {
  readonly id: number;
}

export interface RuntimeScheduler {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle;
  clearTimeout(handle: RuntimeTimerHandle): void;
}

export interface WorkerRuntimeOptions {
  readonly bufferPoolSize?: number;
  readonly snapshotIntervalTicks?: number;
  readonly maxSnapshots?: number;
  readonly maxStepsPerPump?: number;
  readonly scheduler?: RuntimeScheduler;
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
> {
  private readonly sim: SimModule<TConfig, TCmd, TWorldDelta, THud>;
  private readonly transport: WorkerTransport<TWorldDelta, THud, TCmd>;
  private readonly scheduler: RuntimeScheduler;
  private readonly bufferPoolSize: number;
  private readonly snapshotIntervalTicks: number;
  private readonly maxStepsPerPump: number;
  private readonly timeline: Timeline<TCmd>;

  private sessionId = 0;
  private initialized = false;
  private disposed = false;
  private seed = 0;
  private config: TConfig | null = null;

  private clockMode: ClockMode = 'local';
  private paused = false;
  private currentTick = 0;
  private maxRecordedTick = 0;
  private activeUnits = 0;
  private nextLocalSeq = 0;

  private unitBufferBytes: number = UNIT_STRIDE_BYTES;
  private freeBuffers: ArrayBuffer[] = [];
  private lastPackedWorldVersion = -1;
  private lastPackedTerrainVersion = -1;
  private pendingFrameFlush = false;

  private timerHandle: RuntimeTimerHandle | null = null;
  private nextTickDeadlineMs = 0;

  private lastSimMs = 0;
  private simEmaMs = 0;
  private droppedFrameCount = 0;
  private lastSeekTicks = 0;
  private lastSeekMs = 0;

  public constructor(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud>,
    transport: WorkerTransport<TWorldDelta, THud, TCmd>,
    options: WorkerRuntimeOptions = {},
  ) {
    const bufferPoolSize = options.bufferPoolSize ?? DEFAULT_BUFFER_POOL_SIZE;
    const snapshotIntervalTicks =
      options.snapshotIntervalTicks ?? DEFAULT_SNAPSHOT_INTERVAL_TICKS;
    const maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    const maxStepsPerPump = options.maxStepsPerPump ?? DEFAULT_MAX_STEPS_PER_PUMP;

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

    this.sim = sim;
    this.transport = transport;
    this.scheduler = options.scheduler ?? createDefaultScheduler();
    this.bufferPoolSize = bufferPoolSize;
    this.snapshotIntervalTicks = snapshotIntervalTicks;
    this.maxStepsPerPump = maxStepsPerPump;
    this.timeline = new Timeline<TCmd>({ maxSnapshots });
  }

  public getTelemetry(): WorkerTelemetry {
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
    };
  }

  public handleMessage(message: HostToWorkerMessage<TConfig, TCmd>): void {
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

        case 'setClockMode':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleSetClockMode(message.clockMode);
          return;

        case 'remoteTick':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteTicks(message.branchId, [
            { tick: message.tick, commands: message.commands },
          ]);
          return;

        case 'remoteCatchup':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteTicks(message.branchId, message.ticks);
          return;

        case 'remoteBranch':
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleRemoteBranch(message.branchId, message.targetTick, message.pause);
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
          if (!this.isActiveSession(message.sessionId)) return;
          this.handleExportState(message.requestId, message.includeCommands ?? false);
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
      this.transport.postMessage({
        type: 'error',
        sessionId: this.sessionId,
        message: msg,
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
    this.initialized = false;
  }

  private isActiveSession(sessionId: number): boolean {
    return this.initialized && (sessionId >>> 0) === this.sessionId;
  }

  private handleInit(
    sessionId: number,
    seed: number,
    config: TConfig,
    clockMode: ClockMode,
    paused: boolean,
  ): void {
    this.clearTimer();
    this.sessionId = sessionId >>> 0;
    this.seed = seed >>> 0;
    this.config = { ...config };
    this.clockMode = clockMode;
    this.paused = paused;

    this.currentTick = 0;
    this.maxRecordedTick = 0;
    this.activeUnits = 0;
    this.nextLocalSeq = 0;
    this.lastSimMs = 0;
    this.simEmaMs = 0;
    this.droppedFrameCount = 0;
    this.lastSeekTicks = 0;
    this.lastSeekMs = 0;
    this.lastPackedWorldVersion = -1;
    this.lastPackedTerrainVersion = -1;
    this.pendingFrameFlush = false;

    this.timeline.clear(0);
    this.sim.init(this.seed, this.config);
    this.sim.setBranchId?.(0);
    this.timeline.saveSnapshot(0, this.sim.serialize(), this.sim.hash());

    this.allocateBufferPool(config.maxUnits);

    this.initialized = true;
    this.emitFrame();
    this.syncLocalLoop();
  }

  private handleLoadSnapshot(
    message: Extract<HostToWorkerMessage<TConfig, TCmd>, { readonly type: 'loadSnapshot' }>,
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

    this.sim.setBranchId?.(nextBranchId);
    this.seed = message.seed >>> 0;
    this.config = { ...message.config };
    this.clockMode = message.clockMode ?? 'remote';
    this.paused = message.paused ?? false;

    this.currentTick = snapshotTick;
    this.maxRecordedTick = snapshotTick;
    this.activeUnits = 0;
    this.nextLocalSeq = 0;
    this.lastSimMs = 0;
    this.simEmaMs = 0;
    this.droppedFrameCount = 0;
    this.lastSeekTicks = 0;
    this.lastSeekMs = 0;
    this.lastPackedWorldVersion = -1;
    this.lastPackedTerrainVersion = -1;
    this.pendingFrameFlush = false;

    this.timeline.hydrateFromSnapshot(
      snapshotTick,
      message.snapshot,
      hashes,
      nextBranchId,
    );
    this.allocateBufferPool(message.config.maxUnits);

    const catchupTicks = message.catchupTicks;
    if (catchupTicks !== undefined && catchupTicks.length > 0) {
      const t0 = this.scheduler.now();
      const advanced = this.advanceRemoteTickEntries(nextBranchId, catchupTicks);
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.lastSeekTicks = advanced;
      this.lastSeekMs = elapsed;
      if (advanced > 0) {
        this.recordSimTiming(elapsed / advanced);
      }
    }

    this.initialized = true;
    this.emitFrame();
    this.syncLocalLoop();
  }

  private allocateBufferPool(maxUnits: number): void {
    const requiredBytes = Math.max(
      UNIT_STRIDE_BYTES,
      Math.max(1, maxUnits) * UNIT_STRIDE_BYTES,
    );
    this.unitBufferBytes = requiredBytes;
    this.freeBuffers = [];
    for (let i = 0; i < this.bufferPoolSize; i++) {
      this.freeBuffers.push(new ArrayBuffer(requiredBytes));
    }
  }

  private assertLocalClockForMutation(action: string): void {
    if (this.clockMode === 'remote') {
      throw new Error(
        `WorkerRuntime cannot execute local "${action}" while clockMode is "remote"`,
      );
    }
  }

  private handleEnqueue(command: TCmd, packetBranchId?: number): void {
    this.assertLocalClockForMutation('enqueue');
    if (
      packetBranchId !== undefined &&
      !this.timeline.isCurrentBranch(packetBranchId)
    ) {
      return;
    }

    // Issuing a new live command while previewing an earlier tick forks the branch cleanly.
    if (this.currentTick < this.maxRecordedTick) {
      this.timeline.branchAt(this.currentTick);
      this.sim.setBranchId?.(this.timeline.branchId);
      this.maxRecordedTick = this.currentTick;
      this.lastPackedWorldVersion = -1;
    }

    this.recordLocalCommand(command);
  }

  private handleEnqueueBatch(
    commands: readonly TCmd[],
    packetBranchId?: number,
  ): void {
    this.assertLocalClockForMutation('enqueueBatch');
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

    // Validate and fork once before recording the batch so commands 2..N are not dropped
    // after branchAt() increments timeline.branchId.
    if (this.currentTick < this.maxRecordedTick) {
      this.timeline.branchAt(this.currentTick);
      this.sim.setBranchId?.(this.timeline.branchId);
      this.maxRecordedTick = this.currentTick;
      this.lastPackedWorldVersion = -1;
    }

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        this.recordLocalCommand(cmd);
      }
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
      this.emitStatus();
      return;
    }
    this.paused = paused;
    this.syncLocalLoop();
    this.emitStatus();
  }

  private handleStepOnce(): void {
    this.assertLocalClockForMutation('stepOnce');
    this.paused = true;
    this.clearTimer();
    this.advanceSingleTick();
    this.emitFrame();
  }

  private handleSetClockMode(mode: ClockMode): void {
    this.clockMode = mode;
    this.syncLocalLoop();
    this.emitStatus();
  }

  private handleRemoteTicks(
    branchId: number,
    entries: readonly RemoteTickEntry<TCmd>[],
  ): void {
    if (!this.timeline.isCurrentBranch(branchId)) {
      return;
    }
    if (entries.length === 0) {
      return;
    }

    const t0 = this.scheduler.now();
    const advanced = this.advanceRemoteTickEntries(branchId, entries);

    if (advanced > 0) {
      const elapsed = Math.max(0, this.scheduler.now() - t0);
      this.recordSimTiming(elapsed / advanced);
      this.emitFrame();
    }
  }

  private advanceRemoteTickEntries(
    branchId: number,
    entries: readonly RemoteTickEntry<TCmd>[],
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
        const nextTick = this.currentTick + 1;
        const cmds = this.timeline.getCommandsForTick(nextTick);
        this.sim.step(nextTick, cmds);
        this.currentTick = nextTick;
        if (this.currentTick > this.maxRecordedTick) {
          this.maxRecordedTick = this.currentTick;
        }
        this.maybeSaveSnapshot(nextTick);
        advanced++;
      }
    }
    return advanced;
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

    const t0 = this.scheduler.now();
    const plan = this.timeline.branchAt(rawTargetTick, nextBranchId);
    const ticksReplayed = this.restoreAndReplayHeadless(
      plan.baseSnapshot,
      plan.replayToTick,
      true,
    );
    this.sim.setBranchId?.(plan.branchId);

    this.maxRecordedTick = rawTargetTick;
    this.lastSeekTicks = ticksReplayed;
    this.lastSeekMs = Math.max(0, this.scheduler.now() - t0);
    if (pause !== undefined) {
      this.paused = pause;
    }
    this.syncLocalLoop();
    this.lastPackedWorldVersion = -1;
    this.emitFrame();
  }

  private handleSeek(rawTargetTick: number, pause: boolean): void {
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
    if (pause) {
      this.paused = true;
    }
    this.syncLocalLoop();
    this.lastPackedWorldVersion = -1;
    this.emitFrame();
  }

  private handleBranch(rawTargetTick: number, pause: boolean): void {
    this.assertLocalClockForMutation('branch');
    const targetTick = this.clampTick(rawTargetTick);
    const t0 = this.scheduler.now();

    const plan = this.timeline.branchAt(targetTick);
    const ticksReplayed = this.restoreAndReplayHeadless(
      plan.baseSnapshot,
      plan.replayToTick,
      true,
    );
    this.sim.setBranchId?.(plan.branchId);

    this.maxRecordedTick = targetTick;
    this.lastSeekTicks = ticksReplayed;
    this.lastSeekMs = Math.max(0, this.scheduler.now() - t0);
    this.paused = pause;
    this.syncLocalLoop();
    this.lastPackedWorldVersion = -1;
    this.emitFrame();
  }

  private handleExportState(requestId: number, includeCommands: boolean): void {
    if (!Number.isInteger(requestId) || requestId < 0) {
      throw new RangeError(`WorkerRuntime.exportState invalid requestId: ${requestId}`);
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
      [ownedBytes.buffer],
    );
  }

  private handleRecycle(sessionId: number, buf: ArrayBuffer): void {
    if (!this.initialized || (sessionId >>> 0) !== this.sessionId) {
      return;
    }
    if (buf.byteLength !== this.unitBufferBytes) {
      return;
    }
    if (this.freeBuffers.length < this.bufferPoolSize) {
      this.freeBuffers.push(buf);
    }
    if (this.pendingFrameFlush) {
      this.emitFrame();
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
    this.maybeSaveSnapshot(nextTick);
    this.recordSimTiming(elapsed);
  }

  private maybeSaveSnapshot(tick: number): void {
    if (tick > 0 && tick % this.snapshotIntervalTicks === 0) {
      this.timeline.saveSnapshot(tick, this.sim.serialize(), this.sim.hash());
    }
  }

  private recordSimTiming(elapsedMs: number): void {
    this.lastSimMs = elapsedMs;
    this.simEmaMs =
      this.simEmaMs === 0 ? elapsedMs : this.simEmaMs * 0.85 + elapsedMs * 0.15;
  }

  private syncLocalLoop(): void {
    this.clearTimer();
    if (!this.initialized || this.disposed || this.paused || this.clockMode !== 'local') {
      return;
    }
    this.nextTickDeadlineMs = this.scheduler.now() + SIM_TICK_MS;
    this.scheduleNextPump(SIM_TICK_MS);
  }

  private scheduleNextPump(delayMs: number): void {
    const clampedDelay = delayMs > 0 ? Math.ceil(delayMs) : 0;
    this.timerHandle = this.scheduler.setTimeout(() => {
      this.timerHandle = null;
      this.pumpLocalLoop();
    }, clampedDelay);
  }

  private pumpLocalLoop(): void {
    if (!this.initialized || this.disposed || this.paused || this.clockMode !== 'local') {
      return;
    }

    const now = this.scheduler.now();
    let steps = 0;
    while (now >= this.nextTickDeadlineMs && steps < this.maxStepsPerPump) {
      this.advanceSingleTick();
      this.nextTickDeadlineMs += SIM_TICK_MS;
      steps++;
    }

    // Clamp drift if the host woke from a long sleep/suspension.
    const afterNow = this.scheduler.now();
    if (afterNow - this.nextTickDeadlineMs > SIM_TICK_MS * this.maxStepsPerPump) {
      this.nextTickDeadlineMs = afterNow + SIM_TICK_MS;
    }

    if (steps > 0) {
      this.emitFrame();
    }

    if (!this.disposed && !this.paused && this.clockMode === 'local') {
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

  private emitFrame(): boolean {
    const unitBuf = this.popFreeBuffer();
    if (unitBuf === null) {
      this.droppedFrameCount = (this.droppedFrameCount + 1) >>> 0;
      this.pendingFrameFlush = true;
      this.emitStatus();
      return false;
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

    this.transport.postMessage(
      {
        type: 'frame',
        sessionId: this.sessionId,
        meta,
        unitBuf,
        telemetry: this.getTelemetry(),
      },
      [unitBuf],
    );
    return true;
  }

  private emitStatus(): void {
    this.transport.postMessage({
      type: 'status',
      sessionId: this.sessionId,
      telemetry: this.getTelemetry(),
    });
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
> {
  postMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd>,
    transfer?: Transferable[],
  ): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<HostToWorkerMessage<TConfig, TCmd>>) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<HostToWorkerMessage<TConfig, TCmd>>) => void,
  ): void;
}

/**
 * Bootstrap a SimModule inside a Web Worker global scope.
 * Called by src/game/worker.ts so src/engine/ never imports src/game/.
 */
export function startSimWorker<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
>(
  sim: SimModule<TConfig, TCmd, TWorldDelta, THud>,
  options?: WorkerRuntimeOptions,
  scope?: DedicatedWorkerScopeLike<TConfig, TCmd, TWorldDelta, THud>,
): WorkerRuntime<TConfig, TCmd, TWorldDelta, THud> {
  const resolvedScope =
    scope ?? resolveDedicatedWorkerScope<TConfig, TCmd, TWorldDelta, THud>();
  const runtime = new WorkerRuntime(sim, resolvedScope, options);

  const onMessage = (event: MessageEvent<HostToWorkerMessage<TConfig, TCmd>>): void => {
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
>(): DedicatedWorkerScopeLike<TConfig, TCmd, TWorldDelta, THud> {
  if (
    typeof DedicatedWorkerGlobalScope !== 'undefined' &&
    globalThis instanceof DedicatedWorkerGlobalScope
  ) {
    const workerGlobal = globalThis;
    return {
      postMessage(message, transfer) {
        if (transfer !== undefined) {
          workerGlobal.postMessage(message, transfer);
        } else {
          workerGlobal.postMessage(message);
        }
      },
      addEventListener(type, listener) {
        workerGlobal.addEventListener(type, listener);
      },
      removeEventListener(type, listener) {
        workerGlobal.removeEventListener(type, listener);
      },
    };
  }
  throw new Error('startSimWorker must run inside a DedicatedWorkerGlobalScope');
}
