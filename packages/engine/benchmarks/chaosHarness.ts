import { LockstepClient } from '../src/net/index.ts';
import type {
  CreateRtcPeerConnectionFn,
  LockstepClientAdapter,
  LockstepP2pOptions,
  LockstepSyncMode,
  RoomSocketConnection,
  RoomSocketHandlers,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from '../src/net/index.ts';
import {
  NODE_WS_READY_STATE_CLOSED,
  NODE_WS_READY_STATE_OPEN,
  NodeRoomServer,
  openNodeSqliteRoomPort,
} from '../src/node/index.ts';
import type { NodeWebSocketLike, RoomLockstepAdapter } from '../src/node/index.ts';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '../src/protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  CatchupSnapshotCompression,
  RoomBugBundle,
} from '../src/protocol/index.ts';
import { DirectSimHost } from '../src/runtime/index.ts';
import type { RuntimeScheduler, RuntimeTimerHandle } from '../src/runtime/index.ts';
import {
  BinaryReader,
  BinaryWriter,
  FNV1A_OFFSET_BASIS,
  Prng,
  Q10_SCALE,
  RepeatLastCommandPredictor,
  clampInt,
  createCommandStreamCodec,
  createReplayCodec,
  createStateDigest,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU32,
} from '../src/sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../src/sim/index.ts';
import { COST_OPEN, COST_WALL, FlowField, SpatialGrid } from '../src/spatial/index.ts';

export type ArenaTickHz = 20 | 30 | 60;
export type ArenaDigestSlotLabel = 'clock' | 'actors' | 'spatial' | 'scores' | 'meta';
export const ARENA_DIGEST_LABELS: readonly [
  ArenaDigestSlotLabel,
  ArenaDigestSlotLabel,
  ArenaDigestSlotLabel,
  ArenaDigestSlotLabel,
  ArenaDigestSlotLabel,
] = ['clock', 'actors', 'spatial', 'scores', 'meta'];

export const ARENA_MATCH_ACTIVE = LOCKSTEP_MATCH_ACTIVE;
export const ARENA_MATCH_COMPLETE = 1 as const;
export type ArenaMatchStatus = typeof ARENA_MATCH_ACTIVE | typeof ARENA_MATCH_COMPLETE;

export const ARENA_CMD_IMPULSE = 1 as const;
export const ARENA_CMD_TOGGLE_WALL = 2 as const;
export const ARENA_CMD_FINISH = 3 as const;

export const ARENA_SIM_VERSION = '0.1.0-chaos-arena';

export interface ArenaConfig extends BaseSimConfig {
  readonly tickHz: ArenaTickHz;
  readonly playerCount: number;
  readonly entityCount: number;
  readonly gridWidth: number;
  readonly gridHeight: number;
  readonly enableSpatial: boolean;
}

export interface ArenaCmd extends BaseSimCommand {
  readonly argA: number;
  readonly argB: number;
}

export interface ArenaJoinRequest extends BaseJoinRoomRequest {
  readonly tickHz?: ArenaTickHz;
  readonly entityCount?: number;
  readonly gridWidth?: number;
  readonly gridHeight?: number;
  readonly enableSpatial?: boolean;
}

export interface ArenaFaultHookContext {
  readonly tick: number;
  readonly posX: Int32Array;
  readonly posY: Int32Array;
  readonly playerScore: Int32Array;
}

export interface LargeGridScalingProfile {
  readonly label: string;
  readonly tickHz: ArenaTickHz;
  readonly gridSize: number;
  readonly entityCount: number;
  readonly obstaclePercent: number;
}

/**
 * Deterministic large-grid (`256x256`–`512x512`) and high-entity scaling
 * profiles run on `BenchmarkArenaSim` to measure tick CPU, raw vs. opt-in LZ4
 * catch-up snapshot sizes, and 10 Mbps 4G transfer times.
 */
export const LARGE_GRID_SCALING_PROFILES: readonly LargeGridScalingProfile[] = [
  {
    label: '256x256 · 10k entities @ 20 Hz',
    tickHz: 20,
    gridSize: 256,
    entityCount: 10_000,
    obstaclePercent: 12,
  },
  {
    label: '256x256 · 20k entities @ 20 Hz',
    tickHz: 20,
    gridSize: 256,
    entityCount: 20_000,
    obstaclePercent: 12,
  },
  {
    label: '512x512 · 10k entities @ 20 Hz',
    tickHz: 20,
    gridSize: 512,
    entityCount: 10_000,
    obstaclePercent: 12,
  },
  {
    label: '512x512 · 25k entities @ 20 Hz',
    tickHz: 20,
    gridSize: 512,
    entityCount: 25_000,
    obstaclePercent: 12,
  },
  {
    label: '512x512 · 25k entities @ 30 Hz',
    tickHz: 30,
    gridSize: 512,
    entityCount: 25_000,
    obstaclePercent: 12,
  },
] as const;

function isArenaTickHz(hz: number): hz is ArenaTickHz {
  return hz === 20 || hz === 30 || hz === 60;
}

export function encodeArenaConfig(cfg: ArenaConfig): Uint8Array {
  const w = new BinaryWriter(12);
  w.writeByte(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  w.writeU16LE(cfg.entityCount);
  w.writeU16LE(cfg.gridWidth);
  w.writeU16LE(cfg.gridHeight);
  w.writeByte(cfg.enableSpatial ? 1 : 0);
  return w.toUint8Array();
}

export function decodeArenaConfig(bytes: Uint8Array, byteOffset = 0): ArenaConfig {
  const r = new BinaryReader(bytes, byteOffset);
  const hz = r.readByte();
  if (!isArenaTickHz(hz)) {
    throw new RangeError(`Invalid ArenaConfig tickHz: ${hz}`);
  }
  const playerCount = r.readByte();
  const entityCount = r.readU16LE();
  const gridWidth = r.readU16LE();
  const gridHeight = r.readU16LE();
  const enableSpatial = r.readByte() === 1;
  return {
    tickHz: hz,
    playerCount,
    entityCount,
    gridWidth,
    gridHeight,
    enableSpatial,
  };
}

export function arenaConfigsEqual(a: ArenaConfig, b: ArenaConfig): boolean {
  return (
    a.tickHz === b.tickHz &&
    a.playerCount === b.playerCount &&
    a.entityCount === b.entityCount &&
    a.gridWidth === b.gridWidth &&
    a.gridHeight === b.gridHeight &&
    a.enableSpatial === b.enableSpatial
  );
}

export const ARENA_CMD_CODEC = createCommandStreamCodec<ArenaConfig, ArenaCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.argA);
    w.writeZigZagI32(cmd.argB);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const argA = r.readZigZagI32();
    const argB = r.readZigZagI32();
    return { tick, seq, playerId, kind, argA, argB };
  },
});

export const ARENA_PROTOCOL = createLockstepProtocolCodec<
  ArenaConfig,
  ArenaCmd,
  ArenaDigestSlotLabel,
  ArenaMatchStatus
>({
  maxPlayers: 4,
  digestSlotLabels: ARENA_DIGEST_LABELS,
  isValidMatchStatus: (raw): raw is ArenaMatchStatus =>
    raw === ARENA_MATCH_ACTIVE || raw === ARENA_MATCH_COMPLETE,
  encodeConfig: encodeArenaConfig,
  decodeConfig: decodeArenaConfig,
  encodeCommandPacket: ARENA_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: ARENA_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: ARENA_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: ARENA_CMD_CODEC.decodeTickCommands,
});

export const ARENA_REPLAY_CODEC = createReplayCodec<ArenaConfig, ArenaCmd>({
  encodeConfig: encodeArenaConfig,
  decodeConfig: decodeArenaConfig,
  configsEqual: arenaConfigsEqual,
  encodeCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
});

const SNAPSHOT_HEADER_BYTES = 48 as const;

/**
 * Deterministic genre-agnostic Q10 SoA simulation with optional `FlowField` and
 * `SpatialGrid` integration, zero-GC `serializeInto` / `deserializeInPlace`, and
 * 5-slot subsystem `StateDigest` hashing.
 */
export class BenchmarkArenaSim
  implements SimModule<ArenaConfig, ArenaCmd, null, ArenaMatchStatus>
{
  public readonly simVersion = ARENA_SIM_VERSION;

  private seed = 1;
  private cfg: ArenaConfig = {
    tickHz: 20,
    playerCount: 2,
    entityCount: 64,
    gridWidth: 32,
    gridHeight: 32,
    enableSpatial: true,
  };
  private tick = 0;
  private branchId = 0;
  private status: ArenaMatchStatus = ARENA_MATCH_ACTIVE;
  private wallToggleCount = 0;

  private posX = new Int32Array(0);
  private posY = new Int32Array(0);
  private velX = new Int32Array(0);
  private velY = new Int32Array(0);
  private readonly playerScore = new Int32Array(4);
  private readonly steerOut = new Int32Array(2);
  private readonly queryOut = new Int32Array(16);

  private flowField: FlowField | null = null;
  private spatialGrid: SpatialGrid | null = null;
  private wallMask = new Uint8Array(0);
  private flowDirty = false;
  private goalCellIndex = 0;
  private readonly faultHook: ((ctx: ArenaFaultHookContext) => void) | undefined;

  public constructor(faultHook?: (ctx: ArenaFaultHookContext) => void) {
    this.faultHook = faultHook;
  }

  public getMaxSnapshotByteLength(): number {
    return (
      SNAPSHOT_HEADER_BYTES +
      this.cfg.entityCount * 16 +
      (this.cfg.enableSpatial ? this.cfg.gridWidth * this.cfg.gridHeight : 0)
    );
  }

  public init(seed: number, config: ArenaConfig): void {
    this.seed = seed >>> 0;
    this.cfg = config;
    this.tick = 0;
    this.branchId = 0;
    this.status = ARENA_MATCH_ACTIVE;
    this.wallToggleCount = 0;
    this.playerScore.fill(0);

    const n = config.entityCount;
    this.posX = new Int32Array(n);
    this.posY = new Int32Array(n);
    this.velX = new Int32Array(n);
    this.velY = new Int32Array(n);

    const rng = new Prng(this.seed);
    const maxX = Math.max(2, config.gridWidth - 1) * Q10_SCALE;
    const maxY = Math.max(2, config.gridHeight - 1) * Q10_SCALE;
    for (let i = 0; i < n; i += 1) {
      this.posX[i] = rng.nextRange(Q10_SCALE, maxX);
      this.posY[i] = rng.nextRange(Q10_SCALE, maxY);
      this.velX[i] = rng.nextRange(-64, 65);
      this.velY[i] = rng.nextRange(-64, 65);
    }

    if (config.enableSpatial) {
      const cells = config.gridWidth * config.gridHeight;
      this.wallMask = new Uint8Array(cells);
      this.flowField = new FlowField(config.gridWidth, config.gridHeight);
      this.spatialGrid = new SpatialGrid(
        config.gridWidth,
        config.gridHeight,
        Math.max(1, n),
      );
      this.goalCellIndex =
        ((config.gridHeight >> 1) * config.gridWidth + (config.gridWidth >> 1)) | 0;
      this.rebuildFlowField();
    } else {
      this.wallMask = new Uint8Array(0);
      this.flowField = null;
      this.spatialGrid = null;
      this.flowDirty = false;
    }
  }

  private rebuildFlowField(): void {
    const ff = this.flowField;
    if (ff === null) return;
    const mask = this.wallMask;
    for (let i = 0; i < mask.byteLength; i += 1) {
      ff.costField[i] = mask[i] === 1 ? COST_WALL : COST_OPEN;
    }
    ff.compute([this.goalCellIndex]);
    this.flowDirty = false;
  }

  /**
   * Deterministically scatter `obstaclePercent` (0..100) obstacles across the
   * spatial wall mask (leaving the center goal cell unobstructed) and rebuild
   * the `FlowField`.
   */
  public seedObstacleMask(obstaclePercent: number): void {
    if (this.flowField === null) {
      return;
    }
    const pct = clampInt(obstaclePercent, 0, 100);
    const rng = new Prng((this.seed ^ 0x4f425354) >>> 0);
    const mask = this.wallMask;
    for (let i = 0; i < mask.byteLength; i += 1) {
      mask[i] = i !== this.goalCellIndex && rng.nextRange(0, 100) < pct ? 1 : 0;
    }
    this.rebuildFlowField();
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

  public step(tick: number, commands: readonly ArenaCmd[]): void {
    this.tick = tick >>> 0;
    const n = this.cfg.entityCount;
    const gw = this.cfg.gridWidth;
    const gh = this.cfg.gridHeight;
    const maxCoordX = Math.max(1, gw - 1) * Q10_SCALE;
    const maxCoordY = Math.max(1, gh - 1) * Q10_SCALE;

    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const slotIdx = clampInt(cmd.playerId - 1, 0, 3);
      if (cmd.kind === ARENA_CMD_IMPULSE) {
        this.playerScore[slotIdx] =
          ((this.playerScore[slotIdx] ?? 0) + Math.abs(cmd.argA) + Math.abs(cmd.argB) + 1) | 0;
        const targetIdx = slotIdx % Math.max(1, n);
        this.velX[targetIdx] = clampInt((this.velX[targetIdx] ?? 0) + cmd.argA, -512, 512);
        this.velY[targetIdx] = clampInt((this.velY[targetIdx] ?? 0) + cmd.argB, -512, 512);
      } else if (cmd.kind === ARENA_CMD_TOGGLE_WALL && this.flowField !== null) {
        const cx = clampInt(cmd.argA, 1, Math.max(1, gw - 2));
        const cy = clampInt(cmd.argB, 1, Math.max(1, gh - 2));
        const idx = cy * gw + cx;
        if (cx < gw && cy < gh && idx !== this.goalCellIndex) {
          const nextWall = this.wallMask[idx] === 1 ? 0 : 1;
          this.wallMask[idx] = nextWall;
          this.flowField.setCost(cx, cy, nextWall === 1 ? COST_WALL : COST_OPEN);
          this.wallToggleCount = (this.wallToggleCount + 1) | 0;
          this.flowDirty = true;
        }
      } else if (cmd.kind === ARENA_CMD_FINISH) {
        this.status = ARENA_MATCH_COMPLETE;
      }
    }

    if (this.flowDirty && this.flowField !== null) {
      this.flowField.updateDirty([this.goalCellIndex]);
      this.flowDirty = false;
    }

    const ff = this.flowField;
    const sg = this.spatialGrid;
    if (sg !== null && n > 0) {
      sg.rebuild(this.posX, this.posY, n);
    }

    const posX = this.posX;
    const posY = this.posY;
    const velX = this.velX;
    const velY = this.velY;
    const steerOut = this.steerOut;
    const queryOut = this.queryOut;
    const speedShift = this.cfg.tickHz === 60 ? 5 : this.cfg.tickHz === 30 ? 4 : 3;

    for (let i = 0; i < n; i += 1) {
      let vx = velX[i] ?? 0;
      let vy = velY[i] ?? 0;
      let px = posX[i] ?? 0;
      let py = posY[i] ?? 0;

      if (ff !== null) {
        const tx = clampInt(px >> 10, 0, gw - 1);
        const ty = clampInt(py >> 10, 0, gh - 1);
        if (ff.sampleVectorQ10(tx, ty, steerOut, 0)) {
          vx = ((vx * 7 + ((steerOut[0] ?? 0) >> speedShift)) >> 3) | 0;
          vy = ((vy * 7 + ((steerOut[1] ?? 0) >> speedShift)) >> 3) | 0;
        }
      }

      if (sg !== null) {
        const hits = sg.queryRadius(px, py, Q10_SCALE, posX, posY, queryOut);
        if (hits > 1) {
          const other = queryOut[0] === i ? (queryOut[1] ?? i) : (queryOut[0] ?? i);
          const dx = px - (posX[other] ?? px);
          const dy = py - (posY[other] ?? py);
          vx = (vx + (dx >= 0 ? 4 : -4)) | 0;
          vy = (vy + (dy >= 0 ? 4 : -4)) | 0;
        }
      }

      px = clampInt((px + vx) | 0, 0, maxCoordX);
      py = clampInt((py + vy) | 0, 0, maxCoordY);
      if (px === 0 || px === maxCoordX) vx = -vx;
      if (py === 0 || py === maxCoordY) vy = -vy;

      posX[i] = px;
      posY[i] = py;
      velX[i] = vx;
      velY[i] = vy;
    }

    if (this.faultHook !== undefined) {
      this.faultHook({
        tick: this.tick,
        posX: this.posX,
        posY: this.posY,
        playerScore: this.playerScore,
      });
    }
  }

  public hash(): StateDigest {
    let hClock = fnv1aU32(FNV1A_OFFSET_BASIS, this.tick);
    hClock = fnv1aU32(hClock, this.seed);
    hClock = fnv1aU32(hClock, this.status);

    let hActors = fnv1aI32Array(this.posX, this.posX.length, FNV1A_OFFSET_BASIS);
    hActors = fnv1aI32Array(this.posY, this.posY.length, hActors);
    hActors = fnv1aI32Array(this.velX, this.velX.length, hActors);
    hActors = fnv1aI32Array(this.velY, this.velY.length, hActors);

    let hSpatial = fnv1aU32(FNV1A_OFFSET_BASIS, this.wallToggleCount >>> 0);
    if (this.flowField !== null) {
      hSpatial = fnv1aU32(hSpatial, this.flowField.hash());
    }

    const hScores = fnv1aI32Array(this.playerScore, 4, FNV1A_OFFSET_BASIS);

    let hMeta = fnv1aU32(FNV1A_OFFSET_BASIS, this.cfg.tickHz);
    hMeta = fnv1aU32(hMeta, this.cfg.entityCount);
    hMeta = fnv1aI32(hMeta, this.cfg.gridWidth);
    hMeta = fnv1aI32(hMeta, this.cfg.gridHeight);

    return createStateDigest(hClock, hActors, hSpatial, hScores, hMeta);
  }

  public serializeInto(dest: Uint8Array): number {
    const wallBytes = this.cfg.enableSpatial ? this.wallMask.byteLength : 0;
    const needed = SNAPSHOT_HEADER_BYTES + this.cfg.entityCount * 16 + wallBytes;
    if (dest.byteLength < needed) {
      throw new RangeError(`Snapshot buffer too small: ${dest.byteLength} < ${needed}`);
    }
    const dv = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    dv.setUint32(0, this.seed, true);
    dv.setUint32(4, this.tick, true);
    dv.setUint32(8, this.branchId, true);
    dv.setUint8(12, this.cfg.tickHz);
    dv.setUint8(13, this.cfg.playerCount);
    dv.setUint16(14, this.cfg.entityCount, true);
    dv.setUint16(16, this.cfg.gridWidth, true);
    dv.setUint16(18, this.cfg.gridHeight, true);
    dv.setUint8(20, this.cfg.enableSpatial ? 1 : 0);
    dv.setUint8(21, this.status);
    dv.setUint16(22, 0, true);
    dv.setUint32(24, this.wallToggleCount >>> 0, true);
    dv.setUint32(28, wallBytes >>> 0, true);
    dv.setInt32(32, this.playerScore[0] ?? 0, true);
    dv.setInt32(36, this.playerScore[1] ?? 0, true);
    dv.setInt32(40, this.playerScore[2] ?? 0, true);
    dv.setInt32(44, this.playerScore[3] ?? 0, true);

    let offset = SNAPSHOT_HEADER_BYTES;
    const n = this.cfg.entityCount;
    for (let i = 0; i < n; i += 1) {
      dv.setInt32(offset, this.posX[i] ?? 0, true);
      dv.setInt32(offset + 4, this.posY[i] ?? 0, true);
      dv.setInt32(offset + 8, this.velX[i] ?? 0, true);
      dv.setInt32(offset + 12, this.velY[i] ?? 0, true);
      offset += 16;
    }
    if (wallBytes > 0) {
      dest.set(this.wallMask, offset);
      offset += wallBytes;
    }
    return offset;
  }

  public serialize(): Uint8Array {
    const buf = new Uint8Array(this.getMaxSnapshotByteLength());
    const written = this.serializeInto(buf);
    return buf.subarray(0, written);
  }

  public deserializeInPlace(src: Uint8Array): void {
    if (src.byteLength < SNAPSHOT_HEADER_BYTES) {
      throw new RangeError(`Snapshot too short: ${src.byteLength}`);
    }
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    const seed = dv.getUint32(0, true);
    const tick = dv.getUint32(4, true);
    const branchId = dv.getUint32(8, true);
    const hz = dv.getUint8(12);
    if (!isArenaTickHz(hz)) {
      throw new RangeError(`Invalid snapshot tickHz: ${hz}`);
    }
    const playerCount = dv.getUint8(13);
    const entityCount = dv.getUint16(14, true);
    const gridWidth = dv.getUint16(16, true);
    const gridHeight = dv.getUint16(18, true);
    const enableSpatial = dv.getUint8(20) === 1;
    const statusRaw = dv.getUint8(21);
    const wallToggleCount = dv.getUint32(24, true);
    const wallBytes = dv.getUint32(28, true);

    const nextCfg: ArenaConfig = {
      tickHz: hz,
      playerCount,
      entityCount,
      gridWidth,
      gridHeight,
      enableSpatial,
    };
    const sameShape =
      this.posX.length === entityCount &&
      this.cfg.gridWidth === gridWidth &&
      this.cfg.gridHeight === gridHeight &&
      this.cfg.enableSpatial === enableSpatial;

    if (!sameShape) {
      this.init(seed, nextCfg);
    }

    this.seed = seed;
    this.tick = tick;
    this.branchId = branchId;
    this.cfg = nextCfg;
    this.status = statusRaw === ARENA_MATCH_COMPLETE ? ARENA_MATCH_COMPLETE : ARENA_MATCH_ACTIVE;
    this.wallToggleCount = wallToggleCount;
    this.playerScore[0] = dv.getInt32(32, true);
    this.playerScore[1] = dv.getInt32(36, true);
    this.playerScore[2] = dv.getInt32(40, true);
    this.playerScore[3] = dv.getInt32(44, true);

    let offset = SNAPSHOT_HEADER_BYTES;
    for (let i = 0; i < entityCount; i += 1) {
      this.posX[i] = dv.getInt32(offset, true);
      this.posY[i] = dv.getInt32(offset + 4, true);
      this.velX[i] = dv.getInt32(offset + 8, true);
      this.velY[i] = dv.getInt32(offset + 12, true);
      offset += 16;
    }

    if (enableSpatial && wallBytes > 0) {
      const slice = src.subarray(offset, offset + wallBytes);
      let changed = !sameShape;
      if (!changed) {
        for (let i = 0; i < wallBytes; i += 1) {
          if (this.wallMask[i] !== slice[i]) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        this.wallMask.set(slice);
        this.rebuildFlowField();
      }
    }
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(): PackedFrameMeta<null, ArenaMatchStatus> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: this.cfg.entityCount,
      worldVersion: 1,
      worldDelta: null,
      hud: this.status,
      hashes: this.hash(),
    };
  }
}

export function inspectArenaSnapshotHeader(blob: Uint8Array): {
  readonly seed: number;
  readonly tick: number;
  readonly config: ArenaConfig;
} {
  if (blob.byteLength < SNAPSHOT_HEADER_BYTES) {
    throw new RangeError(`Arena snapshot header too short: ${blob.byteLength}`);
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const seed = dv.getUint32(0, true);
  const tick = dv.getUint32(4, true);
  const hz = dv.getUint8(12);
  if (!isArenaTickHz(hz)) {
    throw new RangeError(`Invalid arena snapshot tickHz: ${hz}`);
  }
  return {
    seed,
    tick,
    config: {
      tickHz: hz,
      playerCount: dv.getUint8(13),
      entityCount: dv.getUint16(14, true),
      gridWidth: dv.getUint16(16, true),
      gridHeight: dv.getUint16(18, true),
      enableSpatial: dv.getUint8(20) === 1,
    },
  };
}

export function parseArenaJoinRequest(rawBody: unknown): ArenaJoinRequest {
  const base = parseBaseJoinRoomRequest(rawBody);
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    return base;
  }
  const rec: Record<string, unknown> = Object.fromEntries(Object.entries(rawBody));
  const rawHz = rec['tickHz'];
  const rawEntities = rec['entityCount'];
  const rawW = rec['gridWidth'];
  const rawH = rec['gridHeight'];
  const rawSpatial = rec['enableSpatial'];
  return {
    ...base,
    ...(typeof rawHz === 'number' && isArenaTickHz(rawHz) ? { tickHz: rawHz } : {}),
    ...(typeof rawEntities === 'number' && Number.isInteger(rawEntities)
      ? { entityCount: clampInt(rawEntities, 1, 50_000) }
      : {}),
    ...(typeof rawW === 'number' && Number.isInteger(rawW)
      ? { gridWidth: clampInt(rawW, 8, 512) }
      : {}),
    ...(typeof rawH === 'number' && Number.isInteger(rawH)
      ? { gridHeight: clampInt(rawH, 8, 512) }
      : {}),
    ...(typeof rawSpatial === 'boolean' ? { enableSpatial: rawSpatial } : {}),
  };
}

export function createArenaServerAdapter(
  defaultConfig: ArenaConfig,
  nowMs?: () => number,
): RoomLockstepAdapter<
  ArenaConfig,
  ArenaCmd,
  ArenaJoinRequest,
  ArenaDigestSlotLabel,
  ArenaMatchStatus,
  never,
  NodeWebSocketLike
> {
  return {
    simVersion: ARENA_SIM_VERSION,
    activeMatchStatus: ARENA_MATCH_ACTIVE,
    defaultTickHz: defaultConfig.tickHz,
    protocol: ARENA_PROTOCOL,
    ...(nowMs !== undefined ? { nowMs } : {}),
    createDefaultConfig: () => defaultConfig,
    createRoomConfig: (req) => ({
      tickHz: req.tickHz ?? defaultConfig.tickHz,
      playerCount: req.playerCount ?? defaultConfig.playerCount,
      entityCount: req.entityCount ?? defaultConfig.entityCount,
      gridWidth: req.gridWidth ?? defaultConfig.gridWidth,
      gridHeight: req.gridHeight ?? defaultConfig.gridHeight,
      enableSpatial: req.enableSpatial ?? defaultConfig.enableSpatial,
    }),
    configsEqual: arenaConfigsEqual,
    getPlayerCount: (cfg) => cfg.playerCount,
    stampIngressCommand: (cmd, tick, seq, slot) => ({
      ...cmd,
      tick,
      seq,
      playerId: slot,
    }),
    inspectSnapshotHeader: inspectArenaSnapshotHeader,
    encodeReplayCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
  };
}

export function createArenaClientAdapter(
  defaultConfig: ArenaConfig,
): LockstepClientAdapter<
  ArenaConfig,
  ArenaCmd,
  ArenaDigestSlotLabel,
  ArenaMatchStatus
> {
  return {
    activeMatchStatus: ARENA_MATCH_ACTIVE,
    defaultTickHz: defaultConfig.tickHz,
    protocol: ARENA_PROTOCOL,
    replayCodec: ARENA_REPLAY_CODEC,
    simVersion: ARENA_SIM_VERSION,
    createDefaultConfig: () => defaultConfig,
  };
}

export async function flushAsync(rounds = 2): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Deterministic virtual-clock scheduler shared across `NodeRoomServer`,
 * `DirectSimHost`, `LockstepClient`, `PacketImpairmentProxy`, and `ImpairedRtcFabric`.
 */
export class VirtualClockScheduler implements RuntimeScheduler {
  public currentMs = 1_000;
  private nextId = 1;
  private readonly timers = new Map<number, { readonly dueMs: number; readonly cb: () => void }>();

  public now(): number {
    return this.currentMs;
  }

  public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    this.timers.set(id, { dueMs: this.currentMs + safeDelay, cb: callback });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public setTimer(callback: () => void, delayMs: number): unknown {
    return this.setTimeout(callback, delayMs).id;
  }

  public clearTimer(handle: unknown): void {
    if (typeof handle === 'number') {
      this.timers.delete(handle);
    }
  }

  public scheduleTimeout(cb: () => void, delayMs: number): () => void {
    const handle = this.setTimeout(cb, delayMs);
    return () => this.clearTimeout(handle);
  }

  public scheduleInterval(cb: () => void, intervalMs: number): () => void {
    let active = true;
    let handle: RuntimeTimerHandle | null = null;
    const arm = (): void => {
      if (!active) return;
      handle = this.setTimeout(() => {
        if (!active) return;
        cb();
        arm();
      }, intervalMs);
    };
    arm();
    return () => {
      active = false;
      if (handle !== null) {
        this.clearTimeout(handle);
        handle = null;
      }
    };
  }

  public advanceBy(ms: number): void {
    const target = this.currentMs + Math.max(0, ms);
    while (true) {
      let nextId: number | null = null;
      let nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (
          entry.dueMs <= target &&
          (entry.dueMs < nextDue || (entry.dueMs === nextDue && (nextId === null || id < nextId)))
        ) {
          nextDue = entry.dueMs;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId);
      this.timers.delete(nextId);
      if (entry !== undefined) {
        this.currentMs = entry.dueMs;
        entry.cb();
      }
    }
    this.currentMs = target;
  }

  public async advanceByAsync(ms: number, sliceMs = 20): Promise<void> {
    let remaining = Math.max(0, ms);
    const step = Math.max(1, sliceMs);
    while (remaining > 0) {
      const chunk = Math.min(step, remaining);
      this.advanceBy(chunk);
      await flushAsync(1);
      remaining -= chunk;
    }
  }
}

export interface PeerLinkImpairment {
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly p2pLossRate?: number;
}

export interface NetworkTrafficCounters {
  wsC2sFrames: number;
  wsC2sBytes: number;
  wsS2cFrames: number;
  wsS2cBytes: number;
  p2pFramesSent: number;
  p2pBytesSent: number;
  p2pFramesDelivered: number;
  p2pBytesDelivered: number;
  p2pFramesDropped: number;
}

export function createTrafficCounters(): NetworkTrafficCounters {
  return {
    wsC2sFrames: 0,
    wsC2sBytes: 0,
    wsS2cFrames: 0,
    wsS2cBytes: 0,
    p2pFramesSent: 0,
    p2pBytesSent: 0,
    p2pFramesDelivered: 0,
    p2pBytesDelivered: 0,
    p2pFramesDropped: 0,
  };
}

interface ActiveWsLink {
  readonly peerKey: string;
  readonly clientClose: (code: number, reason: string) => void;
  readonly serverForceClose: (code: number, reason: string) => void;
}

/**
 * Deterministic TCP-ordered WebSocket impairment proxy with per-peer RTT, jitter,
 * burst stalls, forced mid-match socket drops, and exact byte/frame accounting.
 */
export class PacketImpairmentProxy {
  private readonly clock: VirtualClockScheduler;
  private readonly rng: Prng;
  public readonly counters: NetworkTrafficCounters;
  private readonly profiles = new Map<string, PeerLinkImpairment>();
  private readonly stallUntilMs = new Map<string, number>();
  private readonly activeLinks = new Map<string, ActiveWsLink>();

  public constructor(
    clock: VirtualClockScheduler,
    seed: number,
    counters: NetworkTrafficCounters = createTrafficCounters(),
  ) {
    this.clock = clock;
    this.rng = new Prng(seed);
    this.counters = counters;
  }

  public setProfile(peerKey: string, profile: PeerLinkImpairment): void {
    this.profiles.set(peerKey, profile);
  }

  public triggerBurstStall(peerKey: string, durationMs: number): void {
    const until = this.clock.now() + Math.max(0, durationMs);
    const prev = this.stallUntilMs.get(peerKey) ?? 0;
    this.stallUntilMs.set(peerKey, Math.max(prev, until));
  }

  public forceDropSocket(peerKey: string, code = 1006, reason = 'chaos-drop'): boolean {
    const link = this.activeLinks.get(peerKey);
    if (link === undefined) return false;
    this.activeLinks.delete(peerKey);
    link.serverForceClose(code, reason);
    link.clientClose(code, reason);
    return true;
  }

  private sampleOneWayDelayMs(peerKey: string): number {
    const profile = this.profiles.get(peerKey) ?? { rttMs: 0, jitterMs: 0 };
    const halfRtt = Math.max(0, profile.rttMs) * 0.5;
    const jitter =
      profile.jitterMs > 0 ? this.rng.nextRange(0, Math.trunc(profile.jitterMs) + 1) : 0;
    const stallUntil = this.stallUntilMs.get(peerKey) ?? 0;
    const baseArrival = this.clock.now() + halfRtt + jitter;
    return Math.max(0, Math.max(baseArrival, stallUntil) - this.clock.now());
  }

  public createOpenSocketFn<
    TConfig extends BaseSimConfig,
    TCmd extends BaseSimCommand,
    TJoinReq extends BaseJoinRoomRequest,
    TSlotLabel extends string,
    TMatchStatus extends number,
  >(
    peerKey: string,
    server: NodeRoomServer<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus>,
    baseOrigin: string,
  ): (
    url: string,
    protocols: readonly string[],
    handlers: RoomSocketHandlers,
  ) => RoomSocketConnection {
    return (url, protocols, handlers) => {
      const parsed = new URL(url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:'));
      const match = /^\/api\/rooms\/([^/]+)\/ws$/.exec(parsed.pathname);
      const roomId = match?.[1] ?? '';

      let serverReadyState: number = NODE_WS_READY_STATE_OPEN;
      let clientOpen = false;
      let clientClosed = false;
      let lastUplinkDeliverMs = this.clock.now();
      let lastDownlinkDeliverMs = this.clock.now();
      const pendingC2s: (Uint8Array | string)[] = [];
      const pendingS2c: (Uint8Array | string)[] = [];
      const serverListeners = new Map<string, ((...args: readonly unknown[]) => void)[]>();

      const emitServer = (event: string, ...args: readonly unknown[]): void => {
        const list = serverListeners.get(event);
        if (list === undefined) return;
        for (let i = 0; i < list.length; i += 1) {
          list[i]?.(...args);
        }
      };

      const scheduleDownlink = (payload: Uint8Array | string): void => {
        const cloned = typeof payload === 'string' ? payload : payload.slice();
        const byteLen =
          typeof cloned === 'string' ? cloned.length : cloned.byteLength;
        this.counters.wsS2cFrames += 1;
        this.counters.wsS2cBytes += byteLen;

        const desiredDeliverAt = this.clock.now() + this.sampleOneWayDelayMs(peerKey);
        const deliverAt = Math.max(desiredDeliverAt, lastDownlinkDeliverMs);
        lastDownlinkDeliverMs = deliverAt;
        const delay = Math.max(0, deliverAt - this.clock.now());
        this.clock.setTimeout(() => {
          if (clientClosed) return;
          if (clientOpen) {
            handlers.onMessage(cloned);
          } else {
            pendingS2c.push(cloned);
          }
        }, delay);
      };

      const scheduleUplink = (payload: Uint8Array | string): void => {
        const cloned = typeof payload === 'string' ? payload : payload.slice();
        const byteLen =
          typeof cloned === 'string' ? cloned.length : cloned.byteLength;
        this.counters.wsC2sFrames += 1;
        this.counters.wsC2sBytes += byteLen;

        const desiredDeliverAt = this.clock.now() + this.sampleOneWayDelayMs(peerKey);
        const deliverAt = Math.max(desiredDeliverAt, lastUplinkDeliverMs);
        lastUplinkDeliverMs = deliverAt;
        const delay = Math.max(0, deliverAt - this.clock.now());
        this.clock.setTimeout(() => {
          if (serverReadyState !== NODE_WS_READY_STATE_OPEN) return;
          emitServer('message', cloned);
        }, delay);
      };

      const clock = this.clock;
      const activeLinks = this.activeLinks;
      const sampleDelay = (): number => this.sampleOneWayDelayMs(peerKey);

      const serverSocket: NodeWebSocketLike = {
        get readyState() {
          return serverReadyState;
        },
        send(data: Uint8Array | string) {
          if (serverReadyState !== NODE_WS_READY_STATE_OPEN) return;
          scheduleDownlink(data);
        },
        close(code = 1000, reason = '') {
          if (serverReadyState === NODE_WS_READY_STATE_CLOSED) return;
          serverReadyState = NODE_WS_READY_STATE_CLOSED;
          const deliverAt = Math.max(
            clock.now() + sampleDelay(),
            lastDownlinkDeliverMs,
          );
          lastDownlinkDeliverMs = deliverAt;
          clock.setTimeout(() => {
            if (clientClosed) return;
            clientClosed = true;
            clientOpen = false;
            handlers.onClose(code, reason);
          }, Math.max(0, deliverAt - clock.now()));
        },
        on(event: string, listener: (...args: readonly unknown[]) => void) {
          const list = serverListeners.get(event) ?? [];
          list.push(listener);
          serverListeners.set(event, list);
          return serverSocket;
        },
      };

      const closeClientImmediately = (code: number, reason: string): void => {
        if (clientClosed) return;
        clientClosed = true;
        clientOpen = false;
        handlers.onClose(code, reason);
      };

      const closeServerImmediately = (code: number, reason: string): void => {
        if (serverReadyState === NODE_WS_READY_STATE_CLOSED) return;
        serverReadyState = NODE_WS_READY_STATE_CLOSED;
        emitServer('close', code, reason);
      };

      activeLinks.set(peerKey, {
        peerKey,
        clientClose: closeClientImmediately,
        serverForceClose: closeServerImmediately,
      });

      const protocolHeader = protocols.join(', ');
      void server
        .withWsUpgrade(
          roomId,
          {
            protocolHeader,
            originHeader: baseOrigin,
            expectedOrigin: baseOrigin,
            remoteIp: '127.0.0.1',
          },
          () => (clientClosed ? null : serverSocket),
        )
        .then((res) => {
          if (clientClosed) return;
          if (!res.accepted) {
            closeClientImmediately(1008, res.error);
            return;
          }
          const openDelay = sampleDelay();
          clock.setTimeout(() => {
            if (clientClosed) return;
            clientOpen = true;
            handlers.onOpen();
            while (pendingS2c.length > 0 && !clientClosed) {
              const msg = pendingS2c.shift();
              if (msg !== undefined) handlers.onMessage(msg);
            }
            while (pendingC2s.length > 0 && serverReadyState === NODE_WS_READY_STATE_OPEN) {
              const msg = pendingC2s.shift();
              if (msg !== undefined) scheduleUplink(msg);
            }
          }, openDelay);
        });

      return {
        send(data: Uint8Array | string) {
          if (clientClosed) return;
          if (!clientOpen) {
            pendingC2s.push(typeof data === 'string' ? data : data.slice());
            return;
          }
          scheduleUplink(data);
        },
        close(code = 1000, reason = '') {
          if (clientClosed) return;
          clientClosed = true;
          clientOpen = false;
          activeLinks.delete(peerKey);
          const delay = sampleDelay();
          clock.setTimeout(() => {
            closeServerImmediately(code, reason);
          }, delay);
        },
      };
    };
  }
}

class ImpairedDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readonly init: RtcDataChannelInitLike | undefined;
  public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  public binaryType = 'arraybuffer';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  public peer: ImpairedDataChannel | null = null;
  public readonly ownerSlot: number;
  public remoteSlot = 0;
  private readonly fabric: ImpairedRtcFabric;

  public constructor(
    fabric: ImpairedRtcFabric,
    ownerSlot: number,
    label: string,
    init?: RtcDataChannelInitLike,
  ) {
    this.fabric = fabric;
    this.ownerSlot = ownerSlot;
    this.label = label;
    this.init = init;
  }

  public open(): void {
    if (this.readyState === 'closed' || this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  public send(data: Uint8Array): void {
    if (this.readyState !== 'open') {
      throw new Error('ImpairedDataChannel not open');
    }
    const remote = this.peer;
    if (remote === null) return;
    this.fabric.routeDatagram(this.ownerSlot, this.remoteSlot, data.slice(), remote);
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class ImpairedPeerConnection implements RtcPeerConnectionLike {
  public readonly id: number;
  public readonly ownerSlot: number;
  public readonly iceServers: readonly RtcIceServerConfig[];
  public connectionState = 'new';
  public iceConnectionState = 'new';
  public onicecandidate:
    | ((event: { readonly candidate: RtcIceCandidateLike | null }) => void)
    | null = null;
  public ondatachannel:
    | ((event: { readonly channel: RtcDataChannelLike }) => void)
    | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public localChannel: ImpairedDataChannel | null = null;
  public remoteDesc: RtcSessionDescriptionLike | null = null;
  public localDesc: RtcSessionDescriptionLike | null = null;
  public closed = false;
  public remoteSlot = 0;

  private readonly fabric: ImpairedRtcFabric;

  public constructor(
    fabric: ImpairedRtcFabric,
    id: number,
    ownerSlot: number,
    iceServers: readonly RtcIceServerConfig[],
  ) {
    this.fabric = fabric;
    this.id = id;
    this.ownerSlot = ownerSlot;
    this.iceServers = iceServers;
  }

  public createDataChannel(
    label: string,
    init?: RtcDataChannelInitLike,
  ): RtcDataChannelLike {
    const dc = new ImpairedDataChannel(this.fabric, this.ownerSlot, label, init);
    this.localChannel = dc;
    return dc;
  }

  public async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'offer', sdp: `offer:${this.id}:${this.ownerSlot}` };
  }

  public async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'answer', sdp: `answer:${this.id}:${this.ownerSlot}` };
  }

  public async setLocalDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    this.localDesc = desc;
    this.onicecandidate?.({
      candidate: {
        candidate: `candidate:host-${this.id} 1 udp 2122260223 127.0.0.1 5000${this.id} typ host`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });
  }

  public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    this.remoteDesc = desc;
    const parts = desc.sdp.split(':');
    const remoteId = Number.parseInt(parts[1] ?? '0', 10);
    const remoteSlot = Number.parseInt(parts[2] ?? '0', 10);
    if (remoteSlot > 0) {
      this.remoteSlot = remoteSlot;
    }
    if (desc.type === 'answer') {
      const remotePc = this.fabric.getConnection(remoteId);
      if (remotePc !== undefined) {
        this.fabric.maybeConnectPair(this, remotePc);
      }
    }
  }

  public async addIceCandidate(_candidate: RtcIceCandidateLike): Promise<void> {
    if (this.remoteDesc === null) {
      throw new Error('addIceCandidate called before setRemoteDescription');
    }
  }

  public failIce(): void {
    if (this.closed) return;
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    this.localChannel?.close();
  }
}

/**
 * Deterministic unordered WebRTC DataChannel fabric with per-peer RTT, jitter
 * (allowing out-of-order datagram arrivals), 0–15% packet loss, burst stalls,
 * NAT pair blocking, and mid-match ICE failure injection.
 */
export class ImpairedRtcFabric {
  private readonly clock: VirtualClockScheduler;
  private readonly rng: Prng;
  public readonly counters: NetworkTrafficCounters;
  private nextId = 1;
  private readonly connections = new Map<number, ImpairedPeerConnection>();
  private readonly profilesBySlot = new Map<number, PeerLinkImpairment>();
  private readonly stallUntilBySlot = new Map<number, number>();
  private readonly blockedPairs = new Set<string>();
  private readonly connectionsBySlot = new Map<number, ImpairedPeerConnection[]>();

  public constructor(
    clock: VirtualClockScheduler,
    seed: number,
    counters: NetworkTrafficCounters = createTrafficCounters(),
  ) {
    this.clock = clock;
    this.rng = new Prng(seed);
    this.counters = counters;
  }

  private pairKey(a: number, b: number): string {
    return a < b ? `${a}-${b}` : `${b}-${a}`;
  }

  public setSlotProfile(slot: number, profile: PeerLinkImpairment): void {
    this.profilesBySlot.set(slot, profile);
  }

  public triggerSlotStall(slot: number, durationMs: number): void {
    const until = this.clock.now() + Math.max(0, durationMs);
    const prev = this.stallUntilBySlot.get(slot) ?? 0;
    this.stallUntilBySlot.set(slot, Math.max(prev, until));
  }

  public blockPair(slotA: number, slotB: number): void {
    this.blockedPairs.add(this.pairKey(slotA, slotB));
  }

  public failPairIce(slotA: number, slotB: number): number {
    let failedCount = 0;
    const listA = this.connectionsBySlot.get(slotA) ?? [];
    for (const pc of listA) {
      if (pc.remoteSlot === slotB && !pc.closed) {
        pc.failIce();
        failedCount += 1;
      }
    }
    const listB = this.connectionsBySlot.get(slotB) ?? [];
    for (const pc of listB) {
      if (pc.remoteSlot === slotA && !pc.closed) {
        pc.failIce();
        failedCount += 1;
      }
    }
    return failedCount;
  }

  public getConnection(id: number): ImpairedPeerConnection | undefined {
    return this.connections.get(id);
  }

  public createFactoryForSlot(slot: number): CreateRtcPeerConnectionFn {
    return (iceServers) => {
      const id = this.nextId++;
      const pc = new ImpairedPeerConnection(this, id, slot, iceServers);
      this.connections.set(id, pc);
      const list = this.connectionsBySlot.get(slot) ?? [];
      list.push(pc);
      this.connectionsBySlot.set(slot, list);
      return pc;
    };
  }

  public maybeConnectPair(
    offerer: ImpairedPeerConnection,
    answerer: ImpairedPeerConnection,
  ): void {
    if (
      offerer.closed ||
      answerer.closed ||
      this.blockedPairs.has(this.pairKey(offerer.ownerSlot, answerer.ownerSlot))
    ) {
      return;
    }
    const offerDc = offerer.localChannel;
    if (offerDc === null) return;
    const answerDc = new ImpairedDataChannel(
      this,
      answerer.ownerSlot,
      offerDc.label,
      offerDc.init,
    );
    answerer.localChannel = answerDc;
    offerDc.remoteSlot = answerer.ownerSlot;
    answerDc.remoteSlot = offerer.ownerSlot;
    offerDc.peer = answerDc;
    answerDc.peer = offerDc;

    const connectDelay = Math.max(
      1,
      Math.trunc(
        ((this.profilesBySlot.get(offerer.ownerSlot)?.rttMs ?? 0) +
          (this.profilesBySlot.get(answerer.ownerSlot)?.rttMs ?? 0)) *
          0.25,
      ),
    );
    this.clock.setTimeout(() => {
      if (offerer.closed || answerer.closed) return;
      offerer.iceConnectionState = 'connected';
      offerer.connectionState = 'connected';
      answerer.iceConnectionState = 'connected';
      answerer.connectionState = 'connected';
      answerer.ondatachannel?.({ channel: answerDc });
      offerDc.open();
      answerDc.open();
      offerer.onconnectionstatechange?.();
      answerer.onconnectionstatechange?.();
    }, connectDelay);
  }

  public routeDatagram(
    fromSlot: number,
    toSlot: number,
    payload: Uint8Array,
    target: ImpairedDataChannel,
  ): void {
    this.counters.p2pFramesSent += 1;
    this.counters.p2pBytesSent += payload.byteLength;

    const fromProf = this.profilesBySlot.get(fromSlot) ?? { rttMs: 0, jitterMs: 0, p2pLossRate: 0 };
    const toProf = this.profilesBySlot.get(toSlot) ?? { rttMs: 0, jitterMs: 0, p2pLossRate: 0 };
    const combinedLoss = Math.min(
      0.5,
      Math.max(fromProf.p2pLossRate ?? 0, toProf.p2pLossRate ?? 0),
    );
    if (combinedLoss > 0) {
      const roll = this.rng.nextRange(0, 10_000);
      if (roll < Math.round(combinedLoss * 10_000)) {
        this.counters.p2pFramesDropped += 1;
        return;
      }
    }

    const baseOneWay = Math.max(0, (fromProf.rttMs + toProf.rttMs) * 0.25);
    const maxJitter = Math.trunc(Math.max(fromProf.jitterMs, toProf.jitterMs));
    const jitter = maxJitter > 0 ? this.rng.nextRange(0, maxJitter + 1) : 0;
    const stallUntil = Math.max(
      this.stallUntilBySlot.get(fromSlot) ?? 0,
      this.stallUntilBySlot.get(toSlot) ?? 0,
    );
    const arrival = Math.max(this.clock.now() + baseOneWay + jitter, stallUntil);
    const delay = Math.max(0, arrival - this.clock.now());

    this.clock.setTimeout(() => {
      if (target.readyState !== 'open') return;
      this.counters.p2pFramesDelivered += 1;
      this.counters.p2pBytesDelivered += payload.byteLength;
      target.onmessage?.({ data: payload });
    }, delay);
  }
}

export interface ChaosPeerOptions {
  readonly key: string;
  readonly displayName: string;
  readonly spectator?: boolean;
  readonly impairment: PeerLinkImpairment;
  readonly syncMode: LockstepSyncMode;
  readonly p2p?: boolean;
  readonly autoInputDelay?: boolean;
  readonly maxRollbackFrames?: number;
  readonly catchupSnapshotCompression?: CatchupSnapshotCompression;
  readonly heartbeatIntervalTicks?: number;
  readonly snapshotUploadIntervalTicks?: number;
  readonly maxTotalSnapshotBytes?: number;
  readonly faultHook?: (ctx: ArenaFaultHookContext) => void;
}

export interface ChaosPeerHandle {
  readonly key: string;
  readonly sim: BenchmarkArenaSim;
  readonly host: DirectSimHost<ArenaConfig, ArenaCmd, null, ArenaMatchStatus>;
  readonly client: LockstepClient<
    ArenaConfig,
    ArenaCmd,
    ArenaJoinRequest,
    ArenaDigestSlotLabel,
    ArenaMatchStatus
  >;
  readonly errors: string[];
  getStoredToken(): string | null;
  reconnect(roomId: string): Promise<void>;
  dispose(): void;
}

export interface ChaosClusterOptions {
  readonly roomId: string;
  readonly seed: number;
  readonly chaosSeed: number;
  readonly config: ArenaConfig;
  readonly baseOrigin?: string;
}

/**
 * Full multi-client deterministic chaos testbed pairing one real `NodeRoomServer`
 * (backed by `node:sqlite` `:memory:`) with 2–4 `LockstepClient`s through
 * `PacketImpairmentProxy` + `ImpairedRtcFabric` on a shared `VirtualClockScheduler`.
 */
export class ChaosCluster {
  public readonly roomId: string;
  public readonly seed: number;
  public readonly config: ArenaConfig;
  public readonly baseOrigin: string;
  public readonly clock: VirtualClockScheduler;
  public readonly counters: NetworkTrafficCounters;
  public readonly wsProxy: PacketImpairmentProxy;
  public readonly rtcFabric: ImpairedRtcFabric;
  public readonly server: NodeRoomServer<
    ArenaConfig,
    ArenaCmd,
    ArenaJoinRequest,
    ArenaDigestSlotLabel,
    ArenaMatchStatus
  >;
  private readonly peers: ChaosPeerHandle[] = [];

  public constructor(options: ChaosClusterOptions) {
    this.roomId = options.roomId;
    this.seed = options.seed >>> 0;
    this.config = options.config;
    this.baseOrigin = options.baseOrigin ?? 'http://chaos.local';
    this.clock = new VirtualClockScheduler();
    this.counters = createTrafficCounters();
    this.wsProxy = new PacketImpairmentProxy(
      this.clock,
      options.chaosSeed ^ 0x51a7c0de,
      this.counters,
    );
    this.rtcFabric = new ImpairedRtcFabric(
      this.clock,
      options.chaosSeed ^ 0x2b992dd1,
      this.counters,
    );

    const serverAdapter = createArenaServerAdapter(this.config, () => this.clock.now());
    this.server = new NodeRoomServer({
      adapter: serverAdapter,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseArenaJoinRequest,
      allowedOrigins: [this.baseOrigin],
      nowMs: () => this.clock.now(),
      setTimer: (cb, delayMs) => this.clock.setTimer(cb, delayMs),
      clearTimer: (handle) => this.clock.clearTimer(handle),
    });
  }

  public async addPeer(opts: ChaosPeerOptions): Promise<ChaosPeerHandle> {
    this.wsProxy.setProfile(opts.key, opts.impairment);

    const sim = new BenchmarkArenaSim(opts.faultHook);
    const errors: string[] = [];
    const tokens = new Map<string, string>();
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCmd,
      ArenaJoinRequest,
      ArenaDigestSlotLabel,
      ArenaMatchStatus
    > | null = null;

    const host = new DirectSimHost(sim, {
      scheduler: this.clock,
      tickHz: this.config.tickHz,
      ...(opts.maxTotalSnapshotBytes !== undefined
        ? { timeline: { maxTotalSnapshotBytes: opts.maxTotalSnapshotBytes } }
        : {}),
      rollback: {
        inputPredictor: new RepeatLastCommandPredictor<ArenaCmd>(),
      },
      onConfirmedTick: (ev) => {
        const status = host.getFrontFrame()?.meta.hud ?? ARENA_MATCH_ACTIVE;
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          status,
        );
      },
      onFrame: (frame, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          frame.meta.hud ?? ARENA_MATCH_ACTIVE,
        );
      },
      onError: (msg) => {
        errors.push(`host:${msg}`);
        clientRef?.notifySimError(msg);
      },
    });

    // Reserve anticipated slot number for RTC factory (bound after connect if needed)
    const anticipatedSlot = opts.spectator === true ? 0 : this.peers.filter((p) => p.client.getState().role !== 'spectator').length + 1;
    if (anticipatedSlot > 0) {
      this.rtcFabric.setSlotProfile(anticipatedSlot, opts.impairment);
    }

    const p2pOpt: LockstepP2pOptions | false =
      opts.p2p === true
        ? {
            enabled: true,
            redundancyK: 6,
            connectTimeoutMs: 4000,
            pingIntervalMs: 500,
            enableTickGossip: true,
            createPeerConnection: (iceServers) => {
              const liveSlot = clientRef?.getState().slot ?? anticipatedSlot;
              this.rtcFabric.setSlotProfile(liveSlot, opts.impairment);
              return this.rtcFabric.createFactoryForSlot(liveSlot)(iceServers);
            },
          }
        : false;

    const client = new LockstepClient<
      ArenaConfig,
      ArenaCmd,
      ArenaJoinRequest,
      ArenaDigestSlotLabel,
      ArenaMatchStatus
    >(host, createArenaClientAdapter(this.config), {
      baseOrigin: this.baseOrigin,
      syncMode: opts.syncMode,
      ...(opts.syncMode === 'rollback'
        ? {
            rollback: {
              maxRollbackFrames: opts.maxRollbackFrames ?? 24,
            },
            autoInputDelay: opts.autoInputDelay ?? true,
            clockPingIntervalMs: 300,
          }
        : {}),
      p2p: p2pOpt,
      ...(opts.catchupSnapshotCompression !== undefined
        ? { catchupSnapshotCompression: opts.catchupSnapshotCompression }
        : {}),
      ...(opts.heartbeatIntervalTicks !== undefined
        ? { heartbeatIntervalTicks: opts.heartbeatIntervalTicks }
        : {}),
      ...(opts.snapshotUploadIntervalTicks !== undefined
        ? { snapshotUploadIntervalTicks: opts.snapshotUploadIntervalTicks }
        : {}),
      autoUploadSnapshots: true,
      autoFreezeDesyncBundle: true,
      createTabChannel: () => null,
      tabProbeTimeoutMs: 0,
      now: () => this.clock.now(),
      scheduleInterval: (cb, ms) => this.clock.scheduleInterval(cb, ms),
      scheduleTimeout: (cb, ms) => this.clock.scheduleTimeout(cb, ms),
      readStoredToken: (roomId) => tokens.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        tokens.set(roomId, token);
      },
      fetchFn: async (input, init) => {
        const req = new Request(input, init);
        return this.server.handleFetch(req, '127.0.0.1');
      },
      openSocketFn: this.wsProxy.createOpenSocketFn(
        opts.key,
        this.server,
        this.baseOrigin,
      ),
      onError: (msg) => {
        errors.push(`client:${msg}`);
      },
    });
    clientRef = client;

    const joinReq: ArenaJoinRequest = {
      seed: this.seed,
      playerCount: this.config.playerCount,
      tickHz: this.config.tickHz,
      entityCount: this.config.entityCount,
      gridWidth: this.config.gridWidth,
      gridHeight: this.config.gridHeight,
      enableSpatial: this.config.enableSpatial,
      displayName: opts.displayName,
      ...(opts.spectator === true ? { spectator: true } : {}),
    };

    await client.connect(this.roomId, joinReq);
    // Advance virtual clock so WS auth + open + welcome frame arrive across RTT
    const maxConnectWaitMs = Math.max(
      250,
      opts.impairment.rttMs * 2 + opts.impairment.jitterMs * 2 + 100,
    );
    await flushAsync(2);
    await this.clock.advanceByAsync(maxConnectWaitMs, 20);

    const handle: ChaosPeerHandle = {
      key: opts.key,
      sim,
      host,
      client,
      errors,
      getStoredToken: () => tokens.get(this.roomId) ?? null,
      reconnect: async (roomId: string) => {
        await client.connect(roomId, joinReq);
        await flushAsync(2);
        await this.clock.advanceByAsync(
          Math.max(300, opts.impairment.rttMs * 2 + opts.impairment.jitterMs * 2 + 120),
          20,
        );
      },
      dispose: () => {
        client.dispose();
        host.dispose();
      },
    };
    this.peers.push(handle);
    return handle;
  }

  public async exportServerBugBundle(): Promise<RoomBugBundle<ArenaDigestSlotLabel>> {
    const res = await this.server.handleFetch(
      new Request(`${this.baseOrigin}/api/rooms/${this.roomId}/bug-bundle`),
      '127.0.0.1',
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch server bug bundle: HTTP ${res.status}`);
    }
    const raw: unknown = await res.json();
    if (typeof raw !== 'object' || raw === null || !('replayStreamHex' in raw)) {
      throw new Error('Malformed RoomBugBundle JSON');
    }
    // Validate core fields without type assertions
    const core = await this.server.getOrOpenRoom(this.roomId);
    return core.exportBugBundle(this.roomId);
  }

  public async close(): Promise<void> {
    for (const peer of this.peers) {
      peer.dispose();
    }
    this.peers.length = 0;
    await this.server.close();
  }
}
