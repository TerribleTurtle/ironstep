import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import {
  FNV1A_OFFSET_BASIS, Prng, Q10_SCALE, clampInt, createCommandStreamCodec,
  createReplayCodec, createStateDigest, deriveSeed, fnv1aI32Array, fnv1aU32,
} from '@terribleturtles/ironstep/sim';
import type {
  BaseSimCommand, BaseSimConfig, PackedFrameMeta, SimModule, StateDigest,
} from '@terribleturtles/ironstep/sim';

export const ARENA_SIM_VERSION = '0.1.0' as const;
export const ARENA_TICK_HZ = 30 as const;
const ARENA_TILES = 32 as const;
const MAX_PLAYERS = 2 as const;
const MAX_COORD_Q10 = (ARENA_TILES - 1) * Q10_SCALE;
const MOVE_STEP_Q10 = 192 as const;
const CMD_INPUT = 1 as const;
// Snapshot layout: seed(4) + tick(4) + cfg(2) + held(2) + 7 x i32 SoA(28) + 4 x u32 PRNG(16) = 56 B.
const SNAPSHOT_BYTES = 56 as const;

export const INPUT_UP = 1 << 0;
export const INPUT_DOWN = 1 << 1;
export const INPUT_LEFT = 1 << 2;
export const INPUT_RIGHT = 1 << 3;

export interface ArenaConfig extends BaseSimConfig {
  readonly tickHz: 30;
  readonly playerCount: number;
}
export interface ArenaCmd extends BaseSimCommand {
  readonly mask: number;
}
export interface ArenaHud {
  readonly p1x: number;
  readonly p1y: number;
  readonly p2x: number;
  readonly p2y: number;
  readonly score: number;
}

export const DEFAULT_ARENA_CONFIG: ArenaConfig = Object.freeze({
  tickHz: ARENA_TICK_HZ,
  playerCount: 2,
});

export function createMoveCmd(playerId: number, mask: number, tick = 0): ArenaCmd {
  if (!Number.isInteger(playerId) || playerId < 1 || playerId > MAX_PLAYERS) {
    throw new RangeError(`Invalid arena playerId: ${String(playerId)} (expected 1..${MAX_PLAYERS})`);
  }
  if (!Number.isInteger(mask) || (mask & ~0x0f) !== 0) {
    throw new RangeError(`Invalid arena input mask: ${String(mask)} (expected integer in 0..15)`);
  }
  return { tick, seq: 0, playerId, kind: CMD_INPUT, mask };
}

export function encodeArenaConfig(cfg: ArenaConfig): Uint8Array {
  if (
    cfg.tickHz !== ARENA_TICK_HZ ||
    !Number.isInteger(cfg.playerCount) ||
    cfg.playerCount < 1 ||
    cfg.playerCount > MAX_PLAYERS
  ) {
    throw new RangeError(`Invalid arena config (${String(cfg.tickHz)} Hz, ${String(cfg.playerCount)}P)`);
  }
  return new Uint8Array([cfg.tickHz, cfg.playerCount]);
}

export function decodeArenaConfig(bytes: Uint8Array, offset = 0): ArenaConfig {
  if (!Number.isInteger(offset) || offset < 0 || bytes.byteLength - offset < 2) {
    throw new RangeError(`Truncated arena config at offset ${String(offset)} (len=${bytes.byteLength})`);
  }
  const hz = bytes[offset];
  const playerCount = bytes[offset + 1];
  if (hz !== ARENA_TICK_HZ || playerCount === undefined || playerCount < 1 || playerCount > MAX_PLAYERS) {
    throw new RangeError(`Invalid arena config (${String(hz)} Hz, ${String(playerCount)}P)`);
  }
  return { tickHz: ARENA_TICK_HZ, playerCount };
}

export const ARENA_CMD_CODEC = createCommandStreamCodec<ArenaConfig, ArenaCmd>({
  validateCommand(cmd, cfg) {
    const maxPlayerId = cfg?.playerCount ?? MAX_PLAYERS;
    if (
      !Number.isInteger(cmd.playerId) ||
      cmd.playerId < 1 ||
      cmd.playerId > maxPlayerId ||
      cmd.kind !== CMD_INPUT ||
      !Number.isInteger(cmd.mask) ||
      (cmd.mask & ~0x0f) !== 0
    ) {
      throw new RangeError(`Invalid command for player ${String(cmd.playerId)}`);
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

export const ARENA_REPLAY_CODEC = createReplayCodec<ArenaConfig, ArenaCmd>({
  encodeConfig: encodeArenaConfig,
  decodeConfig: decodeArenaConfig,
  fixedConfigByteLength: 2,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
});

export const ARENA_PROTOCOL = createLockstepProtocolCodec<ArenaConfig, ArenaCmd>({
  maxPlayers: MAX_PLAYERS,
  wsSubprotocol: 'ironstep-minimal.v1',
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: encodeArenaConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== 2) {
      throw new RangeError(`Expected 2-byte arena config, got ${bytes.byteLength}`);
    }
    return decodeArenaConfig(bytes, 0);
  },
  encodeCommandPacket: ARENA_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: ARENA_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: ARENA_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: ARENA_CMD_CODEC.decodeTickCommands,
});

export function inspectArenaSnapshotHeader(
  blob: Uint8Array,
  expectedSimVersion: string = ARENA_SIM_VERSION,
): {
  readonly seed: number;
  readonly tick: number;
  readonly config: ArenaConfig;
} {
  if (expectedSimVersion !== ARENA_SIM_VERSION) {
    throw new RangeError(
      `Arena snapshot simVersion mismatch: expected ${ARENA_SIM_VERSION}, got ${expectedSimVersion}`,
    );
  }
  if (blob.byteLength !== SNAPSHOT_BYTES) {
    throw new RangeError(
      `Invalid arena snapshot byteLength: expected ${SNAPSHOT_BYTES}, got ${blob.byteLength}`,
    );
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const config = decodeArenaConfig(blob, 8);
  return {
    seed: view.getUint32(0, true),
    tick: view.getUint32(4, true),
    config,
  };
}

export class ArenaSim implements SimModule<ArenaConfig, ArenaCmd, null, ArenaHud> {
  public readonly simVersion = ARENA_SIM_VERSION;
  private seed = 1;
  private cfg: ArenaConfig = DEFAULT_ARENA_CONFIG;
  private tick = 0;
  private branchId = 0;
  // SoA layout: [p1x, p1y, p2x, p2y, goalX, goalY, score]
  private readonly state = new Int32Array(7);
  private readonly held = new Uint8Array(MAX_PLAYERS);
  private rng = new Prng(1);

  public init(seed: number, config: ArenaConfig): void {
    encodeArenaConfig(config);
    this.seed = seed >>> 0;
    this.cfg = { tickHz: ARENA_TICK_HZ, playerCount: config.playerCount };
    this.tick = 0;
    this.branchId = 0;
    this.state.set([6 * Q10_SCALE, 16 * Q10_SCALE, 26 * Q10_SCALE, 16 * Q10_SCALE, 0, 0, 0]);
    this.held.fill(0);
    this.rng = new Prng(deriveSeed(this.seed, 0x474f414c));
    this.spawnGoal();
  }

  private spawnGoal(): void {
    this.state[4] = (4 + this.rng.nextInt(ARENA_TILES - 8)) * Q10_SCALE;
    this.state[5] = (4 + this.rng.nextInt(ARENA_TILES - 8)) * Q10_SCALE;
  }

  public setBranchId(branchId: number): void { this.branchId = branchId >>> 0; }
  public getTick(): number { return this.tick; }
  public getRenderBufferByteLength(): number { return 0; }
  public getMaxSnapshotByteLength(): number { return SNAPSHOT_BYTES; }

  public step(tick: number, commands: readonly ArenaCmd[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i++) {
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
        throw new RangeError(`Invalid arena command for player ${String(cmd.playerId)}`);
      }
      this.held[cmd.playerId - 1] = cmd.mask & 0x0f;
    }
    for (let p = 0; p < this.cfg.playerCount; p++) {
      const m = this.held[p] ?? 0;
      const dx = ((m & INPUT_RIGHT) !== 0 ? 1 : 0) - ((m & INPUT_LEFT) !== 0 ? 1 : 0);
      const dy = ((m & INPUT_DOWN) !== 0 ? 1 : 0) - ((m & INPUT_UP) !== 0 ? 1 : 0);
      const nx = clampInt((this.state[p * 2] ?? 0) + dx * MOVE_STEP_Q10, 0, MAX_COORD_Q10);
      const ny = clampInt((this.state[p * 2 + 1] ?? 0) + dy * MOVE_STEP_Q10, 0, MAX_COORD_Q10);
      this.state[p * 2] = nx;
      this.state[p * 2 + 1] = ny;
      if (Math.abs(nx - (this.state[4] ?? 0)) <= Q10_SCALE && Math.abs(ny - (this.state[5] ?? 0)) <= Q10_SCALE) {
        this.state[6] = ((this.state[6] ?? 0) + 1) | 0;
        this.spawnGoal();
      }
    }
  }

  public hash(): StateDigest {
    const h0 = fnv1aI32Array(this.state, 7, fnv1aU32(FNV1A_OFFSET_BASIS, this.tick));
    const h1 = fnv1aU32(fnv1aU32(FNV1A_OFFSET_BASIS, this.held[0] ?? 0), this.held[1] ?? 0);
    return createStateDigest(h0, h1, this.rng.getState()[0] ?? 0, 0, 0);
  }

  public serializeInto(target: Uint8Array): number {
    if (target.byteLength < SNAPSHOT_BYTES) {
      throw new RangeError(
        `Arena snapshot target buffer too small: ${target.byteLength} < ${SNAPSHOT_BYTES}`,
      );
    }
    const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    target[8] = this.cfg.tickHz;
    target[9] = this.cfg.playerCount;
    target[10] = (this.held[0] ?? 0) & 0x0f;
    target[11] = (this.held[1] ?? 0) & 0x0f;
    for (let i = 0; i < 7; i++) view.setInt32(12 + i * 4, this.state[i] ?? 0, true);
    const rngState = this.rng.getState();
    for (let i = 0; i < 4; i++) view.setUint32(40 + i * 4, rngState[i] ?? 0, true);
    return SNAPSHOT_BYTES;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(SNAPSHOT_BYTES);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    const header = inspectArenaSnapshotHeader(bytes);
    const h0 = bytes[10] ?? 0;
    const h1 = bytes[11] ?? 0;
    if (
      (h0 & ~0x0f) !== 0 ||
      (h1 & ~0x0f) !== 0 ||
      (header.config.playerCount === 1 && h1 !== 0)
    ) {
      throw new RangeError(`Invalid arena snapshot held masks (${h0}, ${h1})`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const coords: number[] = [];
    for (let i = 0; i < 6; i++) {
      const c = view.getInt32(12 + i * 4, true);
      if (c < 0 || c > MAX_COORD_Q10) {
        throw new RangeError(`Invalid arena snapshot coordinate[${i}]: ${c}`);
      }
      coords.push(c);
    }
    const score = view.getInt32(12 + 6 * 4, true);
    if (score < 0) {
      throw new RangeError(`Invalid arena snapshot score: ${score}`);
    }
    const s0 = view.getUint32(40, true);
    const s1 = view.getUint32(44, true);
    const s2 = view.getUint32(48, true);
    const s3 = view.getUint32(52, true);
    if ((s0 | s1 | s2 | s3) === 0) {
      throw new RangeError('Invalid arena snapshot all-zero PRNG state');
    }
    this.seed = header.seed;
    this.tick = header.tick;
    this.cfg = header.config;
    this.held[0] = h0;
    this.held[1] = header.config.playerCount === 1 ? 0 : h1;
    for (let i = 0; i < 6; i++) this.state[i] = coords[i] ?? 0;
    this.state[6] = score;
    this.rng.setState(s0, s1, s2, s3);
  }

  public deserialize(bytes: Uint8Array): void { this.deserializeInPlace(bytes); }

  public packRenderFrame(): PackedFrameMeta<null, ArenaHud> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: this.cfg.playerCount,
      worldVersion: 0,
      worldDelta: null,
      hud: {
        p1x: this.state[0] ?? 0,
        p1y: this.state[1] ?? 0,
        p2x: this.state[2] ?? 0,
        p2y: this.state[3] ?? 0,
        score: this.state[6] ?? 0,
      },
      hashes: this.hash(),
    };
  }
}
