import {
  FNV1A_OFFSET_BASIS,
  Prng,
  Q10_SCALE,
  absInt,
  clampInt,
  createCommandStreamCodec,
  createReplayCodec,
  createStateDigest,
  deriveSeed,
  fnv1aI32Array,
  fnv1aU32,
  isqrt,
  mulQ10,
} from '@terribleturtles/ironstep/sim';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';

export const LAB_SIM_VERSION = '0.1.0' as const;
export const LAB_SUPPORTED_TICK_HZ = [20, 30] as const;
export type LabTickHz = (typeof LAB_SUPPORTED_TICK_HZ)[number];
export const LAB_TICK_HZ = 30 as const;

export function isSupportedLabTickHz(hz: number): hz is LabTickHz {
  return hz === 20 || hz === 30;
}
export const LAB_MAX_PLAYERS = 4 as const;
export const LAB_ORB_COUNT = 3 as const;
export const LAB_ARENA_W = 32 as const;
export const LAB_ARENA_H = 20 as const;

const MAX_X_Q10 = (LAB_ARENA_W - 1) * Q10_SCALE;
const MAX_Y_Q10 = (LAB_ARENA_H - 1) * Q10_SCALE;
const ACCEL_Q10 = 128 as const;
const MAX_VEL_Q10 = 320 as const;
const MAX_VEL_SQ = MAX_VEL_Q10 * MAX_VEL_Q10;
/** Exact Q10 diagonal normalization (`floor(1024 / sqrt(2)) = 724`). */
const DIAG_NORM_Q10 = 724 as const;
const PICKUP_DIST_Q10 = 1280 as const;

export const LAB_CMD_INPUT = 1 as const;
export const INPUT_UP = 1 << 0;
export const INPUT_DOWN = 1 << 1;
export const INPUT_LEFT = 1 << 2;
export const INPUT_RIGHT = 1 << 3;

// Header(12) + players pos/vel (4*4*4=64) + orbs (3*2*4=24) + score(4) + held(4) + prng(16) = 124 B
export const LAB_SNAPSHOT_BYTES = 124 as const;

export interface LabConfig extends BaseSimConfig {
  readonly tickHz: LabTickHz;
  readonly playerCount: number;
}

export interface LabCommand extends BaseSimCommand {
  readonly mask: number;
}

export interface LabPlayerView {
  readonly slot: number;
  readonly xQ10: number;
  readonly yQ10: number;
  readonly vxQ10: number;
  readonly vyQ10: number;
}

export interface LabOrbView {
  readonly xQ10: number;
  readonly yQ10: number;
}

export interface LabHud {
  readonly players: readonly LabPlayerView[];
  readonly orbs: readonly LabOrbView[];
  readonly score: number;
}

export const DEFAULT_LAB_CONFIG: LabConfig = Object.freeze({
  tickHz: LAB_TICK_HZ,
  playerCount: 2,
});

export function createLabInputCmd(playerId: number, mask: number, tick = 0): LabCommand {
  return { tick, seq: 0, playerId, kind: LAB_CMD_INPUT, mask: mask & 0x0f };
}

export function encodeLabConfig(cfg: LabConfig): Uint8Array {
  return new Uint8Array([cfg.tickHz, cfg.playerCount]);
}

export function decodeLabConfig(bytes: Uint8Array, offset = 0): LabConfig {
  const hz = bytes[offset];
  const playerCount = bytes[offset + 1];
  if (
    hz === undefined ||
    !isSupportedLabTickHz(hz) ||
    playerCount === undefined ||
    playerCount < 1 ||
    playerCount > LAB_MAX_PLAYERS
  ) {
    throw new RangeError(`Invalid LabConfig (${String(hz)} Hz, ${String(playerCount)}P)`);
  }
  return { tickHz: hz, playerCount };
}

export const LAB_CMD_CODEC = createCommandStreamCodec<LabConfig, LabCommand>({
  validateCommand(cmd) {
    if (
      cmd.playerId < 1 ||
      cmd.playerId > LAB_MAX_PLAYERS ||
      cmd.kind !== LAB_CMD_INPUT ||
      (cmd.mask & ~0x0f) !== 0
    ) {
      throw new RangeError(`Invalid LabCommand for player ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeByte(cmd.mask);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    return {
      tick,
      seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
      playerId: r.readByte(),
      kind: r.readByte(),
      mask: r.readByte(),
    };
  },
});

export const LAB_REPLAY_CODEC = createReplayCodec<LabConfig, LabCommand>({
  encodeConfig: encodeLabConfig,
  decodeConfig: decodeLabConfig,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: LAB_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: LAB_CMD_CODEC.decodeReplayCommandStream,
});

export function inspectLabSnapshotHeader(blob: Uint8Array): {
  readonly seed: number;
  readonly tick: number;
  readonly config: LabConfig;
} {
  if (blob.byteLength < LAB_SNAPSHOT_BYTES) {
    throw new RangeError(`Lab snapshot too small: ${blob.byteLength} B`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return {
    seed: view.getUint32(0, true),
    tick: view.getUint32(4, true),
    config: decodeLabConfig(blob, 8),
  };
}

export class LabSim implements SimModule<LabConfig, LabCommand, null, LabHud> {
  public readonly simVersion = LAB_SIM_VERSION;
  private seed = 1337;
  private cfg: LabConfig = DEFAULT_LAB_CONFIG;
  private tick = 0;
  private branchId = 0;
  private score = 0;
  // SoA: [x0, y0, vx0, vy0, x1, y1, vx1, vy1, ...]
  private readonly players = new Int32Array(LAB_MAX_PLAYERS * 4);
  private readonly orbs = new Int32Array(LAB_ORB_COUNT * 2);
  private readonly held = new Uint8Array(LAB_MAX_PLAYERS);
  private rng = new Prng(1337);

  public init(seed: number, config: LabConfig): void {
    if (!isSupportedLabTickHz(config.tickHz)) {
      throw new RangeError(`Unsupported Lab tickHz: ${String(config.tickHz)}`);
    }
    this.seed = seed >>> 0;
    this.cfg = {
      tickHz: config.tickHz,
      playerCount: clampInt(config.playerCount, 1, LAB_MAX_PLAYERS),
    };
    this.tick = 0;
    this.branchId = 0;
    this.score = 0;
    this.players.fill(0);
    this.held.fill(0);
    const spawnX = [6, 26, 6, 26];
    const spawnY = [10, 10, 5, 15];
    for (let i = 0; i < LAB_MAX_PLAYERS; i += 1) {
      this.players[i * 4] = (spawnX[i] ?? 16) * Q10_SCALE;
      this.players[i * 4 + 1] = (spawnY[i] ?? 10) * Q10_SCALE;
    }
    this.rng = new Prng(deriveSeed(this.seed, 0x4c414231));
    for (let o = 0; o < LAB_ORB_COUNT; o += 1) {
      this.spawnOrb(o);
    }
  }

  private spawnOrb(idx: number): void {
    this.orbs[idx * 2] = (3 + this.rng.nextInt(LAB_ARENA_W - 6)) * Q10_SCALE;
    this.orbs[idx * 2 + 1] = (3 + this.rng.nextInt(LAB_ARENA_H - 6)) * Q10_SCALE;
  }

  /** Lab-only fault injector: mutates the target slot position outside the command stream to trigger real desyncs. */
  public injectLocalDrift(slot = 1): void {
    const idx = clampInt(slot, 1, this.cfg.playerCount) - 1;
    const base = idx * 4;
    const curX = this.players[base] ?? 0;
    const maxDriftX = MAX_X_Q10 - Q10_SCALE;
    const delta = curX + 4 * Q10_SCALE <= maxDriftX ? 4 * Q10_SCALE : -4 * Q10_SCALE;
    this.players[base] = clampInt(curX + delta, Q10_SCALE, maxDriftX);
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public getMaxSnapshotByteLength(): number {
    return LAB_SNAPSHOT_BYTES;
  }

  public step(tick: number, commands: readonly LabCommand[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd !== undefined && cmd.playerId >= 1 && cmd.playerId <= LAB_MAX_PLAYERS) {
        this.held[cmd.playerId - 1] = cmd.mask & 0x0f;
      }
    }

    for (let p = 0; p < this.cfg.playerCount; p += 1) {
      const base = p * 4;
      const m = this.held[p] ?? 0;
      const dirX = ((m & INPUT_RIGHT) !== 0 ? 1 : 0) - ((m & INPUT_LEFT) !== 0 ? 1 : 0);
      const dirY = ((m & INPUT_DOWN) !== 0 ? 1 : 0) - ((m & INPUT_UP) !== 0 ? 1 : 0);
      const accel = dirX !== 0 && dirY !== 0 ? mulQ10(ACCEL_Q10, DIAG_NORM_Q10) : ACCEL_Q10;
      const ax = dirX * accel;
      const ay = dirY * accel;

      // Symmetric integer damping + circular speed clamp so cardinal and diagonal speeds match
      let vx = Math.trunc(((this.players[base + 2] ?? 0) * 3) / 4) | 0;
      let vy = Math.trunc(((this.players[base + 3] ?? 0) * 3) / 4) | 0;
      vx = (vx + ax) | 0;
      vy = (vy + ay) | 0;

      const speedSq = vx * vx + vy * vy;
      if (speedSq > MAX_VEL_SQ) {
        const speed = isqrt(speedSq);
        if (speed > 0) {
          vx = Math.trunc((vx * MAX_VEL_Q10) / speed) | 0;
          vy = Math.trunc((vy * MAX_VEL_Q10) / speed) | 0;
        }
      }

      let nx = (this.players[base] ?? 0) + vx;
      let ny = (this.players[base + 1] ?? 0) + vy;
      if (nx < Q10_SCALE || nx > MAX_X_Q10) {
        nx = clampInt(nx, Q10_SCALE, MAX_X_Q10);
        vx = -vx;
      }
      if (ny < Q10_SCALE || ny > MAX_Y_Q10) {
        ny = clampInt(ny, Q10_SCALE, MAX_Y_Q10);
        vy = -vy;
      }
      this.players[base] = nx;
      this.players[base + 1] = ny;
      this.players[base + 2] = vx;
      this.players[base + 3] = vy;

      for (let o = 0; o < LAB_ORB_COUNT; o += 1) {
        const ox = this.orbs[o * 2] ?? 0;
        const oy = this.orbs[o * 2 + 1] ?? 0;
        if (absInt(nx - ox) <= PICKUP_DIST_Q10 && absInt(ny - oy) <= PICKUP_DIST_Q10) {
          this.score = (this.score + 1) | 0;
          this.spawnOrb(o);
        }
      }
    }
  }

  public hash(): StateDigest {
    const hPlayers = fnv1aI32Array(this.players, LAB_MAX_PLAYERS * 4, FNV1A_OFFSET_BASIS);
    const hOrbs = fnv1aI32Array(this.orbs, LAB_ORB_COUNT * 2, FNV1A_OFFSET_BASIS);
    let hInputs: number = FNV1A_OFFSET_BASIS;
    for (let i = 0; i < LAB_MAX_PLAYERS; i += 1) {
      hInputs = fnv1aU32(hInputs, this.held[i] ?? 0);
    }
    const hRng = this.rng.hash();
    const hMeta = fnv1aU32(
      fnv1aU32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.score),
      this.cfg.tickHz,
    );
    return createStateDigest(hPlayers, hOrbs, hInputs, hRng, hMeta);
  }

  public serializeInto(dest: Uint8Array): number {
    if (dest.byteLength < LAB_SNAPSHOT_BYTES) {
      throw new RangeError(`Lab snapshot buffer too small: ${dest.byteLength} B`);
    }
    const view = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    dest[8] = this.cfg.tickHz;
    dest[9] = this.cfg.playerCount;
    dest[10] = 0;
    dest[11] = 0;
    let off = 12;
    for (let i = 0; i < this.players.length; i += 1) {
      view.setInt32(off, this.players[i] ?? 0, true);
      off += 4;
    }
    for (let i = 0; i < this.orbs.length; i += 1) {
      view.setInt32(off, this.orbs[i] ?? 0, true);
      off += 4;
    }
    view.setInt32(off, this.score, true);
    off += 4;
    for (let i = 0; i < LAB_MAX_PLAYERS; i += 1) {
      dest[off + i] = this.held[i] ?? 0;
    }
    off += 4;
    const rngState = this.rng.getState();
    for (let i = 0; i < 4; i += 1) {
      view.setUint32(off + i * 4, rngState[i] ?? 0, true);
    }
    return LAB_SNAPSHOT_BYTES;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(LAB_SNAPSHOT_BYTES);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    if (bytes.byteLength < LAB_SNAPSHOT_BYTES) {
      throw new RangeError(`Lab snapshot too small: ${bytes.byteLength} B`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.seed = view.getUint32(0, true);
    this.tick = view.getUint32(4, true);
    this.cfg = decodeLabConfig(bytes, 8);
    let off = 12;
    for (let i = 0; i < this.players.length; i += 1) {
      this.players[i] = view.getInt32(off, true);
      off += 4;
    }
    for (let i = 0; i < this.orbs.length; i += 1) {
      this.orbs[i] = view.getInt32(off, true);
      off += 4;
    }
    this.score = view.getInt32(off, true);
    off += 4;
    for (let i = 0; i < LAB_MAX_PLAYERS; i += 1) {
      this.held[i] = bytes[off + i] ?? 0;
    }
    off += 4;
    this.rng.setState(
      view.getUint32(off, true),
      view.getUint32(off + 4, true),
      view.getUint32(off + 8, true),
      view.getUint32(off + 12, true),
    );
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(): PackedFrameMeta<null, LabHud> {
    const players: LabPlayerView[] = [];
    for (let i = 0; i < this.cfg.playerCount; i += 1) {
      const b = i * 4;
      players.push({
        slot: i + 1,
        xQ10: this.players[b] ?? 0,
        yQ10: this.players[b + 1] ?? 0,
        vxQ10: this.players[b + 2] ?? 0,
        vyQ10: this.players[b + 3] ?? 0,
      });
    }
    const orbs: LabOrbView[] = [];
    for (let i = 0; i < LAB_ORB_COUNT; i += 1) {
      orbs.push({
        xQ10: this.orbs[i * 2] ?? 0,
        yQ10: this.orbs[i * 2 + 1] ?? 0,
      });
    }
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: this.cfg.playerCount,
      worldVersion: 0,
      worldDelta: null,
      hud: { players, orbs, score: this.score },
      hashes: this.hash(),
    };
  }
}
