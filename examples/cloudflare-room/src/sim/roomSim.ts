import {
  FNV1A_OFFSET_BASIS,
  Prng,
  Q10_SCALE,
  clampInt,
  createCommandStreamCodec,
  createReplayCodec,
  createStateDigest,
  deriveSeed,
  fnv1aI32Array,
  fnv1aU32,
} from '@terribleturtles/ironstep/sim';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';

export const ROOM_SIM_VERSION = '0.1.0' as const;
export const ROOM_TICK_HZ = 30 as const;
export const ROOM_MAX_PLAYERS = 2 as const;
const ARENA_TILES = 32 as const;
const MAX_COORD_Q10 = (ARENA_TILES - 1) * Q10_SCALE;
const MOVE_STEP_Q10 = 192 as const;
const CMD_INPUT = 1 as const;
// Snapshot: seed(4) + tick(4) + cfg(2) + held(2) + pos(4*4) + rng(4*4) = 44 B
export const ROOM_SNAPSHOT_BYTES = 44 as const;

export const INPUT_UP = 1 << 0;
export const INPUT_DOWN = 1 << 1;
export const INPUT_LEFT = 1 << 2;
export const INPUT_RIGHT = 1 << 3;

export interface RoomStarterConfig extends BaseSimConfig {
  readonly tickHz: 30;
  readonly playerCount: number;
}

export interface RoomStarterCmd extends BaseSimCommand {
  readonly mask: number;
}

export const DEFAULT_ROOM_STARTER_CONFIG: RoomStarterConfig = Object.freeze({
  tickHz: ROOM_TICK_HZ,
  playerCount: 2,
});

export function createMoveCmd(
  playerId: number,
  mask: number,
  tick = 0,
): RoomStarterCmd {
  if (!Number.isInteger(playerId) || playerId < 1 || playerId > ROOM_MAX_PLAYERS) {
    throw new RangeError(
      `Invalid playerId: ${String(playerId)} (expected 1..${ROOM_MAX_PLAYERS})`,
    );
  }
  if (!Number.isInteger(mask) || (mask & ~0x0f) !== 0) {
    throw new RangeError(`Invalid input mask: ${String(mask)} (expected 0..15)`);
  }
  return { tick, seq: 0, playerId, kind: CMD_INPUT, mask };
}

export function encodeRoomConfig(cfg: RoomStarterConfig): Uint8Array {
  if (
    cfg.tickHz !== ROOM_TICK_HZ ||
    !Number.isInteger(cfg.playerCount) ||
    cfg.playerCount < 1 ||
    cfg.playerCount > ROOM_MAX_PLAYERS
  ) {
    throw new RangeError(
      `Invalid room config (${String(cfg.tickHz)} Hz, ${String(cfg.playerCount)}P)`,
    );
  }
  return new Uint8Array([cfg.tickHz, cfg.playerCount]);
}

export function decodeRoomConfig(
  bytes: Uint8Array,
  offset = 0,
): RoomStarterConfig {
  if (!Number.isInteger(offset) || offset < 0 || bytes.byteLength - offset < 2) {
    throw new RangeError(`Truncated room config at offset ${String(offset)}`);
  }
  const tickHz = bytes[offset];
  const playerCount = bytes[offset + 1];
  if (
    tickHz !== ROOM_TICK_HZ ||
    playerCount === undefined ||
    playerCount < 1 ||
    playerCount > ROOM_MAX_PLAYERS
  ) {
    throw new RangeError(
      `Invalid room config (${String(tickHz)} Hz, ${String(playerCount)}P)`,
    );
  }
  return { tickHz: ROOM_TICK_HZ, playerCount };
}

export const ROOM_CMD_CODEC = createCommandStreamCodec<
  RoomStarterConfig,
  RoomStarterCmd
>({
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? ROOM_MAX_PLAYERS;
    if (
      !Number.isInteger(cmd.playerId) ||
      cmd.playerId < 1 ||
      cmd.playerId > maxP ||
      cmd.kind !== CMD_INPUT ||
      !Number.isInteger(cmd.mask) ||
      (cmd.mask & ~0x0f) !== 0
    ) {
      throw new RangeError(`Invalid room command for player ${String(cmd.playerId)}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeByte(cmd.mask & 0x0f);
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

export const ROOM_REPLAY_CODEC = createReplayCodec<
  RoomStarterConfig,
  RoomStarterCmd
>({
  encodeConfig: encodeRoomConfig,
  decodeConfig: decodeRoomConfig,
  fixedConfigByteLength: 2,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: ROOM_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: ROOM_CMD_CODEC.decodeReplayCommandStream,
});

export function inspectRoomSnapshotHeader(
  blob: Uint8Array,
  expectedSimVersion: string = ROOM_SIM_VERSION,
): {
  readonly seed: number;
  readonly tick: number;
  readonly config: RoomStarterConfig;
} {
  if (expectedSimVersion !== ROOM_SIM_VERSION) {
    throw new RangeError(
      `Snapshot simVersion mismatch: expected ${ROOM_SIM_VERSION}, got ${expectedSimVersion}`,
    );
  }
  if (blob.byteLength !== ROOM_SNAPSHOT_BYTES) {
    throw new RangeError(
      `Invalid snapshot byteLength: expected ${ROOM_SNAPSHOT_BYTES}, got ${blob.byteLength}`,
    );
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return {
    seed: view.getUint32(0, true),
    tick: view.getUint32(4, true),
    config: decodeRoomConfig(blob, 8),
  };
}

export class RoomStarterSim
  implements SimModule<RoomStarterConfig, RoomStarterCmd, null, undefined>
{
  public readonly simVersion = ROOM_SIM_VERSION;
  private seed = 1;
  private cfg: RoomStarterConfig = DEFAULT_ROOM_STARTER_CONFIG;
  private tick = 0;
  private branchId = 0;
  private readonly pos = new Int32Array(4);
  private readonly held = new Uint8Array(ROOM_MAX_PLAYERS);
  private rng = new Prng(1);

  public init(seed: number, config: RoomStarterConfig): void {
    encodeRoomConfig(config);
    this.seed = seed >>> 0;
    this.cfg = { tickHz: ROOM_TICK_HZ, playerCount: config.playerCount };
    this.tick = 0;
    this.branchId = 0;
    this.pos.set([6 * Q10_SCALE, 16 * Q10_SCALE, 26 * Q10_SCALE, 16 * Q10_SCALE]);
    this.held.fill(0);
    this.rng = new Prng(deriveSeed(this.seed, 'cf-starter'));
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
    return ROOM_SNAPSHOT_BYTES;
  }

  public step(tick: number, commands: readonly RoomStarterCmd[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (
        !Number.isInteger(cmd.playerId) ||
        cmd.playerId < 1 ||
        cmd.playerId > this.cfg.playerCount ||
        cmd.kind !== CMD_INPUT ||
        !Number.isInteger(cmd.mask) ||
        (cmd.mask & ~0x0f) !== 0
      ) {
        throw new RangeError(`Invalid command for player ${String(cmd.playerId)}`);
      }
      this.held[cmd.playerId - 1] = cmd.mask & 0x0f;
    }
    for (let p = 0; p < this.cfg.playerCount; p += 1) {
      const m = this.held[p] ?? 0;
      const dx = ((m & INPUT_RIGHT) !== 0 ? 1 : 0) - ((m & INPUT_LEFT) !== 0 ? 1 : 0);
      const dy = ((m & INPUT_DOWN) !== 0 ? 1 : 0) - ((m & INPUT_UP) !== 0 ? 1 : 0);
      this.pos[p * 2] = clampInt((this.pos[p * 2] ?? 0) + dx * MOVE_STEP_Q10, 0, MAX_COORD_Q10);
      this.pos[p * 2 + 1] = clampInt((this.pos[p * 2 + 1] ?? 0) + dy * MOVE_STEP_Q10, 0, MAX_COORD_Q10);
    }
  }

  public hash(): StateDigest {
    const h0 = fnv1aI32Array(this.pos, 4, fnv1aU32(FNV1A_OFFSET_BASIS, this.tick));
    const h1 = fnv1aU32(fnv1aU32(FNV1A_OFFSET_BASIS, this.held[0] ?? 0), this.held[1] ?? 0);
    return createStateDigest(h0, h1, this.rng.hash(), 0, 0);
  }

  public serializeInto(target: Uint8Array): number {
    if (target.byteLength < ROOM_SNAPSHOT_BYTES) {
      throw new RangeError(`Snapshot buffer too small: ${target.byteLength}`);
    }
    const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    target[8] = this.cfg.tickHz;
    target[9] = this.cfg.playerCount;
    target[10] = (this.held[0] ?? 0) & 0x0f;
    target[11] = (this.held[1] ?? 0) & 0x0f;
    for (let i = 0; i < 4; i += 1) {
      view.setInt32(12 + i * 4, this.pos[i] ?? 0, true);
    }
    const rngState = this.rng.getState();
    for (let i = 0; i < 4; i += 1) {
      view.setUint32(28 + i * 4, rngState[i] ?? 0, true);
    }
    return ROOM_SNAPSHOT_BYTES;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(ROOM_SNAPSHOT_BYTES);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    const header = inspectRoomSnapshotHeader(bytes);
    const h0 = bytes[10] ?? 0;
    const h1 = bytes[11] ?? 0;
    if ((h0 & ~0x0f) !== 0 || (h1 & ~0x0f) !== 0) {
      throw new RangeError(`Invalid held masks (${h0}, ${h1})`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const coords: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const c = view.getInt32(12 + i * 4, true);
      if (c < 0 || c > MAX_COORD_Q10) {
        throw new RangeError(`Invalid coordinate[${i}]: ${c}`);
      }
      coords.push(c);
    }
    const s0 = view.getUint32(28, true);
    const s1 = view.getUint32(32, true);
    const s2 = view.getUint32(36, true);
    const s3 = view.getUint32(40, true);
    if ((s0 | s1 | s2 | s3) === 0) {
      throw new RangeError('Invalid all-zero PRNG state');
    }
    this.seed = header.seed;
    this.tick = header.tick;
    this.cfg = header.config;
    this.held[0] = h0;
    this.held[1] = header.config.playerCount === 1 ? 0 : h1;
    for (let i = 0; i < 4; i += 1) {
      this.pos[i] = coords[i] ?? 0;
    }
    this.rng.setState(s0, s1, s2, s3);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(): PackedFrameMeta<null, undefined> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: this.cfg.playerCount,
      worldVersion: 0,
      worldDelta: null,
      hashes: this.hash(),
    };
  }
}
