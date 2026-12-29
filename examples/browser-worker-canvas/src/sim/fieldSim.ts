import {
  FNV1A_OFFSET_BASIS,
  Prng,
  Q10_SCALE,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  clampInt,
  createCommandStreamCodec,
  createReplayCodec,
  createStateDigest,
  deriveSeed,
  fnv1aBytes,
  fnv1aI32Array,
  fnv1aU32,
  mulQ10,
  q10ToTile,
  tileCenterQ10,
} from '@terribleturtles/ironstep/sim';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import {
  COST_OBSTACLE,
  COST_OPEN,
  FlowField,
  SpatialGrid,
} from '@terribleturtles/ironstep/spatial';

export const FIELD_SIM_VERSION = '0.1.0' as const;
export const FIELD_TICK_HZ = 30 as const;
export const GRID_W = 24 as const;
export const GRID_H = 24 as const;
export const GRID_CELLS = GRID_W * GRID_H;
export const FIELD_MAX_PLAYERS = 2 as const;
export const DRONE_COUNT = 24 as const;
export const MAX_UNITS = FIELD_MAX_PLAYERS + DRONE_COUNT;

export const UNIT_KIND_PLAYER = 1 as const;
export const UNIT_KIND_DRONE = 2 as const;

export const INPUT_UP = 1 << 0;
export const INPUT_DOWN = 1 << 1;
export const INPUT_LEFT = 1 << 2;
export const INPUT_RIGHT = 1 << 3;
export const ACTION_TOGGLE_WALL = 1 << 4;

const CMD_INPUT = 1 as const;
const MAX_COORD_Q10 = (GRID_W - 1) * Q10_SCALE;
const PLAYER_SPEED_Q10 = 192 as const;
const DRONE_SPEED_Q10 = 132 as const;
const DRONE_SEP_RADIUS_Q10 = 900 as const;
const DRONE_SEP_PUSH_Q10 = 84 as const;
const VALID_MASK_BITS = 0x1f as const;

// Snapshot layout:
// seed(4) + tick(4) + tickHz(1) + playerCount(1) + held(2) + worldVersion(4) = 16 B header
// walls(GRID_CELLS = 576 B)
// prevX(MAX_UNITS*4) + prevY(MAX_UNITS*4) + currX(MAX_UNITS*4) + currY(MAX_UNITS*4) = 416 B
// rng(4*4 = 16 B)
// Total = 1024 B
const HEADER_BYTES = 16 as const;
const WALLS_OFFSET = HEADER_BYTES;
const SOA_OFFSET = WALLS_OFFSET + GRID_CELLS;
const SOA_BYTES = MAX_UNITS * 4 * 4;
const RNG_OFFSET = SOA_OFFSET + SOA_BYTES;
export const FIELD_SNAPSHOT_BYTES = RNG_OFFSET + 16;

export interface FieldConfig extends BaseSimConfig {
  readonly tickHz: 30;
  readonly playerCount: number;
}

export interface FieldCmd extends BaseSimCommand {
  readonly mask: number;
}

export interface FieldWorldDelta {
  readonly width: number;
  readonly height: number;
  readonly walls: Uint8Array;
}

export interface FieldHud {
  readonly tick: number;
  readonly playerCount: number;
  readonly activeUnits: number;
  readonly wallCount: number;
  readonly p1x: number;
  readonly p1y: number;
  readonly p2x: number;
  readonly p2y: number;
}

export const DEFAULT_FIELD_CONFIG: FieldConfig = Object.freeze({
  tickHz: FIELD_TICK_HZ,
  playerCount: 2,
});

export function createFieldInputCmd(
  playerId: number,
  mask: number,
  tick = 0,
): FieldCmd {
  if (
    !Number.isInteger(playerId) ||
    playerId < 1 ||
    playerId > FIELD_MAX_PLAYERS
  ) {
    throw new RangeError(
      `Invalid playerId: ${String(playerId)} (expected 1..${FIELD_MAX_PLAYERS})`,
    );
  }
  if (!Number.isInteger(mask) || (mask & ~VALID_MASK_BITS) !== 0) {
    throw new RangeError(
      `Invalid input mask: ${String(mask)} (expected integer in 0..${VALID_MASK_BITS})`,
    );
  }
  return { tick, seq: 0, playerId, kind: CMD_INPUT, mask };
}

export function encodeFieldConfig(cfg: FieldConfig): Uint8Array {
  if (
    cfg.tickHz !== FIELD_TICK_HZ ||
    !Number.isInteger(cfg.playerCount) ||
    cfg.playerCount < 1 ||
    cfg.playerCount > FIELD_MAX_PLAYERS
  ) {
    throw new RangeError(
      `Invalid field config (${String(cfg.tickHz)} Hz, ${String(cfg.playerCount)}P)`,
    );
  }
  return new Uint8Array([cfg.tickHz, cfg.playerCount]);
}

export function decodeFieldConfig(bytes: Uint8Array, offset = 0): FieldConfig {
  if (!Number.isInteger(offset) || offset < 0 || bytes.byteLength - offset < 2) {
    throw new RangeError(
      `Truncated field config at offset ${String(offset)} (len=${bytes.byteLength})`,
    );
  }
  const tickHz = bytes[offset];
  const playerCount = bytes[offset + 1];
  if (
    tickHz !== FIELD_TICK_HZ ||
    playerCount === undefined ||
    playerCount < 1 ||
    playerCount > FIELD_MAX_PLAYERS
  ) {
    throw new RangeError(
      `Invalid field config (${String(tickHz)} Hz, ${String(playerCount)}P)`,
    );
  }
  return { tickHz: FIELD_TICK_HZ, playerCount };
}

export const FIELD_CMD_CODEC = createCommandStreamCodec<FieldConfig, FieldCmd>({
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? FIELD_MAX_PLAYERS;
    if (
      !Number.isInteger(cmd.playerId) ||
      cmd.playerId < 1 ||
      cmd.playerId > maxP ||
      cmd.kind !== CMD_INPUT ||
      !Number.isInteger(cmd.mask) ||
      (cmd.mask & ~VALID_MASK_BITS) !== 0
    ) {
      throw new RangeError(`Invalid field command for player ${String(cmd.playerId)}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeByte(cmd.mask & VALID_MASK_BITS);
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

export const FIELD_REPLAY_CODEC = createReplayCodec<FieldConfig, FieldCmd>({
  encodeConfig: encodeFieldConfig,
  decodeConfig: decodeFieldConfig,
  fixedConfigByteLength: 2,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: FIELD_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: FIELD_CMD_CODEC.decodeReplayCommandStream,
});

export function inspectFieldSnapshotHeader(
  blob: Uint8Array,
  expectedSimVersion: string = FIELD_SIM_VERSION,
): {
  readonly seed: number;
  readonly tick: number;
  readonly config: FieldConfig;
} {
  if (expectedSimVersion !== FIELD_SIM_VERSION) {
    throw new RangeError(
      `Field snapshot simVersion mismatch: expected ${FIELD_SIM_VERSION}, got ${expectedSimVersion}`,
    );
  }
  if (blob.byteLength !== FIELD_SNAPSHOT_BYTES) {
    throw new RangeError(
      `Invalid field snapshot byteLength: expected ${FIELD_SNAPSHOT_BYTES}, got ${blob.byteLength}`,
    );
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return {
    seed: view.getUint32(0, true),
    tick: view.getUint32(4, true),
    config: decodeFieldConfig(blob, 8),
  };
}

export class FieldSim
  implements SimModule<FieldConfig, FieldCmd, FieldWorldDelta, FieldHud>
{
  public readonly simVersion = FIELD_SIM_VERSION;

  private seed = 1;
  private cfg: FieldConfig = DEFAULT_FIELD_CONFIG;
  private tick = 0;
  private branchId = 0;
  private worldVersion = 1;
  private wallCount = 0;

  private readonly held = new Uint8Array(FIELD_MAX_PLAYERS);
  private readonly walls = new Uint8Array(GRID_CELLS);
  private readonly prevX = new Int32Array(MAX_UNITS);
  private readonly prevY = new Int32Array(MAX_UNITS);
  private readonly currX = new Int32Array(MAX_UNITS);
  private readonly currY = new Int32Array(MAX_UNITS);
  private readonly goalCells = new Int32Array(FIELD_MAX_PLAYERS);
  private readonly lastGoalCells = new Int32Array(FIELD_MAX_PLAYERS);
  private readonly tmpVec = new Int32Array(2);
  private readonly tmpSep = new Int32Array(2);

  private readonly flowField = new FlowField(GRID_W, GRID_H);
  private readonly spatialGrid = new SpatialGrid(GRID_W, GRID_H, MAX_UNITS);
  private rng = new Prng(1);

  public init(seed: number, config: FieldConfig): void {
    encodeFieldConfig(config);
    this.seed = seed >>> 0;
    this.cfg = { tickHz: FIELD_TICK_HZ, playerCount: config.playerCount };
    this.tick = 0;
    this.branchId = 0;
    this.worldVersion = 1;
    this.held.fill(0);
    this.walls.fill(0);
    this.wallCount = 0;

    // Seed deterministic interior obstacle pillars
    const wallRng = new Prng(deriveSeed(this.seed, 'walls'));
    for (let y = 4; y < GRID_H - 4; y += 4) {
      for (let x = 4; x < GRID_W - 4; x += 4) {
        if (wallRng.chance(1, 2)) {
          this.setWallCell(x, y, 1);
          this.setWallCell(x + 1, y, 1);
        }
      }
    }

    // Place player beacons in open corners
    const p1x = tileCenterQ10(3);
    const p1y = tileCenterQ10(12);
    const p2x = tileCenterQ10(GRID_W - 4);
    const p2y = tileCenterQ10(12);
    this.setUnitPos(0, p1x, p1y);
    if (this.cfg.playerCount > 1) {
      this.setUnitPos(1, p2x, p2y);
    }

    // Spawn autonomous drones in open cells
    this.rng = new Prng(deriveSeed(this.seed, 'drones'));
    const activeUnits = this.getActiveUnitCount();
    for (let i = this.cfg.playerCount; i < activeUnits; i += 1) {
      let tx = 2 + this.rng.nextInt(GRID_W - 4);
      let ty = 2 + this.rng.nextInt(GRID_H - 4);
      if (this.walls[ty * GRID_W + tx] !== 0) {
        tx = 2;
        ty = 2 + (i % (GRID_H - 4));
      }
      this.setUnitPos(i, tileCenterQ10(tx), tileCenterQ10(ty));
    }

    this.syncFlowCostsFromWalls();
    this.refreshGoalCells();
    this.lastGoalCells.set(this.goalCells);
    this.flowField.compute(this.activeGoalSlice());
    this.spatialGrid.rebuild(this.currX, this.currY, activeUnits);
  }

  private getActiveUnitCount(): number {
    return this.cfg.playerCount + DRONE_COUNT;
  }

  private setUnitPos(slot: number, x: number, y: number): void {
    this.prevX[slot] = x;
    this.prevY[slot] = y;
    this.currX[slot] = x;
    this.currY[slot] = y;
  }

  private setWallCell(tx: number, ty: number, value: 0 | 1): void {
    const idx = ty * GRID_W + tx;
    const prev = this.walls[idx] ?? 0;
    if (prev === value) return;
    this.walls[idx] = value;
    this.wallCount += value === 1 ? 1 : -1;
  }

  private syncFlowCostsFromWalls(): void {
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        const isWall = (this.walls[y * GRID_W + x] ?? 0) !== 0;
        this.flowField.setCost(x, y, isWall ? COST_OBSTACLE : COST_OPEN);
      }
    }
  }

  private refreshGoalCells(): boolean {
    let changed = false;
    for (let p = 0; p < this.cfg.playerCount; p += 1) {
      const tx = clampInt(q10ToTile(this.currX[p] ?? 0), 0, GRID_W - 1);
      const ty = clampInt(q10ToTile(this.currY[p] ?? 0), 0, GRID_H - 1);
      const cell = this.flowField.cellIndex(tx, ty);
      if (this.goalCells[p] !== cell) {
        this.goalCells[p] = cell;
        changed = true;
      }
    }
    return changed;
  }

  private activeGoalSlice(): Int32Array {
    return this.goalCells.subarray(0, this.cfg.playerCount);
  }

  private isBlockedTile(tx: number, ty: number): boolean {
    if (tx < 0 || tx >= GRID_W || ty < 0 || ty >= GRID_H) return true;
    return (this.walls[ty * GRID_W + tx] ?? 0) !== 0;
  }

  private toggleWallAhead(playerSlot: number): boolean {
    const px = q10ToTile(this.currX[playerSlot] ?? 0);
    const py = q10ToTile(this.currY[playerSlot] ?? 0);
    const m = this.held[playerSlot] ?? 0;
    const dx = ((m & INPUT_RIGHT) !== 0 ? 1 : 0) - ((m & INPUT_LEFT) !== 0 ? 1 : 0);
    const dy = ((m & INPUT_DOWN) !== 0 ? 1 : 0) - ((m & INPUT_UP) !== 0 ? 1 : 0);
    const stepX = dx !== 0 || dy !== 0 ? dx : 1;
    const stepY = dy;
    const tx = clampInt(px + stepX * 2, 1, GRID_W - 2);
    const ty = clampInt(py + stepY * 2, 1, GRID_H - 2);

    // Keep player tiles open so beacons never trap themselves
    for (let p = 0; p < this.cfg.playerCount; p += 1) {
      if (
        q10ToTile(this.currX[p] ?? 0) === tx &&
        q10ToTile(this.currY[p] ?? 0) === ty
      ) {
        return false;
      }
    }

    const nextVal: 0 | 1 = (this.walls[ty * GRID_W + tx] ?? 0) === 0 ? 1 : 0;
    this.setWallCell(tx, ty, nextVal);
    this.flowField.setCost(tx, ty, nextVal === 1 ? COST_OBSTACLE : COST_OPEN);
    this.flowField.markDirty(tx, ty);
    this.worldVersion = (this.worldVersion + 1) >>> 0;
    return true;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public getRenderBufferByteLength(): number {
    return MAX_UNITS * UNIT_STRIDE_BYTES;
  }

  public getMaxSnapshotByteLength(): number {
    return FIELD_SNAPSHOT_BYTES;
  }

  public step(tick: number, commands: readonly FieldCmd[]): void {
    this.tick = tick >>> 0;
    const activeUnits = this.getActiveUnitCount();

    for (let i = 0; i < activeUnits; i += 1) {
      this.prevX[i] = this.currX[i] ?? 0;
      this.prevY[i] = this.currY[i] ?? 0;
    }

    let wallsMutated = false;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (
        !Number.isInteger(cmd.playerId) ||
        cmd.playerId < 1 ||
        cmd.playerId > this.cfg.playerCount ||
        cmd.kind !== CMD_INPUT ||
        !Number.isInteger(cmd.mask) ||
        (cmd.mask & ~VALID_MASK_BITS) !== 0
      ) {
        throw new RangeError(`Invalid field command for player ${String(cmd.playerId)}`);
      }
      const slot = cmd.playerId - 1;
      this.held[slot] = cmd.mask & 0x0f;
      if ((cmd.mask & ACTION_TOGGLE_WALL) !== 0) {
        if (this.toggleWallAhead(slot)) {
          wallsMutated = true;
        }
      }
    }

    // Move player beacons
    for (let p = 0; p < this.cfg.playerCount; p += 1) {
      const m = this.held[p] ?? 0;
      const dx = ((m & INPUT_RIGHT) !== 0 ? 1 : 0) - ((m & INPUT_LEFT) !== 0 ? 1 : 0);
      const dy = ((m & INPUT_DOWN) !== 0 ? 1 : 0) - ((m & INPUT_UP) !== 0 ? 1 : 0);
      const oldX = this.currX[p] ?? 0;
      const oldY = this.currY[p] ?? 0;
      const nx = clampInt(oldX + dx * PLAYER_SPEED_Q10, 0, MAX_COORD_Q10);
      const ny = clampInt(oldY + dy * PLAYER_SPEED_Q10, 0, MAX_COORD_Q10);
      if (!this.isBlockedTile(q10ToTile(nx), q10ToTile(oldY))) {
        this.currX[p] = nx;
      }
      if (!this.isBlockedTile(q10ToTile(this.currX[p] ?? 0), q10ToTile(ny))) {
        this.currY[p] = ny;
      }
    }

    // Update FlowField: full recompute if beacon goals shifted, dirty-region repair on wall toggles
    const goalsChanged = this.refreshGoalCells();
    if (goalsChanged) {
      this.lastGoalCells.set(this.goalCells);
      this.flowField.compute(this.activeGoalSlice());
    } else if (wallsMutated) {
      this.flowField.updateDirty(this.activeGoalSlice());
    }

    // Rebuild SpatialGrid and steer drones along FlowField + separation
    this.spatialGrid.rebuild(this.currX, this.currY, activeUnits);
    for (let i = this.cfg.playerCount; i < activeUnits; i += 1) {
      const x = this.currX[i] ?? 0;
      const y = this.currY[i] ?? 0;
      const tx = clampInt(q10ToTile(x), 0, GRID_W - 1);
      const ty = clampInt(q10ToTile(y), 0, GRID_H - 1);

      this.tmpVec[0] = 0;
      this.tmpVec[1] = 0;
      this.flowField.sampleVectorQ10(tx, ty, this.tmpVec, 0);

      this.tmpSep[0] = 0;
      this.tmpSep[1] = 0;
      this.spatialGrid.computeSeparationQ10(
        i,
        this.currX,
        this.currY,
        DRONE_SEP_RADIUS_Q10,
        6,
        this.tmpSep,
        0,
      );

      const vx =
        mulQ10(this.tmpVec[0] ?? 0, DRONE_SPEED_Q10) +
        mulQ10(this.tmpSep[0] ?? 0, DRONE_SEP_PUSH_Q10);
      const vy =
        mulQ10(this.tmpVec[1] ?? 0, DRONE_SPEED_Q10) +
        mulQ10(this.tmpSep[1] ?? 0, DRONE_SEP_PUSH_Q10);

      const nx = clampInt(x + vx, 0, MAX_COORD_Q10);
      const ny = clampInt(y + vy, 0, MAX_COORD_Q10);
      if (!this.isBlockedTile(q10ToTile(nx), q10ToTile(y))) {
        this.currX[i] = nx;
      }
      if (!this.isBlockedTile(q10ToTile(this.currX[i] ?? 0), q10ToTile(ny))) {
        this.currY[i] = ny;
      }
    }
  }

  public hash(): StateDigest {
    const activeUnits = this.getActiveUnitCount();
    let h0 = fnv1aU32(FNV1A_OFFSET_BASIS, this.tick);
    h0 = fnv1aI32Array(this.prevX, activeUnits, h0);
    h0 = fnv1aI32Array(this.prevY, activeUnits, h0);
    h0 = fnv1aI32Array(this.currX, activeUnits, h0);
    h0 = fnv1aI32Array(this.currY, activeUnits, h0);
    const h1 = fnv1aU32(
      fnv1aU32(FNV1A_OFFSET_BASIS, this.held[0] ?? 0),
      this.held[1] ?? 0,
    );
    const h4 = fnv1aBytes(this.walls, 0, GRID_CELLS, fnv1aU32(FNV1A_OFFSET_BASIS, this.worldVersion));
    return createStateDigest(h0, h1, this.rng.hash(), this.flowField.hash(), h4);
  }

  public serializeInto(target: Uint8Array): number {
    if (target.byteLength < FIELD_SNAPSHOT_BYTES) {
      throw new RangeError(
        `Field snapshot target too small: ${target.byteLength} < ${FIELD_SNAPSHOT_BYTES}`,
      );
    }
    const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    target[8] = this.cfg.tickHz;
    target[9] = this.cfg.playerCount;
    target[10] = (this.held[0] ?? 0) & 0x0f;
    target[11] = (this.held[1] ?? 0) & 0x0f;
    view.setUint32(12, this.worldVersion, true);
    target.set(this.walls, WALLS_OFFSET);

    let off = SOA_OFFSET;
    for (let i = 0; i < MAX_UNITS; i += 1) {
      view.setInt32(off, this.prevX[i] ?? 0, true);
      off += 4;
      view.setInt32(off, this.prevY[i] ?? 0, true);
      off += 4;
      view.setInt32(off, this.currX[i] ?? 0, true);
      off += 4;
      view.setInt32(off, this.currY[i] ?? 0, true);
      off += 4;
    }

    const rngState = this.rng.getState();
    for (let i = 0; i < 4; i += 1) {
      view.setUint32(RNG_OFFSET + i * 4, rngState[i] ?? 0, true);
    }
    return FIELD_SNAPSHOT_BYTES;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(FIELD_SNAPSHOT_BYTES);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    const header = inspectFieldSnapshotHeader(bytes);
    const h0 = bytes[10] ?? 0;
    const h1 = bytes[11] ?? 0;
    if (
      (h0 & ~0x0f) !== 0 ||
      (h1 & ~0x0f) !== 0 ||
      (header.config.playerCount === 1 && h1 !== 0)
    ) {
      throw new RangeError(`Invalid held masks (${h0}, ${h1})`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const worldVersion = view.getUint32(12, true);

    let nextWallCount = 0;
    for (let i = 0; i < GRID_CELLS; i += 1) {
      const w = bytes[WALLS_OFFSET + i];
      if (w !== 0 && w !== 1) {
        throw new RangeError(`Invalid wall cell byte at ${i}: ${String(w)}`);
      }
      nextWallCount += w;
    }

    const s0 = view.getUint32(RNG_OFFSET, true);
    const s1 = view.getUint32(RNG_OFFSET + 4, true);
    const s2 = view.getUint32(RNG_OFFSET + 8, true);
    const s3 = view.getUint32(RNG_OFFSET + 12, true);
    if ((s0 | s1 | s2 | s3) === 0) {
      throw new RangeError('Invalid all-zero PRNG state in field snapshot');
    }

    const activeUnits = header.config.playerCount + DRONE_COUNT;
    let off = SOA_OFFSET;
    for (let i = 0; i < MAX_UNITS; i += 1) {
      const px = view.getInt32(off, true);
      const py = view.getInt32(off + 4, true);
      const cx = view.getInt32(off + 8, true);
      const cy = view.getInt32(off + 12, true);
      off += 16;
      if (
        i < activeUnits &&
        (px < 0 ||
          px > MAX_COORD_Q10 ||
          py < 0 ||
          py > MAX_COORD_Q10 ||
          cx < 0 ||
          cx > MAX_COORD_Q10 ||
          cy < 0 ||
          cy > MAX_COORD_Q10)
      ) {
        throw new RangeError(`Invalid coordinate in snapshot at unit ${i}`);
      }
    }

    this.seed = header.seed;
    this.tick = header.tick;
    this.cfg = header.config;
    this.worldVersion = worldVersion;
    this.held[0] = h0;
    this.held[1] = header.config.playerCount === 1 ? 0 : h1;
    this.walls.set(bytes.subarray(WALLS_OFFSET, WALLS_OFFSET + GRID_CELLS));
    this.wallCount = nextWallCount;

    off = SOA_OFFSET;
    for (let i = 0; i < MAX_UNITS; i += 1) {
      this.prevX[i] = view.getInt32(off, true);
      this.prevY[i] = view.getInt32(off + 4, true);
      this.currX[i] = view.getInt32(off + 8, true);
      this.currY[i] = view.getInt32(off + 12, true);
      off += 16;
    }

    this.rng.setState(s0, s1, s2, s3);
    this.syncFlowCostsFromWalls();
    this.refreshGoalCells();
    this.lastGoalCells.set(this.goalCells);
    this.flowField.compute(this.activeGoalSlice());
    this.spatialGrid.rebuild(this.currX, this.currY, activeUnits);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<FieldWorldDelta, FieldHud> {
    const activeUnits = this.getActiveUnitCount();
    const out = new Int32Array(unitBuf, 0, activeUnits * UNIT_STRIDE_I32);
    for (let i = 0; i < activeUnits; i += 1) {
      const base = i * UNIT_STRIDE_I32;
      out[base] = this.prevX[i] ?? 0;
      out[base + 1] = this.prevY[i] ?? 0;
      out[base + 2] = this.currX[i] ?? 0;
      out[base + 3] = this.currY[i] ?? 0;
      out[base + 4] = i < this.cfg.playerCount ? UNIT_KIND_PLAYER : UNIT_KIND_DRONE;
      out[base + 5] = i;
    }

    const worldDelta: FieldWorldDelta | null =
      lastWorldVersion !== this.worldVersion
        ? { width: GRID_W, height: GRID_H, walls: this.walls.slice() }
        : null;

    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits,
      worldVersion: this.worldVersion,
      worldDelta,
      hud: {
        tick: this.tick,
        playerCount: this.cfg.playerCount,
        activeUnits,
        wallCount: this.wallCount,
        p1x: this.currX[0] ?? 0,
        p1y: this.currY[0] ?? 0,
        p2x: this.currX[1] ?? 0,
        p2y: this.currY[1] ?? 0,
      },
      hashes: this.hash(),
    };
  }
}
