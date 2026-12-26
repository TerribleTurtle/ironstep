import {
  cloneStateDigest,
  digestsEqual,
  firstDivergingDigestSlot,
  sortCommandsIfNeeded,
} from '@terribleturtles/ironstep/sim';
import type {
  BaseSimCommand,
  BaseSimConfig,
  StateDigest,
  StateDigestSlotIndex,
} from '@terribleturtles/ironstep/sim';

const EMPTY_COMMANDS: readonly never[] = Object.freeze([]);
const DEFAULT_SLOT_LABELS: readonly [string, string, string, string, string] = [
  'slot0',
  'slot1',
  'slot2',
  'slot3',
  'slot4',
];

/**
 * Structural subset of `SimModule` required for cross-implementation parity
 * verification (decoupled from render-frame generics `TWorldDelta`/`THud`).
 */
export interface ParitySimHandle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  init(seed: number, config: TConfig): void;
  step(tick: number, commands: readonly TCmd[]): void;
  hash(): StateDigest;
  serialize(): Uint8Array;
  deserialize(bytes: Uint8Array): void;
  getMaxSnapshotByteLength?(): number;
  serializeInto?(dest: Uint8Array): number;
  deserializeInPlace?(src: Uint8Array): void;
  dispose?(): void;
}

export type CrossSimParityPhase =
  | 'init_digest'
  | 'step_digest'
  | 'snapshot_bytes'
  | 'snapshot_serialize_into'
  | 'wasm_memory_isolation'
  | 'cross_restore_ref_to_candidate'
  | 'cross_restore_ref_to_candidate_continuation'
  | 'cross_restore_candidate_to_ref'
  | 'cross_restore_candidate_to_ref_continuation';

export interface CrossSimParityFailure {
  readonly phase: CrossSimParityPhase;
  readonly tick: number;
  readonly message: string;
  readonly expectedHashes?: StateDigest;
  readonly actualHashes?: StateDigest;
  readonly divergingSlot?: StateDigestSlotIndex | 'root' | null;
  readonly divergingSubsystem?: string | null;
}

export interface CrossSimParityOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TRefSim extends ParitySimHandle<TConfig, TCmd>,
  TCandSim extends ParitySimHandle<TConfig, TCmd>,
> {
  /** Factory returning a fresh reference simulation (e.g. pure-TS `BenchmarkArenaSim`). */
  readonly createReferenceSim: () => TRefSim;
  /** Factory returning a fresh candidate simulation (e.g. pre-instantiated `WasmArenaSim`). */
  readonly createCandidateSim: () => TCandSim;
  /** Initial deterministic PRNG seed (`u32`). */
  readonly seed: number;
  /** Simulation configuration shared by both implementations. */
  readonly config: TConfig;
  /** Number of ticks (`>= 1`) to step both simulations in lockstep. */
  readonly totalTicks: number;
  /** Optional command list or per-tick generator `(tick) => commands`. */
  readonly commands?: readonly TCmd[] | ((tick: number) => readonly TCmd[]);
  /** Optional post-init hook applied to freshly initialized sims (e.g. `seedObstacleMask`). */
  readonly afterInit?: (refSim: TRefSim, candidateSim: TCandSim) => void;
  /** Compare `StateDigest` every N ticks (defaults to `1`, checking every single tick). */
  readonly hashIntervalTicks?: number;
  /**
   * Checkpoint ticks (`1..totalTicks`) at which to verify byte-exact snapshot
   * equality, linear-memory copy isolation, and bidirectional cross-engine
   * snapshot restore + continuation parity. Defaults to `[Math.max(1, Math.floor(totalTicks / 2)), totalTicks]`.
   */
  readonly snapshotTicks?: readonly number[];
  /**
   * Maximum ticks to continue after each cross-engine snapshot restore
   * (defaults to running all the way to `totalTicks`).
   */
  readonly maxContinuationTicks?: number;
  /** Verify bidirectional JS<->WASM snapshot restore and continuation (defaults to `true`). */
  readonly checkCrossRestore?: boolean;
  /** Optional 5-slot subsystem names for clearer failure diagnostics. */
  readonly digestSlotLabels?: readonly [string, string, string, string, string];
  /** Throw `CrossSimParityError` when any failure is recorded (defaults to `true`). */
  readonly throwOnFailure?: boolean;
}

export interface CrossSimParitySnapshotBytes {
  readonly min: number;
  readonly max: number;
  readonly final: number;
}

export interface CrossSimParityResult {
  readonly ok: boolean;
  readonly seed: number;
  readonly totalTicks: number;
  readonly digestsChecked: number;
  readonly snapshotTicksChecked: readonly number[];
  readonly snapshotBytes: CrossSimParitySnapshotBytes;
  readonly linearMemoryIsolationVerified: boolean;
  readonly crossRestoreChecks: number;
  readonly finalHashes: StateDigest;
  readonly failures: readonly CrossSimParityFailure[];
}

export class CrossSimParityError extends Error {
  public readonly result: CrossSimParityResult;

  public constructor(message: string, result: CrossSimParityResult) {
    super(message);
    this.name = 'CrossSimParityError';
    this.result = result;
  }
}

function formatHexU32(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function formatSlotName(
  slot: StateDigestSlotIndex | 'root' | null,
  slotLabels: readonly [string, string, string, string, string] | undefined,
): string {
  if (slot === null) return 'none';
  if (slot === 'root') return 'root';
  const labels = slotLabels ?? DEFAULT_SLOT_LABELS;
  return labels[slot];
}

function firstByteDiffIndex(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return a.byteLength === b.byteLength ? -1 : minLen;
}

function copyBytesOwned(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function normalizeSnapshotTicks(
  rawTicks: readonly number[] | undefined,
  totalTicks: number,
): number[] {
  if (rawTicks === undefined) {
    const mid = Math.max(1, Math.floor(totalTicks / 2));
    return mid === totalTicks ? [totalTicks] : [mid, totalTicks];
  }
  const unique = new Set<number>();
  for (let i = 0; i < rawTicks.length; i += 1) {
    const tick = rawTicks[i];
    if (tick === undefined || !Number.isInteger(tick) || tick < 1 || tick > totalTicks) {
      throw new RangeError(
        `runCrossSimParityCheck snapshotTick (${String(tick)}) must be an integer in [1, ${totalTicks}]`,
      );
    }
    unique.add(tick);
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function materializeCommandSchedule<TCmd extends BaseSimCommand>(
  input: readonly TCmd[] | ((tick: number) => readonly TCmd[]) | undefined,
  totalTicks: number,
): Map<number, readonly TCmd[]> {
  const byTick = new Map<number, readonly TCmd[]>();
  if (input === undefined) {
    return byTick;
  }
  if (typeof input === 'function') {
    for (let t = 1; t <= totalTicks; t += 1) {
      const list = input(t);
      if (list.length > 0) {
        byTick.set(t, sortCommandsIfNeeded(list));
      }
    }
    return byTick;
  }
  const buckets = new Map<number, TCmd[]>();
  for (let i = 0; i < input.length; i += 1) {
    const cmd = input[i];
    if (cmd === undefined) continue;
    const t = cmd.tick >>> 0;
    if (t < 1 || t > totalTicks) continue;
    let list = buckets.get(t);
    if (list === undefined) {
      list = [];
      buckets.set(t, list);
    }
    list.push(cmd);
  }
  for (const [tick, list] of buckets) {
    byTick.set(tick, sortCommandsIfNeeded(list));
  }
  return byTick;
}

function disposeQuietly(sim: { dispose?(): void } | null): void {
  if (sim !== null && typeof sim.dispose === 'function') {
    sim.dispose();
  }
}

/**
 * Two-implementation lockstep parity verifier (`JS Sim` vs. `WASM Sim`).
 *
 * Verifies:
 * 1. Bit-exact `StateDigest` parity at tick 0, every `hashIntervalTicks`,
 *    every snapshot tick, and `totalTicks`.
 * 2. Byte-exact `serialize()` and `serializeInto()` snapshot parity at every
 *    checkpoint, plus linear-memory copy-isolation (mutating/stepping the
 *    candidate sim afterwards must never alter previously returned snapshot bytes).
 * 3. Bidirectional cross-engine snapshot restore (`JS -> WASM` and `WASM -> JS`)
 *    across both fresh `deserialize()` and dirty-state `deserializeInPlace()`,
 *    plus post-restore continuation `StateDigest` parity.
 */
export function runCrossSimParityCheck<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TRefSim extends ParitySimHandle<TConfig, TCmd>,
  TCandSim extends ParitySimHandle<TConfig, TCmd>,
>(
  options: CrossSimParityOptions<TConfig, TCmd, TRefSim, TCandSim>,
): CrossSimParityResult {
  if (!Number.isInteger(options.totalTicks) || options.totalTicks < 1) {
    throw new RangeError(
      `runCrossSimParityCheck totalTicks must be an integer >= 1, got ${options.totalTicks}`,
    );
  }
  const hashInterval = options.hashIntervalTicks ?? 1;
  if (!Number.isInteger(hashInterval) || hashInterval < 1) {
    throw new RangeError(
      `runCrossSimParityCheck hashIntervalTicks must be an integer >= 1, got ${hashInterval}`,
    );
  }
  const maxContinuation = options.maxContinuationTicks ?? options.totalTicks;
  if (!Number.isInteger(maxContinuation) || maxContinuation < 0) {
    throw new RangeError(
      `runCrossSimParityCheck maxContinuationTicks must be an integer >= 0, got ${maxContinuation}`,
    );
  }

  const seed = options.seed >>> 0;
  const totalTicks = options.totalTicks;
  const snapshotTicks = normalizeSnapshotTicks(options.snapshotTicks, totalTicks);
  const snapshotTickSet = new Set<number>(snapshotTicks);
  const checkCrossRestore = options.checkCrossRestore !== false;
  const schedule = materializeCommandSchedule(options.commands, totalTicks);
  const getCommands = (tick: number): readonly TCmd[] =>
    schedule.get(tick) ?? EMPTY_COMMANDS;

  const failures: CrossSimParityFailure[] = [];
  let digestsChecked = 0;
  let crossRestoreChecks = 0;
  let linearMemoryIsolationVerified = false;

  const compareDigest = (
    phase: CrossSimParityPhase,
    tick: number,
    expected: StateDigest,
    actual: StateDigest,
  ): boolean => {
    digestsChecked += 1;
    if (digestsEqual(expected, actual)) {
      return true;
    }
    const slot = firstDivergingDigestSlot(expected, actual);
    const subsystem = formatSlotName(slot, options.digestSlotLabels);
    failures.push({
      phase,
      tick,
      expectedHashes: cloneStateDigest(expected),
      actualHashes: cloneStateDigest(actual),
      divergingSlot: slot,
      divergingSubsystem: subsystem,
      message: `Cross-sim parity mismatch in ${phase} at tick ${tick} (slot=${subsystem}): expected root ${formatHexU32(expected.root)}, got ${formatHexU32(actual.root)}`,
    });
    return false;
  };

  interface CapturedCheckpoint {
    readonly tick: number;
    readonly continuationEndTick: number;
    readonly digest: StateDigest;
    readonly refSnapshot: Uint8Array;
    readonly candSnapshot: Uint8Array;
    readonly candSnapshotCopy: Uint8Array;
  }

  const capturedCheckpoints: CapturedCheckpoint[] = [];
  const refDigestsByTick = new Map<number, StateDigest>();

  const refSim = options.createReferenceSim();
  const candSim = options.createCandidateSim();
  let finalHashes: StateDigest;
  let minSnapshotBytes = Number.POSITIVE_INFINITY;
  let maxSnapshotBytes = 0;
  let finalSnapshotBytes = 0;

  try {
    refSim.init(seed, options.config);
    candSim.init(seed, options.config);
    if (options.afterInit !== undefined) {
      options.afterInit(refSim, candSim);
    }

    const refInitDigest = cloneStateDigest(refSim.hash());
    const candInitDigest = cloneStateDigest(candSim.hash());
    refDigestsByTick.set(0, refInitDigest);
    compareDigest('init_digest', 0, refInitDigest, candInitDigest);

    const continuationTargets = new Set<number>();
    for (const snapTick of snapshotTicks) {
      continuationTargets.add(Math.min(totalTicks, snapTick + maxContinuation));
    }

    for (let t = 1; t <= totalTicks; t += 1) {
      const cmds = getCommands(t);
      refSim.step(t, cmds);
      candSim.step(t, cmds);

      const isSnap = snapshotTickSet.has(t);
      const isContinuationTarget = continuationTargets.has(t);
      const shouldHash =
        isSnap ||
        isContinuationTarget ||
        t === totalTicks ||
        t % hashInterval === 0;

      if (shouldHash) {
        const refDigest = cloneStateDigest(refSim.hash());
        const candDigest = cloneStateDigest(candSim.hash());
        refDigestsByTick.set(t, refDigest);
        compareDigest('step_digest', t, refDigest, candDigest);
      }

      if (isSnap) {
        const refSnapRaw = refSim.serialize();
        const candSnapRaw = candSim.serialize();
        // Keep an independent JS copy before candSim advances further so we can
        // assert candSnapRaw was copied safely out of WASM linear memory.
        const refSnapOwned = copyBytesOwned(refSnapRaw);
        const candSnapCopy = copyBytesOwned(candSnapRaw);

        const byteLen = refSnapOwned.byteLength;
        if (byteLen < minSnapshotBytes) minSnapshotBytes = byteLen;
        if (byteLen > maxSnapshotBytes) maxSnapshotBytes = byteLen;
        if (t === totalTicks) finalSnapshotBytes = byteLen;

        const diffIdx = firstByteDiffIndex(refSnapOwned, candSnapRaw);
        if (diffIdx !== -1) {
          failures.push({
            phase: 'snapshot_bytes',
            tick: t,
            message: `Snapshot byte mismatch at tick ${t}: ref=${refSnapOwned.byteLength} B, candidate=${candSnapRaw.byteLength} B, first diff at byte ${diffIdx}`,
          });
        }

        if (candSim.serializeInto !== undefined) {
          const maxLen = Math.max(
            candSim.getMaxSnapshotByteLength?.() ?? 0,
            refSnapOwned.byteLength,
            1,
          );
          const intoBuf = new Uint8Array(maxLen);
          const written = candSim.serializeInto(intoBuf);
          const intoSlice = intoBuf.subarray(0, written);
          const intoDiff = firstByteDiffIndex(refSnapOwned, intoSlice);
          if (written !== refSnapOwned.byteLength || intoDiff !== -1) {
            failures.push({
              phase: 'snapshot_serialize_into',
              tick: t,
              message: `Candidate serializeInto() mismatch at tick ${t}: wrote ${written} B vs ref ${refSnapOwned.byteLength} B (first diff at byte ${intoDiff})`,
            });
          }
        }

        const expectedDigest = refDigestsByTick.get(t);
        if (expectedDigest !== undefined) {
          capturedCheckpoints.push({
            tick: t,
            continuationEndTick: Math.min(totalTicks, t + maxContinuation),
            digest: expectedDigest,
            refSnapshot: refSnapOwned,
            candSnapshot: candSnapRaw,
            candSnapshotCopy: candSnapCopy,
          });
        }
      }
    }

    // Mutate candSim past totalTicks (and serialize again) so any uncopied view
    // aliasing WASM linear memory is guaranteed to be overwritten and caught.
    candSim.step(totalTicks + 1, EMPTY_COMMANDS);
    candSim.serialize();

    for (const cp of capturedCheckpoints) {
      linearMemoryIsolationVerified = true;
      const mutIdx = firstByteDiffIndex(cp.candSnapshot, cp.candSnapshotCopy);
      if (mutIdx !== -1) {
        failures.push({
          phase: 'wasm_memory_isolation',
          tick: cp.tick,
          message: `Candidate serialize() buffer mutated after subsequent step/serialize (tick ${cp.tick}, byte ${mutIdx}): snapshot was not safely copied out of linear memory`,
        });
      }
    }

    if (!snapshotTickSet.has(totalTicks)) {
      const refFinalSnap = refSim.serialize();
      finalSnapshotBytes = refFinalSnap.byteLength;
      if (finalSnapshotBytes < minSnapshotBytes) minSnapshotBytes = finalSnapshotBytes;
      if (finalSnapshotBytes > maxSnapshotBytes) maxSnapshotBytes = finalSnapshotBytes;
    }

    finalHashes =
      refDigestsByTick.get(totalTicks) ?? cloneStateDigest(refSim.hash());
  } finally {
    disposeQuietly(refSim);
    disposeQuietly(candSim);
  }

  if (checkCrossRestore) {
    for (const cp of capturedCheckpoints) {
      const targetDigest = refDigestsByTick.get(cp.continuationEndTick);

      // 1. JS snapshot -> Candidate (fresh deserialize + dirty deserializeInPlace)
      const restoredCand = options.createCandidateSim();
      try {
        restoredCand.deserialize(cp.refSnapshot);
        crossRestoreChecks += 1;
        compareDigest(
          'cross_restore_ref_to_candidate',
          cp.tick,
          cp.digest,
          restoredCand.hash(),
        );
        for (let t = cp.tick + 1; t <= cp.continuationEndTick; t += 1) {
          restoredCand.step(t, getCommands(t));
        }
        if (targetDigest !== undefined) {
          compareDigest(
            'cross_restore_ref_to_candidate_continuation',
            cp.continuationEndTick,
            targetDigest,
            restoredCand.hash(),
          );
        }

        if (restoredCand.deserializeInPlace !== undefined) {
          restoredCand.step(cp.continuationEndTick + 1, EMPTY_COMMANDS);
          restoredCand.deserializeInPlace(cp.refSnapshot);
          crossRestoreChecks += 1;
          compareDigest(
            'cross_restore_ref_to_candidate',
            cp.tick,
            cp.digest,
            restoredCand.hash(),
          );
        }
      } finally {
        disposeQuietly(restoredCand);
      }

      // 2. Candidate snapshot -> JS (fresh deserialize + dirty deserializeInPlace)
      const restoredRef = options.createReferenceSim();
      try {
        restoredRef.deserialize(cp.candSnapshotCopy);
        crossRestoreChecks += 1;
        compareDigest(
          'cross_restore_candidate_to_ref',
          cp.tick,
          cp.digest,
          restoredRef.hash(),
        );
        for (let t = cp.tick + 1; t <= cp.continuationEndTick; t += 1) {
          restoredRef.step(t, getCommands(t));
        }
        if (targetDigest !== undefined) {
          compareDigest(
            'cross_restore_candidate_to_ref_continuation',
            cp.continuationEndTick,
            targetDigest,
            restoredRef.hash(),
          );
        }

        if (restoredRef.deserializeInPlace !== undefined) {
          restoredRef.step(cp.continuationEndTick + 1, EMPTY_COMMANDS);
          restoredRef.deserializeInPlace(cp.candSnapshotCopy);
          crossRestoreChecks += 1;
          compareDigest(
            'cross_restore_candidate_to_ref',
            cp.tick,
            cp.digest,
            restoredRef.hash(),
          );
        }
      } finally {
        disposeQuietly(restoredRef);
      }
    }
  }

  const snapshotBytes: CrossSimParitySnapshotBytes = {
    min: Number.isFinite(minSnapshotBytes) ? minSnapshotBytes : finalSnapshotBytes,
    max: maxSnapshotBytes,
    final: finalSnapshotBytes,
  };

  const result: CrossSimParityResult = {
    ok: failures.length === 0,
    seed,
    totalTicks,
    digestsChecked,
    snapshotTicksChecked: snapshotTicks,
    snapshotBytes,
    linearMemoryIsolationVerified,
    crossRestoreChecks,
    finalHashes,
    failures,
  };

  if (!result.ok && options.throwOnFailure !== false) {
    const first = failures[0];
    throw new CrossSimParityError(
      first?.message ??
        `runCrossSimParityCheck failed with ${failures.length} error(s)`,
      result,
    );
  }

  return result;
}
