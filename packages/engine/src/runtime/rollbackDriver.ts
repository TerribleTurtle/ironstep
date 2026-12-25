import {
  cloneStateDigest,
  digestsEqual,
  firstDivergingDigestSlot,
} from '../sim/hash.ts';
import {
  EmptyInputPredictor,
  commandListsEqual,
  commandsEqual,
} from '../sim/inputPredictor.ts';
import type {
  CommandPayloadComparator,
  InputPredictor,
} from '../sim/inputPredictor.ts';
import { Prng } from '../sim/prng.ts';
import { sortCommandsIfNeeded } from '../sim/replayCodec.ts';
import { RollbackSnapshotRing } from '../sim/rollbackRing.ts';
import type { Timeline } from '../sim/timeline.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  RollbackConfig,
  RollbackSyncTestConfig,
  RollbackTelemetry,
  SimModule,
  StateDigest,
  SyncTestReproBundle,
} from '../sim/types.ts';
import type { PeerInputHintEntry, RemoteTickEntry } from './workerProtocol.ts';

export const DEFAULT_MAX_ROLLBACK_FRAMES = 16 as const;
export const MIN_ROLLBACK_FRAMES = 1 as const;
export const MAX_ROLLBACK_FRAMES_LIMIT = 120 as const;
export const MAX_INPUT_DELAY_TICKS = 8 as const;
export const DEFAULT_CHAOS_SYNC_TEST_SEED = 0x5a17c0de as const;
export const DEFAULT_CHAOS_MAX_FRAMES = 6 as const;

const MAX_LOCAL_JITTER_SHIFT_TICKS = 1 as const;
const MAX_TRACKED_PLAYER_SLOTS = 9 as const; // slots 0..8
const EMPTY_COMMANDS: readonly never[] = Object.freeze([]);

interface PendingLocalEntry<TCmd extends BaseSimCommand> {
  readonly command: TCmd;
  readonly originalTick: number;
  scheduledTick: number;
}

export interface RollbackReproContext<TCmd extends BaseSimCommand = BaseSimCommand> {
  readonly seed?: number;
  readonly configHex?: string;
  readonly encodeReplayCommandStream?: (commands: readonly TCmd[]) => Uint8Array;
}

export class SyncTestMismatchError<
  TCmd extends BaseSimCommand = BaseSimCommand,
> extends Error {
  public readonly bundle: SyncTestReproBundle<TCmd>;

  public constructor(message: string, bundle: SyncTestReproBundle<TCmd>) {
    super(message);
    this.name = 'SyncTestMismatchError';
    this.bundle = bundle;
  }
}

export interface RollbackDriverOptions<TCmd extends BaseSimCommand> {
  readonly config?: RollbackConfig;
  readonly inputPredictor?: InputPredictor<TCmd>;
  readonly commandComparator?: CommandPayloadComparator<TCmd>;
  /** Optional upfront per-slot byte capacity for `RollbackSnapshotRing` (avoids tick-0 reallocation). */
  readonly initialSlotByteCapacity?: number;
  /** Optional session seed recorded into emitted `SyncTestReproBundle` payloads. */
  readonly seed?: number;
  /** Optional encoded config hex string recorded into emitted `SyncTestReproBundle` payloads. */
  readonly configHex?: string;
  /** Optional command-stream encoder used to populate `replayStreamHex` on Sync-Test mismatch. */
  readonly encodeReplayCommandStream?: (commands: readonly TCmd[]) => Uint8Array;
  /** Optional callback invoked with a frozen `SyncTestReproBundle` immediately before throwing on mismatch. */
  readonly onSyncTestMismatch?: (bundle: SyncTestReproBundle<TCmd>) => void;
}

export interface AuthoritativeBatchResult {
  readonly confirmedCount: number;
  readonly didRollback: boolean;
  readonly rollbackDepth: number;
  readonly latestConfirmedTick: number;
}

export interface PeerInputHintResult {
  readonly acceptedCount: number;
  readonly didRollback: boolean;
  readonly rollbackDepth: number;
}

export interface ConfirmedTickSnapshot {
  readonly tick: number;
  readonly snapshot: Uint8Array;
  readonly hashes: StateDigest;
}

function clampInt(value: number, min: number, max: number): number {
  const truncated = Math.trunc(value);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

function normalizeRollbackFrames(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_MAX_ROLLBACK_FRAMES;
  }
  return clampInt(raw, MIN_ROLLBACK_FRAMES, MAX_ROLLBACK_FRAMES_LIMIT);
}

function normalizeInputDelay(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 0;
  }
  return clampInt(raw, 0, MAX_INPUT_DELAY_TICKS);
}

function normalizeLocalSlot(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 0;
  }
  return clampInt(raw, 0, 8);
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Modular rollback state machine owned by `WorkerRuntime`.
 * Manages the pre-allocated snapshot ring, speculative prediction, 1-for-1 FIFO
 * local-input reconciliation across ±1 tick server-stamping jitter, authoritative
 * rollback resimulation, and Fixed + Chaos Nested-Rollback Sync-Test verification.
 */
export class RollbackDriver<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  private readonly maxRollbackFrames: number;
  private readonly ringCapacity: number;
  private readonly ring: RollbackSnapshotRing;
  private readonly predictor: InputPredictor<TCmd>;
  private readonly comparator: CommandPayloadComparator<TCmd> | undefined;
  private readonly localPlayerSlot: number;
  private readonly syncTestFixedFrames: number;
  private readonly syncTestChaos: boolean;
  private readonly syncTestMaxChaosFrames: number;
  private readonly chaosSeed: number;
  private readonly chaosPrng: Prng;
  private readonly onSyncTestMismatch:
    | ((bundle: SyncTestReproBundle<TCmd>) => void)
    | undefined;

  private reproSeed: number;
  private reproConfigHex: string;
  private encodeReplayCommandStream:
    | ((commands: readonly TCmd[]) => Uint8Array)
    | undefined;
  private lastSyncTestReproBundle: SyncTestReproBundle<TCmd> | null = null;

  private inputDelayTicks: number;
  private confirmedTick = 0;
  private predictedTick = 0;

  /** Ring-indexed executed commands per speculative tick (`tick % ringCapacity`). */
  private readonly executedTicks: Int32Array;
  private readonly executedCmds: (readonly TCmd[])[];

  /** Pending local commands awaiting 1-for-1 FIFO confirmation from the server. */
  private readonly pendingLocal: PendingLocalEntry<TCmd>[] = [];

  /** Per-player remote confirmed command memory (`slots 1..8`). */
  private readonly seenRemoteSlot: Uint8Array;
  private readonly lastConfirmedBySlot: (readonly TCmd[])[];
  private readonly lastConfirmedTickBySlot: Int32Array;

  /**
   * Flat pre-allocated early remote peer-input hint ring (`slots 0..8 x ringCapacity`),
   * populated exclusively by speculative P2P hints for `confirmedTick < t <= confirmedTick + maxRollbackFrames`.
   * Never mutates `Timeline` or advances `confirmedTick`.
   */
  private readonly peerHintTicks: Int32Array;
  private readonly peerHintCmds: (readonly TCmd[])[];
  private readonly peerHintRevisions: Uint8Array;

  // Telemetry counters
  private rollbackCount = 0;
  private totalResimulatedTicks = 0;
  private lastRollbackDepth = 0;
  private maxRollbackDepth = 0;
  private mispredictionCount = 0;
  private windowClampCount = 0;
  private lastRollbackMs = 0;
  private syncTestCheckCount = 0;
  private lastSnapshotBytes = 0;

  public constructor(options: RollbackDriverOptions<TCmd> = {}) {
    const cfg = options.config;
    const syncCfg: RollbackSyncTestConfig | undefined = cfg?.syncTest;

    const rawFixed =
      syncCfg?.fixedFrames !== undefined && Number.isFinite(syncCfg.fixedFrames)
        ? clampInt(syncCfg.fixedFrames, 0, MAX_ROLLBACK_FRAMES_LIMIT)
        : 0;
    const chaos = syncCfg?.chaos === true;
    const rawMaxChaos =
      syncCfg?.maxChaosFrames !== undefined && Number.isFinite(syncCfg.maxChaosFrames)
        ? clampInt(syncCfg.maxChaosFrames, 1, MAX_ROLLBACK_FRAMES_LIMIT)
        : rawFixed > 0
          ? rawFixed
          : DEFAULT_CHAOS_MAX_FRAMES;

    const minNeededWindow = Math.max(
      normalizeRollbackFrames(cfg?.maxRollbackFrames),
      rawFixed,
      chaos ? rawMaxChaos : 0,
    );
    this.maxRollbackFrames = clampInt(
      minNeededWindow,
      MIN_ROLLBACK_FRAMES,
      MAX_ROLLBACK_FRAMES_LIMIT,
    );
    this.ringCapacity = this.maxRollbackFrames + 4;
    const initialSlotBytes =
      options.initialSlotByteCapacity !== undefined &&
      Number.isInteger(options.initialSlotByteCapacity) &&
      options.initialSlotByteCapacity > 0
        ? options.initialSlotByteCapacity
        : undefined;
    this.ring = new RollbackSnapshotRing({
      capacity: this.ringCapacity,
      ...(initialSlotBytes !== undefined
        ? { slotByteCapacity: initialSlotBytes }
        : {}),
    });
    this.predictor = options.inputPredictor ?? new EmptyInputPredictor<TCmd>();
    this.comparator = options.commandComparator;
    this.localPlayerSlot = normalizeLocalSlot(cfg?.localPlayerSlot);
    this.inputDelayTicks = normalizeInputDelay(cfg?.inputDelayTicks);
    this.syncTestFixedFrames = rawFixed;
    this.syncTestChaos = chaos;
    this.syncTestMaxChaosFrames = Math.min(rawMaxChaos, this.maxRollbackFrames);
    this.chaosSeed = (syncCfg?.seed ?? DEFAULT_CHAOS_SYNC_TEST_SEED) >>> 0;
    this.chaosPrng = new Prng(this.chaosSeed);
    this.onSyncTestMismatch = options.onSyncTestMismatch;
    this.reproSeed = options.seed !== undefined ? options.seed >>> 0 : 0;
    this.reproConfigHex = options.configHex ?? '';
    this.encodeReplayCommandStream = options.encodeReplayCommandStream;

    this.executedTicks = new Int32Array(this.ringCapacity).fill(-1);
    this.executedCmds = new Array<readonly TCmd[]>(this.ringCapacity).fill(EMPTY_COMMANDS);

    this.seenRemoteSlot = new Uint8Array(MAX_TRACKED_PLAYER_SLOTS);
    this.lastConfirmedBySlot = new Array<readonly TCmd[]>(MAX_TRACKED_PLAYER_SLOTS).fill(
      EMPTY_COMMANDS,
    );
    this.lastConfirmedTickBySlot = new Int32Array(MAX_TRACKED_PLAYER_SLOTS).fill(-1);

    const hintRingSize = MAX_TRACKED_PLAYER_SLOTS * this.ringCapacity;
    this.peerHintTicks = new Int32Array(hintRingSize).fill(-1);
    this.peerHintCmds = new Array<readonly TCmd[]>(hintRingSize).fill(EMPTY_COMMANDS);
    this.peerHintRevisions = new Uint8Array(hintRingSize);
  }

  public isSyncTestEnabled(): boolean {
    return this.syncTestFixedFrames > 0 || this.syncTestChaos;
  }

  /** Byte length of the most recent snapshot captured into the rollback ring. */
  public getLastSnapshotBytes(): number {
    return this.lastSnapshotBytes;
  }

  private saveRingSnapshot(
    tick: number,
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    hashes: StateDigest,
  ): number {
    const written = this.ring.saveFromSim(tick, sim, hashes);
    this.lastSnapshotBytes = written;
    return written;
  }

  /** Update session metadata recorded into any future `SyncTestReproBundle` on mismatch. */
  public setReproContext(context: RollbackReproContext<TCmd>): void {
    if (context.seed !== undefined) {
      this.reproSeed = context.seed >>> 0;
    }
    if (context.configHex !== undefined) {
      this.reproConfigHex = context.configHex;
    }
    if (context.encodeReplayCommandStream !== undefined) {
      this.encodeReplayCommandStream = context.encodeReplayCommandStream;
    }
  }

  /** Return the most recent `SyncTestReproBundle` emitted by a Sync-Test hash mismatch, if any. */
  public getLastSyncTestReproBundle(): SyncTestReproBundle<TCmd> | null {
    return this.lastSyncTestReproBundle;
  }

  public getConfirmedTick(): number {
    return this.confirmedTick;
  }

  public getPredictedTick(): number {
    return this.predictedTick;
  }

  public getInputDelayTicks(): number {
    return this.inputDelayTicks;
  }

  public setInputDelayTicks(delayTicks: number): void {
    this.inputDelayTicks = normalizeInputDelay(delayTicks);
  }

  public getTelemetry(): RollbackTelemetry {
    return {
      confirmedTick: this.confirmedTick,
      predictedTick: this.predictedTick,
      predictionFrames: Math.max(0, this.predictedTick - this.confirmedTick),
      inputDelayTicks: this.inputDelayTicks,
      rollbackCount: this.rollbackCount,
      totalResimulatedTicks: this.totalResimulatedTicks,
      lastRollbackDepth: this.lastRollbackDepth,
      maxRollbackDepth: this.maxRollbackDepth,
      mispredictionCount: this.mispredictionCount,
      windowClampCount: this.windowClampCount,
      lastRollbackMs: this.lastRollbackMs,
      syncTestCheckCount: this.syncTestCheckCount,
    };
  }

  /** Reset driver state and capture the authoritative baseline snapshot at `baseTick`. */
  public reset(
    baseTick: number,
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    hashes: StateDigest,
  ): void {
    const uTick = baseTick >>> 0;
    this.ring.clear();
    this.saveRingSnapshot(uTick, sim, hashes);
    this.confirmedTick = uTick;
    this.predictedTick = uTick;
    this.executedTicks.fill(-1);
    this.executedCmds.fill(EMPTY_COMMANDS);
    this.pendingLocal.length = 0;
    this.seenRemoteSlot.fill(0);
    this.lastConfirmedBySlot.fill(EMPTY_COMMANDS);
    this.lastConfirmedTickBySlot.fill(-1);
    this.clearAllPeerHints();
    this.predictor.reset?.();
    this.chaosPrng.reseed(this.chaosSeed);

    this.rollbackCount = 0;
    this.totalResimulatedTicks = 0;
    this.lastRollbackDepth = 0;
    this.maxRollbackDepth = 0;
    this.mispredictionCount = 0;
    this.windowClampCount = 0;
    this.lastRollbackMs = 0;
    this.syncTestCheckCount = 0;
    this.lastSyncTestReproBundle = null;
  }

  /**
   * Reset speculative window to `targetTick` after a server-authoritative `remoteBranch`,
   * preserving cumulative session telemetry while clearing speculative state.
   */
  public resetOnBranch(
    targetTick: number,
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    hashes: StateDigest,
  ): void {
    const uTick = targetTick >>> 0;
    this.ring.clear();
    this.saveRingSnapshot(uTick, sim, hashes);
    this.confirmedTick = uTick;
    this.predictedTick = uTick;
    this.executedTicks.fill(-1);
    this.executedCmds.fill(EMPTY_COMMANDS);
    this.pendingLocal.length = 0;
    this.seenRemoteSlot.fill(0);
    this.lastConfirmedBySlot.fill(EMPTY_COMMANDS);
    this.lastConfirmedTickBySlot.fill(-1);
    this.clearAllPeerHints();
    this.predictor.reset?.();
  }

  /** Enqueue a local player command into the speculative FIFO buffer with `inputDelayTicks`. */
  public enqueueLocalCommand(command: TCmd): number {
    const earliestTick = (this.predictedTick + 1 + this.inputDelayTicks) >>> 0;
    const scheduledTick =
      command.tick > earliestTick ? command.tick >>> 0 : earliestTick;
    let seq = 0;
    for (let i = 0; i < this.pendingLocal.length; i += 1) {
      const existing = this.pendingLocal[i];
      if (existing !== undefined && existing.scheduledTick === scheduledTick) {
        seq = (seq + 1) >>> 0;
      }
    }
    const playerId =
      this.localPlayerSlot > 0 ? this.localPlayerSlot : command.playerId >>> 0;

    const stamped: TCmd = {
      ...command,
      tick: scheduledTick,
      seq,
      playerId,
    };
    this.pendingLocal.push({
      command: stamped,
      originalTick: scheduledTick,
      scheduledTick,
    });
    return scheduledTick;
  }

  /** Advance one speculative tick if within `maxRollbackFrames`. Returns `true` if stepped. */
  public stepSpeculativeTick(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    timeline: Timeline<TCmd>,
    nowMs: () => number,
  ): boolean {
    if (this.predictedTick - this.confirmedTick >= this.maxRollbackFrames) {
      this.windowClampCount = (this.windowClampCount + 1) >>> 0;
      return false;
    }

    const nextTick = (this.predictedTick + 1) >>> 0;
    const cmds = this.buildSpeculativeCommandsForTick(nextTick);
    this.storeExecutedCommands(nextTick, cmds);

    sim.step(nextTick, cmds);
    const hashes = sim.hash();
    this.saveRingSnapshot(nextTick, sim, hashes);
    this.predictedTick = nextTick;

    if (this.isSyncTestEnabled()) {
      this.runSyncTestVerification(
        sim,
        nextTick,
        hashes,
        (t) =>
          t <= this.confirmedTick
            ? timeline.getCommandsForTick(t)
            : this.getExecutedCommandsForTick(t),
        timeline,
        nowMs,
      );
    }
    return true;
  }

  /**
   * Record a local-mode step into the ring and run Fixed/Chaos Sync-Test verification
   * when `syncTest` is enabled on a `'local'` clock session.
   */
  public recordAndVerifyLocalTick(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    tick: number,
    hashes: StateDigest,
    timeline: Timeline<TCmd>,
    nowMs: () => number,
  ): boolean {
    const uTick = tick >>> 0;
    this.saveRingSnapshot(uTick, sim, hashes);
    this.confirmedTick = uTick;
    this.predictedTick = uTick;

    if (!this.isSyncTestEnabled()) {
      return false;
    }
    return this.runSyncTestVerification(
      sim,
      uTick,
      hashes,
      (t) => timeline.getCommandsForTick(t),
      timeline,
      nowMs,
    );
  }

  /**
   * Snap speculative state back to `confirmedTick` (e.g. on server `pauseState(true)`).
   * Returns `true` if the sim was rewound from a speculative tick.
   */
  public snapToConfirmed(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
  ): boolean {
    this.pendingLocal.length = 0;
    this.clearAllPeerHints();
    if (this.predictedTick <= this.confirmedTick) {
      return false;
    }
    const restored = this.ring.restoreIntoSim(this.confirmedTick, sim);
    if (!restored) {
      throw new Error(
        `RollbackDriver missing confirmed snapshot at tick ${this.confirmedTick} for pause snap`,
      );
    }
    this.ring.invalidateAfter(this.confirmedTick);
    this.clearExecutedAfter(this.confirmedTick);
    this.predictedTick = this.confirmedTick;
    return true;
  }

  /**
   * Return an owned `.slice()` copy of confirmed state at `confirmedTick`
   * so `exportState()` never leaks speculative ticks or aliases ring slots.
   */
  public exportConfirmedState(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
  ): ConfirmedTickSnapshot {
    const ownedBytes = this.ring.copyBytes(this.confirmedTick);
    const hashes = this.ring.getHashes(this.confirmedTick);
    if (ownedBytes !== null && hashes !== null) {
      return {
        tick: this.confirmedTick,
        snapshot: ownedBytes,
        hashes,
      };
    }
    // Defensive fallback when confirmed === predicted and ring was cleared
    const raw = sim.serialize();
    const copy = raw.slice();
    return {
      tick: this.confirmedTick,
      snapshot: copy,
      hashes: sim.hash(),
    };
  }

  /**
   * Return an owned `.slice()` copy of a specific confirmed tick `<= confirmedTick`
   * if still resident in the pre-allocated rollback snapshot ring, or `null` if evicted.
   */
  public exportConfirmedStateAtTick(
    targetTick: number,
  ): ConfirmedTickSnapshot | null {
    if (!Number.isInteger(targetTick) || targetTick < 0 || targetTick > 0xffffffff) {
      return null;
    }
    const uTick = targetTick >>> 0;
    if (uTick > this.confirmedTick) {
      return null;
    }
    const ownedBytes = this.ring.copyBytes(uTick);
    const hashes = this.ring.getHashes(uTick);
    if (ownedBytes === null || hashes === null) {
      return null;
    }
    return {
      tick: uTick,
      snapshot: ownedBytes,
      hashes,
    };
  }

  /**
   * Ingest speculative early peer input hints for `confirmedTick < t <= confirmedTick + maxRollbackFrames`.
   * Never mutates `Timeline` or advances `confirmedTick`. When an arriving hint changes an
   * already-speculated tick `confirmedTick < t <= predictedTick`, immediately rolls back to `t - 1`
   * and speculatively resimulates to `predictedTick`, keeping `executedCmds` aligned for Sync-Test
   * and exact-hit WS confirmation.
   */
  public applyPeerInputHints(
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    nowMs: () => number,
  ): PeerInputHintResult {
    if (
      !Number.isInteger(senderSlot) ||
      senderSlot < 1 ||
      senderSlot >= MAX_TRACKED_PLAYER_SLOTS ||
      this.isLocalPlayerSlot(senderSlot) ||
      entries.length === 0
    ) {
      return { acceptedCount: 0, didRollback: false, rollbackDepth: 0 };
    }

    const minTick = (this.confirmedTick + 1) >>> 0;
    const maxTick = (this.confirmedTick + this.maxRollbackFrames) >>> 0;
    let acceptedCount = 0;
    let earliestSpeculativeCandidate = -1;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (!Number.isInteger(entry.tick) || entry.tick < 0 || entry.tick > 0xffffffff) {
        continue;
      }
      const uTick = entry.tick >>> 0;
      if (uTick < minTick || uTick > maxTick) {
        continue;
      }

      let normalized: readonly TCmd[];
      if (entry.commands.length === 0) {
        normalized = EMPTY_COMMANDS;
      } else {
        const filtered: TCmd[] = [];
        for (let c = 0; c < entry.commands.length; c += 1) {
          const cmd = entry.commands[c];
          if (cmd === undefined || (cmd.playerId >>> 0) !== senderSlot) {
            continue;
          }
          filtered.push(cmd.tick === uTick ? cmd : { ...cmd, tick: uTick });
        }
        normalized = filtered.length === 0 ? EMPTY_COMMANDS : sortCommandsIfNeeded(filtered);
      }

      const existing = this.getPeerHintForTick(senderSlot, uTick);
      if (
        existing !== null &&
        commandListsEqual(existing, normalized, this.comparator)
      ) {
        continue;
      }

      const prevRevisions =
        existing !== null ? this.getPeerHintRevisionsForTick(senderSlot, uTick) : 0;
      if (prevRevisions >= 2) {
        continue;
      }

      this.storePeerHint(senderSlot, uTick, normalized, prevRevisions + 1);
      acceptedCount += 1;
      if (
        uTick <= this.predictedTick &&
        (earliestSpeculativeCandidate === -1 || uTick < earliestSpeculativeCandidate)
      ) {
        earliestSpeculativeCandidate = uTick;
      }
    }

    if (acceptedCount === 0 || earliestSpeculativeCandidate === -1) {
      return { acceptedCount, didRollback: false, rollbackDepth: 0 };
    }

    let firstChangedTick = -1;
    for (let t = earliestSpeculativeCandidate; t <= this.predictedTick; t += 1) {
      const prevCmds = this.getExecutedCommandsForTick(t);
      const nextCmds = this.buildSpeculativeCommandsForTick(t);
      if (!commandListsEqual(prevCmds, nextCmds, this.comparator)) {
        firstChangedTick = t;
        break;
      }
    }

    if (firstChangedTick === -1) {
      return { acceptedCount, didRollback: false, rollbackDepth: 0 };
    }

    const rollbackBaseTick = (firstChangedTick - 1) >>> 0;
    const t0 = nowMs();
    if (!this.ring.restoreIntoSim(rollbackBaseTick, sim)) {
      return { acceptedCount, didRollback: false, rollbackDepth: 0 };
    }

    const targetPredictedTick = this.predictedTick;
    this.ring.invalidateAfter(rollbackBaseTick);
    this.clearExecutedAfter(rollbackBaseTick);

    for (let t = firstChangedTick; t <= targetPredictedTick; t += 1) {
      const specCmds = this.buildSpeculativeCommandsForTick(t);
      this.storeExecutedCommands(t, specCmds);
      sim.step(t, specCmds);
      this.saveRingSnapshot(t, sim, sim.hash());
    }

    const elapsedMs = Math.max(0, nowMs() - t0);
    const rollbackDepth = Math.max(1, targetPredictedTick - rollbackBaseTick);
    this.rollbackCount = (this.rollbackCount + 1) >>> 0;
    this.mispredictionCount = (this.mispredictionCount + 1) >>> 0;
    this.totalResimulatedTicks = (this.totalResimulatedTicks + rollbackDepth) >>> 0;
    this.lastRollbackDepth = rollbackDepth;
    if (rollbackDepth > this.maxRollbackDepth) {
      this.maxRollbackDepth = rollbackDepth;
    }
    this.lastRollbackMs = elapsedMs;

    return { acceptedCount, didRollback: true, rollbackDepth };
  }

  /**
   * Purge all unconfirmed speculative peer hints for `senderSlot` (e.g. upon P2P abuse demotion),
   * rolling back and resimulating `[firstChangedTick .. predictedTick]` if any speculative tick changed.
   */
  public clearPeerHintsForSlot(
    senderSlot: number,
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    nowMs: () => number,
  ): PeerInputHintResult {
    if (
      !Number.isInteger(senderSlot) ||
      senderSlot < 1 ||
      senderSlot >= MAX_TRACKED_PLAYER_SLOTS ||
      this.isLocalPlayerSlot(senderSlot)
    ) {
      return { acceptedCount: 0, didRollback: false, rollbackDepth: 0 };
    }

    const slotBase = senderSlot * this.ringCapacity;
    let clearedCount = 0;
    let earliestCandidate = -1;
    for (let offset = 0; offset < this.ringCapacity; offset += 1) {
      const idx = slotBase + offset;
      const storedTick = this.peerHintTicks[idx] ?? -1;
      if (storedTick !== -1) {
        const uTick = storedTick >>> 0;
        this.peerHintTicks[idx] = -1;
        this.peerHintCmds[idx] = EMPTY_COMMANDS;
        this.peerHintRevisions[idx] = 0;
        clearedCount += 1;
        if (
          uTick > this.confirmedTick &&
          uTick <= this.predictedTick &&
          (earliestCandidate === -1 || uTick < earliestCandidate)
        ) {
          earliestCandidate = uTick;
        }
      }
    }

    if (clearedCount === 0 || earliestCandidate === -1) {
      return { acceptedCount: clearedCount, didRollback: false, rollbackDepth: 0 };
    }

    let firstChangedTick = -1;
    for (let t = earliestCandidate; t <= this.predictedTick; t += 1) {
      const prevCmds = this.getExecutedCommandsForTick(t);
      const nextCmds = this.buildSpeculativeCommandsForTick(t);
      if (!commandListsEqual(prevCmds, nextCmds, this.comparator)) {
        firstChangedTick = t;
        break;
      }
    }
    if (firstChangedTick === -1) {
      return { acceptedCount: clearedCount, didRollback: false, rollbackDepth: 0 };
    }

    const rollbackBaseTick = (firstChangedTick - 1) >>> 0;
    const t0 = nowMs();
    if (!this.ring.restoreIntoSim(rollbackBaseTick, sim)) {
      return { acceptedCount: clearedCount, didRollback: false, rollbackDepth: 0 };
    }

    const targetPredictedTick = this.predictedTick;
    this.ring.invalidateAfter(rollbackBaseTick);
    this.clearExecutedAfter(rollbackBaseTick);

    for (let t = firstChangedTick; t <= targetPredictedTick; t += 1) {
      const specCmds = this.buildSpeculativeCommandsForTick(t);
      this.storeExecutedCommands(t, specCmds);
      sim.step(t, specCmds);
      this.saveRingSnapshot(t, sim, sim.hash());
    }

    const elapsedMs = Math.max(0, nowMs() - t0);
    const rollbackDepth = Math.max(1, targetPredictedTick - rollbackBaseTick);
    this.rollbackCount = (this.rollbackCount + 1) >>> 0;
    this.totalResimulatedTicks = (this.totalResimulatedTicks + rollbackDepth) >>> 0;
    this.lastRollbackDepth = rollbackDepth;
    if (rollbackDepth > this.maxRollbackDepth) {
      this.maxRollbackDepth = rollbackDepth;
    }
    this.lastRollbackMs = elapsedMs;

    return { acceptedCount: clearedCount, didRollback: true, rollbackDepth };
  }

  /**
   * Temporarily restore `targetTick` from the in-memory rollback snapshot ring into `sim`,
   * run `fn()`, and restore `predictedTick` back into `sim` (returns `undefined` if either ring slot was evicted).
   */
  public withRestoredRingTick<T>(
    targetTick: number,
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    fn: () => T,
  ): T | undefined {
    const uTarget = targetTick >>> 0;
    const currentTick = this.predictedTick;
    if (uTarget === currentTick) {
      return fn();
    }
    if (!this.ring.has(currentTick) || !this.ring.restoreIntoSim(uTarget, sim)) {
      return undefined;
    }
    try {
      return fn();
    } finally {
      this.ring.restoreIntoSim(currentTick, sim);
    }
  }

  /**
   * Apply one or more server-authoritative ticks, reconciling 1-for-1 FIFO local
   * predictions, updating `Timeline` strictly with confirmed commands/snapshots,
   * and rolling back + resimulating whenever any predicted tick diverged.
   */
  public applyAuthoritativeTicks(
    branchId: number,
    entries: readonly RemoteTickEntry<TCmd>[],
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    timeline: Timeline<TCmd>,
    snapshotIntervalTicks: number,
    nowMs: () => number,
    onConfirmedTick: (
      tick: number,
      hashes: StateDigest,
      simIsAtConfirmedTick?: boolean,
    ) => void,
    restoreFromTimelineFallback: (targetTick: number) => void,
  ): AuthoritativeBatchResult {
    let targetConfirmedTick = this.confirmedTick;
    let hasNewEntry = false;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const entryTick = entry.tick >>> 0;
      if (entryTick <= this.confirmedTick) continue;
      hasNewEntry = true;
      if (entryTick > targetConfirmedTick) {
        targetConfirmedTick = entryTick;
      }
      for (let c = 0; c < entry.commands.length; c += 1) {
        const cmd = entry.commands[c];
        if (cmd !== undefined && (cmd.tick >>> 0) > this.confirmedTick) {
          timeline.acceptCommand(branchId, cmd);
        }
      }
    }

    if (!hasNewEntry) {
      return {
        confirmedCount: 0,
        didRollback: false,
        rollbackDepth: 0,
        latestConfirmedTick: this.confirmedTick,
      };
    }

    const oldConfirmedTick = this.confirmedTick;
    const oldPredictedTick = this.predictedTick;
    const startTick = (oldConfirmedTick + 1) >>> 0;

    let firstMispredictedTick = -1;
    let confirmedCount = 0;

    for (let t = startTick; t <= targetConfirmedTick; t += 1) {
      const authCmds = timeline.getCommandsForTick(t);
      this.reconcileAuthoritativeTickInputs(t, authCmds);

      if (t <= oldPredictedTick) {
        if (firstMispredictedTick === -1) {
          const predictedCmds = this.getExecutedCommandsForTick(t);
          if (!commandListsEqual(predictedCmds, authCmds, this.comparator)) {
            firstMispredictedTick = t;
          } else {
            // Exact prediction hit: reuse the already-computed ring snapshot!
            this.confirmedTick = t;
            confirmedCount += 1;
            const ringHashes = this.ring.getHashes(t);
            if (ringHashes !== null) {
              this.maybeSaveTimelineSnapshotFromRing(
                t,
                ringHashes,
                timeline,
                snapshotIntervalTicks,
              );
              onConfirmedTick(t, ringHashes, t === oldPredictedTick);
            }
          }
        }
      }
    }

    // Slide unmatched local commands by up to ±1 tick jitter, expiring older ones
    const slidIntoSpeculative = this.advancePendingLocalAfterConfirm(
      targetConfirmedTick,
      oldPredictedTick,
    );
    this.prunePeerHintsThrough(targetConfirmedTick);
    if (
      firstMispredictedTick === -1 &&
      slidIntoSpeculative &&
      targetConfirmedTick < oldPredictedTick
    ) {
      firstMispredictedTick = (targetConfirmedTick + 1) >>> 0;
    }

    // Case A & B: No misprediction in [startTick..min(targetConfirmedTick, oldPredictedTick)]
    if (firstMispredictedTick === -1) {
      if (targetConfirmedTick > oldPredictedTick) {
        // Advance linearly from oldPredictedTick + 1 to targetConfirmedTick
        for (let t = oldPredictedTick + 1; t <= targetConfirmedTick; t += 1) {
          const authCmds = timeline.getCommandsForTick(t);
          sim.step(t, authCmds);
          const hashes = sim.hash();
          this.saveRingSnapshot(t, sim, hashes);
          this.confirmedTick = t;
          this.predictedTick = t;
          confirmedCount += 1;
          this.maybeSaveTimelineSnapshotFromRing(
            t,
            hashes,
            timeline,
            snapshotIntervalTicks,
          );
          onConfirmedTick(t, hashes, true);
        }
      }
      return {
        confirmedCount,
        didRollback: false,
        rollbackDepth: 0,
        latestConfirmedTick: this.confirmedTick,
      };
    }

    // Case C: Misprediction detected -> Rollback to (firstMispredictedTick - 1) and resimulate
    const t0 = nowMs();
    const rollbackBaseTick = (firstMispredictedTick - 1) >>> 0;

    if (!this.ring.restoreIntoSim(rollbackBaseTick, sim)) {
      restoreFromTimelineFallback(rollbackBaseTick);
      this.saveRingSnapshot(rollbackBaseTick, sim, sim.hash());
    }
    this.ring.invalidateAfter(rollbackBaseTick);
    this.clearExecutedAfter(rollbackBaseTick);

    // Phase C1: Replay authoritative ticks [firstMispredictedTick .. targetConfirmedTick]
    for (let t = firstMispredictedTick; t <= targetConfirmedTick; t += 1) {
      const authCmds = timeline.getCommandsForTick(t);
      sim.step(t, authCmds);
      const hashes = sim.hash();
      this.saveRingSnapshot(t, sim, hashes);
      this.confirmedTick = t;
      confirmedCount += 1;
      this.maybeSaveTimelineSnapshotFromRing(
        t,
        hashes,
        timeline,
        snapshotIntervalTicks,
      );
      onConfirmedTick(t, hashes, true);
    }

    // Phase C2: Speculatively resimulate [targetConfirmedTick + 1 .. resimTarget]
    const maxTarget = (targetConfirmedTick + this.maxRollbackFrames) >>> 0;
    const resimTarget =
      oldPredictedTick > targetConfirmedTick
        ? Math.min(oldPredictedTick, maxTarget)
        : targetConfirmedTick;

    this.predictedTick = targetConfirmedTick;
    for (let t = targetConfirmedTick + 1; t <= resimTarget; t += 1) {
      const specCmds = this.buildSpeculativeCommandsForTick(t);
      this.storeExecutedCommands(t, specCmds);
      sim.step(t, specCmds);
      this.saveRingSnapshot(t, sim, sim.hash());
      this.predictedTick = t;
    }

    const elapsedMs = Math.max(0, nowMs() - t0);
    const rollbackDepth = Math.max(1, oldPredictedTick - rollbackBaseTick);
    const resimulatedTicks = Math.max(1, resimTarget - rollbackBaseTick);

    this.rollbackCount = (this.rollbackCount + 1) >>> 0;
    this.mispredictionCount = (this.mispredictionCount + 1) >>> 0;
    this.totalResimulatedTicks = (this.totalResimulatedTicks + resimulatedTicks) >>> 0;
    this.lastRollbackDepth = rollbackDepth;
    if (rollbackDepth > this.maxRollbackDepth) {
      this.maxRollbackDepth = rollbackDepth;
    }
    this.lastRollbackMs = elapsedMs;

    return {
      confirmedCount,
      didRollback: true,
      rollbackDepth,
      latestConfirmedTick: this.confirmedTick,
    };
  }

  private maybeSaveTimelineSnapshotFromRing(
    tick: number,
    hashes: StateDigest,
    timeline: Timeline<TCmd>,
    snapshotIntervalTicks: number,
  ): void {
    if (tick > 0 && tick % snapshotIntervalTicks === 0) {
      const view = this.ring.getView(tick);
      if (view !== null) {
        timeline.saveSnapshot(tick, view.bytes, hashes);
      }
    }
  }

  private reconcileAuthoritativeTickInputs(
    tick: number,
    authCmds: readonly TCmd[],
  ): void {
    // Partition remote commands by player slot (`1..8`) and reconcile local commands 1-for-1 FIFO.
    const remoteBySlot: (TCmd[] | null)[] = new Array<TCmd[] | null>(
      MAX_TRACKED_PLAYER_SLOTS,
    ).fill(null);

    for (let i = 0; i < authCmds.length; i += 1) {
      const cmd = authCmds[i];
      if (cmd === undefined) continue;
      const slot = cmd.playerId >>> 0;

      if (this.isLocalPlayerSlot(slot)) {
        this.consumeMatchingPendingLocal(cmd);
      } else if (slot >= 1 && slot < MAX_TRACKED_PLAYER_SLOTS) {
        this.seenRemoteSlot[slot] = 1;
        let bucket = remoteBySlot[slot];
        if (bucket === null || bucket === undefined) {
          bucket = [];
          remoteBySlot[slot] = bucket;
        }
        bucket.push(cmd);
      }
    }

    for (let slot = 1; slot < MAX_TRACKED_PLAYER_SLOTS; slot += 1) {
      if (this.seenRemoteSlot[slot] === 0) continue;
      const cmdsForSlot = remoteBySlot[slot] ?? EMPTY_COMMANDS;
      this.lastConfirmedBySlot[slot] = cmdsForSlot;
      this.lastConfirmedTickBySlot[slot] = tick;
      this.predictor.onAuthoritativeTick?.(slot, tick, cmdsForSlot);
    }
  }

  private isLocalPlayerSlot(playerId: number): boolean {
    if (this.localPlayerSlot > 0) {
      return playerId === this.localPlayerSlot;
    }
    // When localPlayerSlot is 0 (unspecified), match any pending local command's playerId
    for (let i = 0; i < this.pendingLocal.length; i += 1) {
      const entry = this.pendingLocal[i];
      if (entry !== undefined && (entry.command.playerId >>> 0) === playerId) {
        return true;
      }
    }
    return false;
  }

  /** Remove the earliest (FIFO) pending local command matching `authCmd` (ignoring tick/seq). */
  private consumeMatchingPendingLocal(authCmd: TCmd): boolean {
    for (let i = 0; i < this.pendingLocal.length; i += 1) {
      const entry = this.pendingLocal[i];
      if (entry === undefined) continue;
      if (commandsEqual(entry.command, authCmd, this.comparator)) {
        this.pendingLocal.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /**
   * Slide unmatched local commands at `scheduledTick <= confirmedTick` forward by +1 tick
   * within the ±1 tick server-stamping jitter grace window, expiring older unmatched entries.
   * Returns `true` if any slid command landed on a tick `<= oldPredictedTick`.
   */
  private advancePendingLocalAfterConfirm(
    confirmedTick: number,
    oldPredictedTick: number,
  ): boolean {
    let slidIntoSpeculative = false;
    let writeIdx = 0;
    for (let i = 0; i < this.pendingLocal.length; i += 1) {
      const entry = this.pendingLocal[i];
      if (entry === undefined) continue;
      if (entry.scheduledTick <= confirmedTick) {
        const age = confirmedTick - entry.originalTick;
        if (age < MAX_LOCAL_JITTER_SHIFT_TICKS) {
          entry.scheduledTick = (confirmedTick + 1) >>> 0;
          if (entry.scheduledTick <= oldPredictedTick) {
            slidIntoSpeculative = true;
          }
          this.pendingLocal[writeIdx] = entry;
          writeIdx += 1;
        }
        // Else expired (not confirmed within jitter window) -> drop cleanly
      } else {
        this.pendingLocal[writeIdx] = entry;
        writeIdx += 1;
      }
    }
    this.pendingLocal.length = writeIdx;
    return slidIntoSpeculative;
  }

  private buildSpeculativeCommandsForTick(targetTick: number): readonly TCmd[] {
    let assembled: TCmd[] | null = null;

    // 1. Local scheduled commands targeting `targetTick`
    for (let i = 0; i < this.pendingLocal.length; i += 1) {
      const entry = this.pendingLocal[i];
      if (entry === undefined || entry.scheduledTick !== targetTick) continue;
      if (assembled === null) assembled = [];
      const cmd = entry.command;
      assembled.push(cmd.tick === targetTick ? cmd : { ...cmd, tick: targetTick });
    }

    // 2. Remote player inputs: early P2P peer hints first, falling back to pluggable InputPredictor
    for (let slot = 1; slot < MAX_TRACKED_PLAYER_SLOTS; slot += 1) {
      if (this.localPlayerSlot > 0 && slot === this.localPlayerSlot) continue;
      const hinted = this.getPeerHintForTick(slot, targetTick);
      if (hinted !== null) {
        if (hinted.length > 0) {
          if (assembled === null) assembled = [];
          for (let j = 0; j < hinted.length; j += 1) {
            const hCmd = hinted[j];
            if (hCmd !== undefined) {
              assembled.push(
                hCmd.tick === targetTick ? hCmd : { ...hCmd, tick: targetTick },
              );
            }
          }
        }
        continue;
      }

      if (this.seenRemoteSlot[slot] === 0) continue;
      const lastCmds = this.lastConfirmedBySlot[slot] ?? EMPTY_COMMANDS;
      const lastTick = this.lastConfirmedTickBySlot[slot] ?? -1;
      const predicted = this.predictor.predictForPlayer(
        slot,
        targetTick,
        lastCmds,
        lastTick,
      );
      if (predicted.length > 0) {
        if (assembled === null) assembled = [];
        for (let j = 0; j < predicted.length; j += 1) {
          const pCmd = predicted[j];
          if (pCmd !== undefined) {
            assembled.push(
              pCmd.tick === targetTick ? pCmd : { ...pCmd, tick: targetTick },
            );
          }
        }
      }
    }

    if (assembled === null || assembled.length === 0) {
      return EMPTY_COMMANDS;
    }
    // Canonical (tick, playerId, perPlayerSeq) ordering matching LockstepRoomCore:
    // ES2019+ Array.prototype.sort is stable, preserving per-player command sequence 0, 1, ...
    assembled.sort((a, b) => {
      const ap = a.playerId >>> 0;
      const bp = b.playerId >>> 0;
      if (ap !== bp) {
        return ap < bp ? -1 : 1;
      }
      const as = a.seq >>> 0;
      const bs = b.seq >>> 0;
      return as < bs ? -1 : as > bs ? 1 : 0;
    });
    for (let i = 0; i < assembled.length; i += 1) {
      const item = assembled[i];
      if (item === undefined) continue;
      const expectedSeq = i >>> 0;
      if (item.tick !== targetTick || item.seq !== expectedSeq) {
        assembled[i] = { ...item, tick: targetTick, seq: expectedSeq };
      }
    }
    return assembled;
  }

  private storeExecutedCommands(tick: number, cmds: readonly TCmd[]): void {
    const idx = (tick >>> 0) % this.ringCapacity;
    this.executedTicks[idx] = tick | 0;
    this.executedCmds[idx] = cmds;
  }

  private getExecutedCommandsForTick(tick: number): readonly TCmd[] {
    const idx = (tick >>> 0) % this.ringCapacity;
    if (this.executedTicks[idx] === (tick | 0)) {
      return this.executedCmds[idx] ?? EMPTY_COMMANDS;
    }
    return EMPTY_COMMANDS;
  }

  private clearExecutedAfter(tickInclusive: number): void {
    for (let i = 0; i < this.ringCapacity; i += 1) {
      const stored = this.executedTicks[i] ?? -1;
      if (stored > tickInclusive) {
        this.executedTicks[i] = -1;
        this.executedCmds[i] = EMPTY_COMMANDS;
      }
    }
  }

  private storePeerHint(
    slot: number,
    tick: number,
    cmds: readonly TCmd[],
    revisions: number,
  ): void {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    this.peerHintTicks[idx] = tick | 0;
    this.peerHintCmds[idx] = cmds;
    this.peerHintRevisions[idx] = revisions;
  }

  private getPeerHintRevisionsForTick(slot: number, tick: number): number {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    if (this.peerHintTicks[idx] === (tick | 0)) {
      return this.peerHintRevisions[idx] ?? 0;
    }
    return 0;
  }

  private getPeerHintForTick(slot: number, tick: number): readonly TCmd[] | null {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    if (this.peerHintTicks[idx] === (tick | 0)) {
      return this.peerHintCmds[idx] ?? EMPTY_COMMANDS;
    }
    return null;
  }

  private prunePeerHintsThrough(tickInclusive: number): void {
    const uLimit = tickInclusive >>> 0;
    const total = this.peerHintTicks.length;
    for (let i = 0; i < total; i += 1) {
      const stored = this.peerHintTicks[i] ?? -1;
      if (stored !== -1 && (stored >>> 0) <= uLimit) {
        this.peerHintTicks[i] = -1;
        this.peerHintCmds[i] = EMPTY_COMMANDS;
        this.peerHintRevisions[i] = 0;
      }
    }
  }

  private clearAllPeerHints(): void {
    this.peerHintTicks.fill(-1);
    this.peerHintCmds.fill(EMPTY_COMMANDS);
    this.peerHintRevisions.fill(0);
  }

  private collectReproCommandsUpTo(
    currentTick: number,
    timeline: Timeline<TCmd>,
  ): readonly TCmd[] {
    const confirmedCap = Math.min(currentTick, this.confirmedTick);
    const collected = timeline.getCommandsInRange(0, confirmedCap);
    if (currentTick > this.confirmedTick) {
      for (let t = this.confirmedTick + 1; t <= currentTick; t += 1) {
        const specCmds = this.getExecutedCommandsForTick(t);
        for (let i = 0; i < specCmds.length; i += 1) {
          const cmd = specCmds[i];
          if (cmd !== undefined) {
            collected.push(cmd);
          }
        }
      }
    }
    return collected;
  }

  private runSyncTestVerification(
    sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>,
    currentTick: number,
    expectedHashes: StateDigest,
    getCommandsForTick: (tick: number) => readonly TCmd[],
    timeline: Timeline<TCmd>,
    nowMs: () => number,
  ): boolean {
    const oldest = this.ring.getOldestTick();
    if (oldest < 0 || currentTick <= oldest) {
      return false;
    }
    const availableDepth = currentTick - oldest;
    if (availableDepth < 1) {
      return false;
    }

    const t0 = nowMs();
    let totalResim = 0;
    let deepest: number;

    if (this.syncTestChaos) {
      const maxD = Math.min(this.syncTestMaxChaosFrames, availableDepth);
      const d1 = 1 + this.chaosPrng.nextInt(maxD);
      const base1 = (currentTick - d1) >>> 0;
      if (!this.ring.restoreIntoSim(base1, sim)) {
        return false;
      }
      // Partial forward replay before injecting a nested rollback
      const partialSteps = d1 > 1 ? 1 + this.chaosPrng.nextInt(d1 - 1) : 1;
      for (let step = 1; step <= partialSteps; step += 1) {
        const t = (base1 + step) >>> 0;
        sim.step(t, getCommandsForTick(t));
        totalResim += 1;
      }

      // Nested second rollback at an independently chosen deterministic depth
      const d2 = 1 + this.chaosPrng.nextInt(maxD);
      const base2 = (currentTick - d2) >>> 0;
      if (!this.ring.restoreIntoSim(base2, sim)) {
        return false;
      }
      for (let t = base2 + 1; t <= currentTick; t += 1) {
        sim.step(t, getCommandsForTick(t));
        const stepHashes = sim.hash();
        this.saveRingSnapshot(t, sim, stepHashes);
        totalResim += 1;
      }
      deepest = Math.max(d1, d2);
    } else {
      const d = Math.min(this.syncTestFixedFrames, availableDepth);
      if (d < this.syncTestFixedFrames) {
        return false;
      }
      const baseTick = (currentTick - d) >>> 0;
      if (!this.ring.restoreIntoSim(baseTick, sim)) {
        return false;
      }
      for (let t = baseTick + 1; t <= currentTick; t += 1) {
        sim.step(t, getCommandsForTick(t));
        totalResim += 1;
      }
      deepest = d;
    }

    const actualHashes = sim.hash();
    if (!digestsEqual(actualHashes, expectedHashes)) {
      const slot = firstDivergingDigestSlot(actualHashes, expectedHashes);
      const expectedHex = (expectedHashes.root >>> 0).toString(16).padStart(8, '0');
      const actualHex = (actualHashes.root >>> 0).toString(16).padStart(8, '0');
      const confirmedCommands = this.collectReproCommandsUpTo(currentTick, timeline);
      let replayStreamHex = '';
      if (this.encodeReplayCommandStream !== undefined) {
        try {
          replayStreamHex = bytesToLowerHex(
            this.encodeReplayCommandStream(confirmedCommands),
          );
        } catch {
          replayStreamHex = '';
        }
      }
      const bundle: SyncTestReproBundle<TCmd> = {
        kind: 'ironstep.syncTestRepro',
        version: 1,
        simVersion: sim.simVersion,
        seed: this.reproSeed,
        configHex: this.reproConfigHex,
        tick: currentTick >>> 0,
        baseTick: (currentTick - deepest) >>> 0,
        rollbackDepth: deepest,
        chaos: this.syncTestChaos,
        chaosSeed: this.syncTestChaos ? this.chaosSeed : null,
        expectedHashes: cloneStateDigest(expectedHashes),
        actualHashes: cloneStateDigest(actualHashes),
        divergingSlot: slot,
        confirmedCommands,
        replayStreamHex,
      };
      this.lastSyncTestReproBundle = bundle;
      this.onSyncTestMismatch?.(bundle);
      throw new SyncTestMismatchError(
        `Sync-Test determinism mismatch at tick ${currentTick} (depth=${deepest}, slot=${String(slot)}): expected root 0x${expectedHex}, got 0x${actualHex}`,
        bundle,
      );
    }

    const elapsedMs = Math.max(0, nowMs() - t0);
    this.syncTestCheckCount = (this.syncTestCheckCount + 1) >>> 0;
    this.rollbackCount = (this.rollbackCount + 1) >>> 0;
    this.totalResimulatedTicks = (this.totalResimulatedTicks + totalResim) >>> 0;
    this.lastRollbackDepth = deepest;
    if (deepest > this.maxRollbackDepth) {
      this.maxRollbackDepth = deepest;
    }
    this.lastRollbackMs = elapsedMs;
    return true;
  }
}
