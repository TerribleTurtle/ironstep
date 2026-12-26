export const DEFAULT_TICK_HZ = 20 as const;
export const DEFAULT_TICK_MS = 50 as const;
export const MIN_TICK_HZ = 20 as const;
export const MAX_TICK_HZ = 60 as const;

export const DEFAULT_BUDGET_STEP_RATIO = 0.6 as const;
export const DEFAULT_BUDGET_SNAPSHOT_BYTES = 262144 as const;
export const DEFAULT_BUDGET_P2P_MAX_PLAYERS = 4 as const;

export type DevBudgetWarningCode =
  | 'step_budget_exceeded'
  | 'snapshot_oversized'
  | 'snapshot_ring_budget_evicted'
  | 'missing_serialize_into'
  | 'p2p_full_mesh_limit';

export interface DevBudgetWarning {
  readonly code: DevBudgetWarningCode;
  readonly severity: 'warn';
  readonly message: string;
  readonly measured: number;
  readonly threshold: number;
  readonly tick?: number;
}

export type DevBudgetAdvisorCallback = (warning: DevBudgetWarning) => void;

export interface DevBudgetAdvisorConfig {
  /** Fraction of single-tick period (`1000 / tickHz`) above which `step()` warns (defaults to `0.6`). */
  readonly stepBudgetRatio?: number;
  /** Snapshot byte size above which an oversized-snapshot warning fires (defaults to `262144` / 256 KiB). */
  readonly maxSnapshotBytes?: number;
  /** Minimum ticks between repeated `step_budget_exceeded` warnings (defaults to `tickHz`). */
  readonly stepWarningCooldownTicks?: number;
}

/** Validate an integer simulation cadence in Hz (`20..60`). */
export function validateTickHz(tickHz: number): number {
  if (!Number.isInteger(tickHz) || tickHz < MIN_TICK_HZ || tickHz > MAX_TICK_HZ) {
    throw new RangeError(
      `tickHz must be an integer in [${MIN_TICK_HZ}, ${MAX_TICK_HZ}], got ${tickHz}`,
    );
  }
  return tickHz;
}

/** Unrounded simulation tick period in milliseconds (`1000 / tickHz`). */
export function tickHzToMs(tickHz: number): number {
  return 1000 / validateTickHz(tickHz);
}

/** Fixed-point Q10 scale: 1,024 sub-units per map tile. */
export const Q10_SHIFT = 10 as const;
export const Q10_SCALE = 1024 as const;

/**
 * Per-unit packed stride in the Transferable ArrayBuffer render frame:
 * 6 x 32-bit words = 24 bytes: [prevX, prevY, currX, currY, kindAndFlags, hpWord].
 */
export const UNIT_STRIDE_BYTES = 24 as const;
export const UNIT_STRIDE_I32 = 6 as const;

/**
 * Per-event packed stride in the optional compact FX render side-channel:
 * 6 x 32-bit words = 24 bytes: [fxKind, srcX, srcY, dstX, dstY, paramWord].
 */
export const FX_STRIDE_I32 = 6 as const;

export type ClockMode = 'local' | 'remote' | 'rollback';

export interface RollbackSyncTestConfig {
  /**
   * Fixed forced-rollback window in ticks (`0` = disabled, `1..maxRollbackFrames` = forced
   * rollback on every local step, verifying bit-exact state hash parity).
   */
  readonly fixedFrames?: number;
  /**
   * Deterministic chaos nested-rollback mode: varies rollback depth across `1..maxChaosFrames`
   * using a seeded PRNG to stress nested re-simulations and presentation recovery.
   */
  readonly chaos?: boolean;
  /** Deterministic seed for chaos sync-test scheduling (defaults to `0x5a17c0de`). */
  readonly seed?: number;
  /** Maximum rollback depth in ticks when `chaos` is enabled (defaults to `fixedFrames` or `6`). */
  readonly maxChaosFrames?: number;
}

export interface RollbackConfig {
  /** Maximum speculative rollback window in ticks (`1..120`, defaults to `16`). */
  readonly maxRollbackFrames?: number;
  /** Local input delay in ticks before local commands execute (`0..8`, defaults to `0`). */
  readonly inputDelayTicks?: number;
  /** Local match-local player slot (`1..8`) used to separate local predicted inputs from remote inputs. */
  readonly localPlayerSlot?: number;
  /** Optional local sync-test verification harness settings. */
  readonly syncTest?: RollbackSyncTestConfig;
}

export interface RollbackTelemetry {
  /** Highest server-authoritative confirmed tick. */
  readonly confirmedTick: number;
  /** Current speculative predicted tick (`>= confirmedTick`). */
  readonly predictedTick: number;
  /** Speculative lead in ticks (`predictedTick - confirmedTick`). */
  readonly predictionFrames: number;
  /** Active local input delay in ticks. */
  readonly inputDelayTicks: number;
  /** Total rollback resimulations executed during this session. */
  readonly rollbackCount: number;
  /** Cumulative ticks resimulated across all rollbacks. */
  readonly totalResimulatedTicks: number;
  /** Depth in ticks of the most recent rollback (`0` if none yet). */
  readonly lastRollbackDepth: number;
  /** Deepest single rollback observed during this session. */
  readonly maxRollbackDepth: number;
  /** Count of rollbacks triggered by predicted vs. authoritative input mismatch. */
  readonly mispredictionCount: number;
  /** Count of times speculative lead hit `maxRollbackFrames` and clamped. */
  readonly windowClampCount: number;
  /** Wall-clock duration in milliseconds of the most recent rollback resimulation. */
  readonly lastRollbackMs: number;
  /** Total sync-test hash parity checks verified during this session. */
  readonly syncTestCheckCount: number;
}

export type PeerLinkStatus = 'nominal' | 'degraded' | 'stalled' | 'disconnected';
export type PeerLinkTransport = 'relay' | 'p2p';

export interface PeerLinkState {
  readonly slot: number;
  readonly status: PeerLinkStatus;
  readonly connected: boolean;
  readonly transport: PeerLinkTransport;
  readonly lastConfirmedTick: number;
  readonly ticksBehind: number;
  readonly rttMs: number;
  readonly jitterMs: number;
}

export interface RollbackNetMetrics {
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly clockOffsetMs: number;
  readonly clockDilationPct: number;
  readonly inputDelayTicks: number;
  readonly confirmedTick: number;
  readonly predictedTick: number;
  readonly predictionFrames: number;
  readonly rollbackCount: number;
  readonly lastRollbackDepth: number;
  readonly maxRollbackDepth: number;
  readonly mispredictionCount: number;
  readonly peerLinkStatus: PeerLinkStatus;
}

export interface BaseSimConfig {
  /** Optional simulation cadence in Hz (`20..60`, defaults to `DEFAULT_TICK_HZ = 20`). */
  readonly tickHz?: number;
}

export interface BaseSimCommand {
  /** Unsigned 32-bit simulation tick (`0 .. 0xffffffff`). */
  readonly tick: number;
  /** Unsigned 32-bit per-tick deterministic tie-breaker sequence (`0 .. 0xffffffff`). */
  readonly seq: number;
  /** Unsigned match-local player slot (`0` = system/director, `1..8` = co-op players). */
  readonly playerId: number;
  readonly kind: number;
}

export const STATE_DIGEST_SLOT_COUNT = 5 as const;

export type StateDigestSlotIndex = 0 | 1 | 2 | 3 | 4;

export type StateDigestSlots = readonly [number, number, number, number, number];

/**
 * Fixed-width 24-byte genre-agnostic state digest (`root` + 5 game-defined `u32` slots).
 * Maps 1-to-1 onto the 24-byte heartbeat wire layout.
 */
export interface StateDigest {
  readonly root: number;
  readonly slots: StateDigestSlots;
}

/**
 * Server-free local reproduction bundle emitted by `RollbackDriver` when a Fixed or Chaos
 * Sync-Test rollback resimulation diverges from the original forward hash.
 */
export interface SyncTestReproBundle<
  TCmd extends BaseSimCommand = BaseSimCommand,
> {
  readonly kind: 'ironstep.syncTestRepro';
  readonly version: 1;
  readonly simVersion: string;
  readonly seed: number;
  readonly configHex: string;
  readonly tick: number;
  readonly baseTick: number;
  readonly rollbackDepth: number;
  readonly chaos: boolean;
  readonly chaosSeed: number | null;
  readonly expectedHashes: StateDigest;
  readonly actualHashes: StateDigest;
  readonly divergingSlot: StateDigestSlotIndex | 'root' | null;
  readonly confirmedCommands: readonly TCmd[];
  readonly replayStreamHex: string;
}

export interface PackedFrameMeta<TWorldDelta, THud = undefined> {
  readonly tick: number;
  readonly branchId: number;
  readonly activeUnits: number;
  readonly worldVersion: number;
  readonly terrainVersion?: number;
  readonly worldDelta: TWorldDelta | null;
  readonly hud?: THud;
  readonly fxEvents?: Int32Array | null;
  readonly hashes: StateDigest;
}

/**
 * Headless deterministic simulation contract implemented by game sims
 * and driven by `@terribleturtles/ironstep/runtime` or a headless test/replay verifier.
 */
export interface SimModule<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  readonly simVersion: string;
  init(seed: number, config: TConfig): void;
  step(tick: number, commands: readonly TCmd[]): void;
  hash(): StateDigest;
  serialize(): Uint8Array;
  deserialize(bytes: Uint8Array): void;
  /** Optional upper-bound byte size of a serialized snapshot for pre-allocated rollback rings. */
  getMaxSnapshotByteLength?(): number;
  /**
   * Optional zero-allocation snapshot serializer writing state into `dest` starting at byte 0.
   * Returns the exact number of bytes written (`0 <= written <= dest.byteLength`).
   */
  serializeInto?(dest: Uint8Array): number;
  /**
   * Optional zero-allocation snapshot deserializer restoring state in place from `src`.
   * Falls back to `deserialize(src)` when omitted.
   */
  deserializeInPlace?(src: Uint8Array): void;
  /** Required Transferable render-buffer byte length for the initialized config (`0` = no-transfer mode). */
  getRenderBufferByteLength(): number;
  packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion?: number,
  ): PackedFrameMeta<TWorldDelta, THud>;
  getTick?(): number;
  setBranchId?(branchId: number): void;
  /** Optional read-only state inspection or picking query (must not mutate deterministic simulation state). */
  query?(request: TQueryReq): TQueryRes;
}

export interface RenderFrame<TWorldDelta, THud = undefined> {
  readonly meta: PackedFrameMeta<TWorldDelta, THud>;
  readonly unitBuf: ArrayBuffer;
}

/**
 * Main-thread renderer contract (e.g. PixiJS v8) consuming a single
 * self-contained prev+curr unit buffer to avoid swap-remove ghost interpolation.
 */
export interface RendererModule<TWorldDelta, THud = undefined> {
  render(frame: RenderFrame<TWorldDelta, THud>, alpha: number): void;
  dispose(): void;
}
