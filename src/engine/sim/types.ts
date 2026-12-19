export const SIM_TICK_HZ = 20 as const;
export const SIM_TICK_MS = 50 as const;

/** Fixed-point Q10 scale: 1,024 sub-units per map tile. */
export const Q10_SHIFT = 10 as const;
export const Q10_SCALE = 1024 as const;

/**
 * Per-unit packed stride in the Transferable ArrayBuffer render frame:
 * 6 x 32-bit words = 24 bytes: [prevX, prevY, currX, currY, kindAndFlags, hpWord].
 */
export const UNIT_STRIDE_BYTES = 24 as const;
export const UNIT_STRIDE_I32 = 6 as const;

export type ClockMode = 'local' | 'remote';

export interface BaseSimConfig {
  readonly width: number;
  readonly height: number;
  readonly maxUnits: number;
  readonly presetId: number;
}

export interface BaseSimCommand {
  readonly tick: number;
  readonly seq: number;
  readonly playerId: number;
  readonly kind: number;
}

export interface SubsystemHashes {
  readonly units: number;
  readonly buildings: number;
  readonly economy: number;
  readonly rng: number;
  readonly flow: number;
  readonly root: number;
}

export interface PackedFrameMeta<TWorldDelta> {
  readonly tick: number;
  readonly branchId: number;
  readonly activeUnits: number;
  readonly worldVersion: number;
  readonly worldDelta: TWorldDelta | null;
  readonly hashes: SubsystemHashes;
}

/**
 * Headless deterministic simulation contract implemented by src/game/sim/
 * and driven by src/engine/runtime/ or a headless test/replay verifier.
 */
export interface SimModule<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta,
> {
  readonly simVersion: string;
  init(seed: number, config: TConfig): void;
  step(tick: number, commands: readonly TCmd[]): void;
  hash(): SubsystemHashes;
  serialize(): Uint8Array;
  deserialize(bytes: Uint8Array): void;
  packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<TWorldDelta>;
}

export interface RenderFrame<TWorldDelta> {
  readonly meta: PackedFrameMeta<TWorldDelta>;
  readonly unitBuf: ArrayBuffer;
}

/**
 * Main-thread renderer contract (e.g. PixiJS v8) consuming a single
 * self-contained prev+curr unit buffer to avoid swap-remove ghost interpolation.
 */
export interface RendererModule<TWorldDelta> {
  render(frame: RenderFrame<TWorldDelta>, alpha: number): void;
  dispose(): void;
}
