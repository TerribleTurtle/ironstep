export const DEFAULT_TICK_HZ = 20 as const;
export const DEFAULT_TICK_MS = 50 as const;
export const MIN_TICK_HZ = 20 as const;
export const MAX_TICK_HZ = 60 as const;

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

export type ClockMode = 'local' | 'remote';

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
