import { bytesToHex } from '../sim/bytes.ts';
import {
  cloneStateDigest,
  digestsEqual,
  firstDivergingDigestSlot,
} from '../sim/hash.ts';
import { Prng } from '../sim/prng.ts';
import type { RollbackSnapshotRing } from '../sim/rollbackRing.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  SimModule,
  StateDigest,
  SyncTestReproBundle,
} from '../sim/types.ts';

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

export interface RollbackSyncTesterOptions<TCmd extends BaseSimCommand> {
  readonly fixedFrames: number;
  readonly chaos: boolean;
  readonly maxChaosFrames: number;
  readonly chaosSeed: number;
  readonly seed: number;
  readonly configHex: string;
  readonly encodeReplayCommandStream:
    | ((commands: readonly TCmd[]) => Uint8Array)
    | undefined;
  readonly onSyncTestMismatch:
    | ((bundle: SyncTestReproBundle<TCmd>) => void)
    | undefined;
}

export interface SyncTestVerificationResult {
  readonly ran: boolean;
  readonly totalResim: number;
  readonly deepest: number;
  readonly elapsedMs: number;
}

/**
 * Internal Fixed + Chaos Nested-Rollback Sync-Test runner owned by `RollbackDriver`.
 * Verifies deterministic snapshot restore + replay equivalence and freezes a
 * `SyncTestReproBundle` before throwing `SyncTestMismatchError` on divergence.
 */
export class RollbackSyncTester<TCmd extends BaseSimCommand> {
  private readonly fixedFrames: number;
  private readonly chaos: boolean;
  private readonly maxChaosFrames: number;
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
  private lastReproBundle: SyncTestReproBundle<TCmd> | null = null;

  public constructor(options: RollbackSyncTesterOptions<TCmd>) {
    this.fixedFrames = options.fixedFrames;
    this.chaos = options.chaos;
    this.maxChaosFrames = options.maxChaosFrames;
    this.chaosSeed = options.chaosSeed >>> 0;
    this.chaosPrng = new Prng(this.chaosSeed);
    this.reproSeed = options.seed >>> 0;
    this.reproConfigHex = options.configHex;
    this.encodeReplayCommandStream = options.encodeReplayCommandStream;
    this.onSyncTestMismatch = options.onSyncTestMismatch;
  }

  public isEnabled(): boolean {
    return this.fixedFrames > 0 || this.chaos;
  }

  public reset(): void {
    this.chaosPrng.reseed(this.chaosSeed);
    this.lastReproBundle = null;
  }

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

  public getLastReproBundle(): SyncTestReproBundle<TCmd> | null {
    return this.lastReproBundle;
  }

  public verify<
    TConfig extends BaseSimConfig,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes,
  >(args: {
    readonly sim: SimModule<TConfig, TCmd, TWorldDelta, THud, TQueryReq, TQueryRes>;
    readonly ring: RollbackSnapshotRing;
    readonly currentTick: number;
    readonly expectedHashes: StateDigest;
    readonly getCommandsForTick: (tick: number) => readonly TCmd[];
    readonly collectReproCommands: (currentTick: number) => readonly TCmd[];
    readonly saveRingSnapshot: (tick: number, hashes: StateDigest) => number;
    readonly nowMs: () => number;
  }): SyncTestVerificationResult {
    const {
      sim,
      ring,
      currentTick,
      expectedHashes,
      getCommandsForTick,
      collectReproCommands,
      saveRingSnapshot,
      nowMs,
    } = args;

    const oldest = ring.getOldestTick();
    if (oldest < 0 || currentTick <= oldest) {
      return { ran: false, totalResim: 0, deepest: 0, elapsedMs: 0 };
    }
    const availableDepth = currentTick - oldest;

    const t0 = nowMs();
    let totalResim = 0;
    let deepest: number;

    if (this.chaos) {
      const maxD = Math.min(this.maxChaosFrames, availableDepth);
      const d1 = 1 + this.chaosPrng.nextInt(maxD);
      const base1 = (currentTick - d1) >>> 0;
      if (!ring.restoreIntoSim(base1, sim)) {
        return { ran: false, totalResim: 0, deepest: 0, elapsedMs: 0 };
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
      if (!ring.restoreIntoSim(base2, sim)) {
        return { ran: false, totalResim: 0, deepest: 0, elapsedMs: 0 };
      }
      for (let t = base2 + 1; t <= currentTick; t += 1) {
        sim.step(t, getCommandsForTick(t));
        const stepHashes = sim.hash();
        saveRingSnapshot(t, stepHashes);
        totalResim += 1;
      }
      deepest = Math.max(d1, d2);
    } else {
      const d = Math.min(this.fixedFrames, availableDepth);
      if (d < this.fixedFrames) {
        return { ran: false, totalResim: 0, deepest: 0, elapsedMs: 0 };
      }
      const baseTick = (currentTick - d) >>> 0;
      if (!ring.restoreIntoSim(baseTick, sim)) {
        return { ran: false, totalResim: 0, deepest: 0, elapsedMs: 0 };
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
      const confirmedCommands = collectReproCommands(currentTick);
      let replayStreamHex = '';
      if (this.encodeReplayCommandStream !== undefined) {
        try {
          replayStreamHex = bytesToHex(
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
        chaos: this.chaos,
        chaosSeed: this.chaos ? this.chaosSeed : null,
        expectedHashes: cloneStateDigest(expectedHashes),
        actualHashes: cloneStateDigest(actualHashes),
        divergingSlot: slot,
        confirmedCommands,
        replayStreamHex,
      };
      this.lastReproBundle = bundle;
      this.onSyncTestMismatch?.(bundle);
      throw new SyncTestMismatchError(
        `Sync-Test determinism mismatch at tick ${currentTick} (depth=${deepest}, slot=${String(slot)}): expected root 0x${expectedHex}, got 0x${actualHex}`,
        bundle,
      );
    }

    return {
      ran: true,
      totalResim,
      deepest,
      elapsedMs: Math.max(0, nowMs() - t0),
    };
  }
}
