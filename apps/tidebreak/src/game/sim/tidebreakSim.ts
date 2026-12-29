import {
  COS_LUT_Q10,
  FNV1A_OFFSET_BASIS,
  FX_STRIDE_I32,
  Prng,
  Q10_HALF,
  Q10_SCALE,
  Q10_SHIFT,
  SIN_LUT_Q10,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  clampInt,
  createStateDigest,
  fnv1aBytes,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU32,
  mulQ10,
  sortCommandsIfNeeded,
} from '@terribleturtles/ironstep/sim';
import type { PackedFrameMeta, SimModule, StateDigest } from '@terribleturtles/ironstep/sim';
import {
  COST_IMPASSABLE,
  COST_OPEN,
  COST_WALL,
  FlowField,
  SpatialGrid,
} from '@terribleturtles/ironstep/spatial';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  FX_BOMB_BLAST,
  FX_LURE_DROP,
  FX_SPAWN_PULSE,
  FX_TURRET_PULSE,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  MAX_FX_EVENTS_PER_TICK,
  MAX_PACKED_RENDER_UNITS,
  MAX_STRUCTURES,
  SNAPSHOT_HEADER_BYTES,
  STRUCT_HIVE,
  STRUCT_LURE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_ENEMY,
  TEAM_FRIENDLY,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_SNAPSHOT_MAGIC,
  TIDEBREAK_SNAPSHOT_VERSION,
  TIDEBREAK_TICK_HZ,
  TIDEBREAK_TUNING,
  TILE_CORE,
  TILE_EMPTY,
  TILE_HIVE,
  TILE_WALL_MAX_HP,
  UNIT_BREACHER,
  UNIT_EXTRA_STRIDE_I32,
  UNIT_SWARMER,
  computeTidebreakSnapshotBytes,
  validateTidebreakConfig,
} from './config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakMatchStatus,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakViewportRect,
  TidebreakWorldDelta,
} from './config.ts';

// Per-unit extra layout in `unitExtra` (stride = 8 i32s; paired with posX/posY = 40 B/unit)
const UE_PREV_X = 0;
const UE_PREV_Y = 1;
const UE_VX = 2;
const UE_VY = 3;
const UE_HP = 4;
const UE_MAX_HP = 5;
const UE_META = 6; // team | (kind << 2)
const UE_FLASH = 7; // hit flash ticks | (homeIdx << 8)

// Per-structure layout in `structs` (stride = 6 i32s = 24 B)
const ST_KIND_TEAM = 0; // kind | (team << 8)
const ST_X = 1;
const ST_Y = 2;
const ST_HP = 3;
const ST_MAX_HP = 4;
const ST_CD = 5;

const isWallCell = (v: number): boolean => v > TILE_EMPTY && v <= TILE_WALL_MAX_HP;

export class TidebreakSim
  implements
    SimModule<
      TidebreakConfig,
      TidebreakCommand,
      TidebreakWorldDelta,
      TidebreakHudState,
      TidebreakQueryReq,
      TidebreakQueryRes
    >
{
  public readonly simVersion = TIDEBREAK_SIM_VERSION;

  private gridSize: number = DEFAULT_GRID_SIZE;
  private maxUnits: number = DEFAULT_UNIT_CAP;
  private tickHz: number = TIDEBREAK_TICK_HZ;
  private seed = 1;
  private tick = 0;
  private branchId = 0;
  private prng = new Prng(1);

  private activeUnits = 0;
  private friendlyUnits = 0;
  private enemyUnits = 0;
  private structureCount = 0;
  private coreHp: number = TIDEBREAK_TUNING.coreMaxHp;
  private coreMaxHp: number = TIDEBREAK_TUNING.coreMaxHp;
  private resources: number = TIDEBREAK_TUNING.startingResources;
  private wave = 1;
  private kills = 0;
  private wallCount = 0;
  private matchStatus: TidebreakMatchStatus = MATCH_ACTIVE;
  private beaconX = 0;
  private beaconY = 0;
  private worldVersion = 1;
  private terrainVersion = 1;
  private rebuiltFlowThisTick = false;

  private grid = new Uint8Array(0);
  private enemyFlow = new FlowField(32, 32);
  private friendlyFlow = new FlowField(32, 32);
  private spatialGrid = new SpatialGrid(32, 32, 32, Q10_SHIFT);
  private enemyFlowDirty = false;
  private friendlyFlowDirty = false;

  private posX = new Int32Array(0);
  private posY = new Int32Array(0);
  private unitExtra = new Int32Array(0);
  private readonly structs = new Int32Array(MAX_STRUCTURES * STRUCT_STRIDE_I32);

  private readonly turretQueryOut = new Int32Array(TIDEBREAK_TUNING.turretMaxTargets);
  private readonly fxBuf = new Int32Array(MAX_FX_EVENTS_PER_TICK * FX_STRIDE_I32);
  private fxCount = 0;
  private readonly flowVec = new Int32Array(2);
  private readonly activeLureSlots = new Int32Array(16);
  private readonly activeLureX = new Int32Array(16);
  private readonly activeLureY = new Int32Array(16);

  private viewport: TidebreakViewportRect = {
    minX: 0,
    minY: 0,
    maxX: DEFAULT_GRID_SIZE * Q10_SCALE,
    maxY: DEFAULT_GRID_SIZE * Q10_SCALE,
  };

  private allocateBuffers(gridSize: number, maxUnits: number): void {
    const cells = gridSize * gridSize;
    if (this.grid.length !== cells) {
      this.grid = new Uint8Array(cells);
      this.enemyFlow = new FlowField(gridSize, gridSize);
      this.friendlyFlow = new FlowField(gridSize, gridSize);
    }
    if (this.posX.length !== maxUnits) {
      this.posX = new Int32Array(maxUnits);
      this.posY = new Int32Array(maxUnits);
      this.unitExtra = new Int32Array(maxUnits * UNIT_EXTRA_STRIDE_I32);
    }
    if (
      this.spatialGrid.width !== gridSize ||
      this.spatialGrid.height !== gridSize ||
      this.spatialGrid.maxUnits !== maxUnits
    ) {
      this.spatialGrid = new SpatialGrid(gridSize, gridSize, maxUnits, Q10_SHIFT);
    }
  }

  public init(seed: number, config: TidebreakConfig): void {
    const v = validateTidebreakConfig(config);
    this.gridSize = v.gridSize;
    this.maxUnits = v.maxUnits;
    this.tickHz = v.tickHz;
    this.seed = seed >>> 0;
    this.tick = 0;
    this.branchId = 0;
    this.prng.reseed(this.seed);

    this.allocateBuffers(v.gridSize, v.maxUnits);
    this.grid.fill(TILE_EMPTY);
    this.structs.fill(0);
    this.activeUnits = 0;
    this.friendlyUnits = 0;
    this.enemyUnits = 0;
    this.structureCount = 0;
    this.coreHp = TIDEBREAK_TUNING.coreMaxHp;
    this.coreMaxHp = TIDEBREAK_TUNING.coreMaxHp;
    this.resources = TIDEBREAK_TUNING.startingResources;
    this.wave = 1;
    this.kills = 0;
    this.wallCount = 0;
    this.matchStatus = MATCH_ACTIVE;
    this.worldVersion = 1;
    this.terrainVersion = 1;
    this.rebuiltFlowThisTick = false;
    this.fxCount = 0;

    const g = v.gridSize;
    const cx = g >> 1;
    const cy = g >> 1;
    this.viewport = { minX: 0, minY: 0, maxX: g * Q10_SCALE, maxY: g * Q10_SCALE };

    const half = TIDEBREAK_TUNING.coreHalfTiles;
    for (let dy = -half; dy < half; dy += 1) {
      for (let dx = -half; dx < half; dx += 1) {
        this.grid[clampInt(cy + dy, 1, g - 2) * g + clampInt(cx + dx, 1, g - 2)] = TILE_CORE;
      }
    }

    const spOff = clampInt(Math.trunc(g / 28), 4, 16);
    const tuOff = clampInt(Math.trunc(g / 20), 6, 22);
    this.addStruct(STRUCT_SPAWNER, TEAM_FRIENDLY, cx - spOff, cy - spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    this.addStruct(STRUCT_SPAWNER, TEAM_FRIENDLY, cx + spOff, cy - spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    this.addStruct(STRUCT_SPAWNER, TEAM_FRIENDLY, cx - spOff, cy + spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    this.addStruct(STRUCT_SPAWNER, TEAM_FRIENDLY, cx + spOff, cy + spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    this.addStruct(STRUCT_TURRET, TEAM_FRIENDLY, cx - tuOff, cy, TIDEBREAK_TUNING.turretMaxHp);
    this.addStruct(STRUCT_TURRET, TEAM_FRIENDLY, cx + tuOff, cy, TIDEBREAK_TUNING.turretMaxHp);
    this.addStruct(STRUCT_TURRET, TEAM_FRIENDLY, cx, cy - tuOff, TIDEBREAK_TUNING.turretMaxHp);
    this.addStruct(STRUCT_TURRET, TEAM_FRIENDLY, cx, cy + tuOff, TIDEBREAK_TUNING.turretMaxHp);

    const bunkerR = clampInt(Math.trunc(g / 14), 8, 34);
    const bunkerSpan = clampInt(Math.trunc(g / 40), 2, 10);
    for (let s = -bunkerSpan; s <= bunkerSpan; s += 1) {
      this.placeWallRaw(cx + s, cy - bunkerR);
      this.placeWallRaw(cx + s, cy + bunkerR);
      this.placeWallRaw(cx - bunkerR, cy + s);
      this.placeWallRaw(cx + bunkerR, cy + s);
    }

    const hiveR = clampInt(Math.trunc((g * 38) / 100), 10, (g >> 1) - 6);
    for (let i = 0; i < TIDEBREAK_TUNING.hiveCount; i += 1) {
      const ang = (i * 42 + 12) & 255;
      const hx = clampInt(cx + Math.trunc(((COS_LUT_Q10[ang] ?? 0) * hiveR) / Q10_SCALE), 4, g - 5);
      const hy = clampInt(cy + Math.trunc(((SIN_LUT_Q10[ang] ?? 0) * hiveR) / Q10_SCALE), 4, g - 5);
      this.addStruct(STRUCT_HIVE, TEAM_ENEMY, hx, hy, TIDEBREAK_TUNING.hiveMaxHp);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          this.grid[(hy + dy) * g + (hx + dx)] = TILE_HIVE;
        }
      }
    }

    this.beaconX = clampInt(cx + Math.trunc(g / 8), 3, g - 4);
    this.beaconY = clampInt(cy - Math.trunc(g / 10), 3, g - 4);

    const initF = Math.trunc((v.initialUnits * TIDEBREAK_TUNING.initialFriendlyPct) / 100);
    const initE = v.initialUnits - initF;
    const spreadF = clampInt(Math.trunc(g / 7), 4, 48);
    const spreadE = clampInt(Math.trunc(g / 9), 4, 40);
    const maxCoord = (g - 1) * Q10_SCALE - 1;

    for (let i = 0; i < initF; i += 1) {
      const sb = (i & 3) * STRUCT_STRIDE_I32;
      const sx = this.structs[sb + ST_X] ?? cx;
      const sy = this.structs[sb + ST_Y] ?? cy;
      const ang = this.prng.nextInt(256);
      const dist = (this.prng.nextInt(spreadF + 1) + this.prng.nextInt(spreadF + 1)) >> 1;
      const ux = clampInt(
        sx * Q10_SCALE + (COS_LUT_Q10[ang] ?? 0) * dist + this.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      const uy = clampInt(
        sy * Q10_SCALE + (SIN_LUT_Q10[ang] ?? 0) * dist + this.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      this.spawnUnit(TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, i & 3);
    }

    for (let i = 0; i < initE; i += 1) {
      const hIdx = 8 + (i % TIDEBREAK_TUNING.hiveCount);
      const sb = hIdx * STRUCT_STRIDE_I32;
      const hx = this.structs[sb + ST_X] ?? 8;
      const hy = this.structs[sb + ST_Y] ?? 8;
      const ang = this.prng.nextInt(256);
      const dist = (this.prng.nextInt(spreadE + 1) + this.prng.nextInt(spreadE + 1)) >> 1;
      const ux = clampInt(
        hx * Q10_SCALE + (COS_LUT_Q10[ang] ?? 0) * dist + this.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      const uy = clampInt(
        hy * Q10_SCALE + (SIN_LUT_Q10[ang] ?? 0) * dist + this.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      this.spawnUnit(TEAM_ENEMY, i % 7 === 0 ? UNIT_BREACHER : UNIT_SWARMER, ux, uy, hIdx);
    }

    this.syncFlowCosts();
    this.rebuildFlows(true, true, true);
  }

  private addStruct(kind: number, team: number, tx: number, ty: number, maxHp: number): void {
    if (this.structureCount >= MAX_STRUCTURES) return;
    const b = this.structureCount * STRUCT_STRIDE_I32;
    this.structureCount += 1;
    this.structs[b + ST_KIND_TEAM] = (kind & 0xff) | ((team & 0xff) << 8);
    this.structs[b + ST_X] = tx;
    this.structs[b + ST_Y] = ty;
    this.structs[b + ST_HP] = maxHp;
    this.structs[b + ST_MAX_HP] = maxHp;
    this.structs[b + ST_CD] = 0;
  }

  private placeWallRaw(tx: number, ty: number): void {
    const g = this.gridSize;
    if (tx <= 0 || tx >= g - 1 || ty <= 0 || ty >= g - 1) return;
    const cell = ty * g + tx;
    if ((this.grid[cell] ?? TILE_EMPTY) !== TILE_EMPTY) return;
    this.grid[cell] = TILE_WALL_MAX_HP;
    this.wallCount += 1;
  }

  private spawnUnit(team: number, kind: number, xQ10: number, yQ10: number, homeIdx: number): void {
    if (this.activeUnits >= this.maxUnits) return;
    const idx = this.activeUnits;
    this.activeUnits = idx + 1;
    if (team === TEAM_FRIENDLY) this.friendlyUnits += 1;
    else this.enemyUnits += 1;
    const baseHp =
      team === TEAM_FRIENDLY
        ? TIDEBREAK_TUNING.friendlyHp
        : kind === UNIT_BREACHER
          ? TIDEBREAK_TUNING.enemyBreacherHp
          : TIDEBREAK_TUNING.enemySwarmerHp;
    this.posX[idx] = xQ10;
    this.posY[idx] = yQ10;
    const e = idx * UNIT_EXTRA_STRIDE_I32;
    this.unitExtra[e + UE_PREV_X] = xQ10;
    this.unitExtra[e + UE_PREV_Y] = yQ10;
    this.unitExtra[e + UE_VX] = 0;
    this.unitExtra[e + UE_VY] = 0;
    this.unitExtra[e + UE_HP] = baseHp;
    this.unitExtra[e + UE_MAX_HP] = baseHp;
    this.unitExtra[e + UE_META] = (team & 0x3) | ((kind & 0xf) << 2);
    this.unitExtra[e + UE_FLASH] = (homeIdx & 0xff) << 8;
  }

  private syncFlowCosts(): void {
    const cells = this.gridSize * this.gridSize;
    const ec = this.enemyFlow.costField;
    const fc = this.friendlyFlow.costField;
    for (let i = 0; i < cells; i += 1) {
      if (isWallCell(this.grid[i] ?? 0)) {
        ec[i] = COST_WALL;
        fc[i] = COST_IMPASSABLE;
      } else {
        ec[i] = COST_OPEN;
        fc[i] = COST_OPEN;
      }
    }
  }

  private rebuildFlows(enemy: boolean, friendly: boolean, forceFull = false): void {
    const g = this.gridSize;
    const center = (g >> 1) * g + (g >> 1);
    if (enemy) {
      if (forceFull) this.enemyFlow.compute([center]);
      else this.enemyFlow.updateDirty([center]);
      this.enemyFlowDirty = false;
    }
    if (friendly) {
      const cell = clampInt(this.beaconY, 1, g - 2) * g + clampInt(this.beaconX, 1, g - 2);
      const goal = (this.friendlyFlow.costField[cell] ?? COST_IMPASSABLE) !== COST_IMPASSABLE ? cell : center;
      if (forceFull) this.friendlyFlow.compute([goal]);
      else this.friendlyFlow.updateDirty([goal]);
      this.friendlyFlowDirty = false;
    }
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getMaxSnapshotByteLength(): number {
    return computeTidebreakSnapshotBytes(this.gridSize, this.maxUnits);
  }

  public getRenderBufferByteLength(): number {
    return Math.min(this.maxUnits, MAX_PACKED_RENDER_UNITS) * UNIT_STRIDE_BYTES;
  }

  public query(request: TidebreakQueryReq): TidebreakQueryRes {
    if (request.type === 'setViewport') {
      this.viewport = {
        minX: request.viewport.minX | 0,
        minY: request.viewport.minY | 0,
        maxX: request.viewport.maxX | 0,
        maxY: request.viewport.maxY | 0,
      };
    }
    return { ok: true, viewport: this.viewport };
  }

  private applyCommands(commands: readonly TidebreakCommand[]): void {
    const ordered = sortCommandsIfNeeded(commands);
    const g = this.gridSize;
    let terrainChanged = false;
    let worldChanged = false;

    for (let i = 0; i < ordered.length; i += 1) {
      const cmd = ordered[i];
      if (cmd === undefined) continue;
      const tx = clampInt(cmd.argA | 0, 1, g - 2);
      const ty = clampInt(cmd.argB | 0, 1, g - 2);
      const r = clampInt(cmd.argC | 0, 1, 6);

      if (cmd.kind === CMD_PAINT_WALL || cmd.kind === CMD_ERASE_WALL) {
        const paint = cmd.kind === CMD_PAINT_WALL;
        const rSq = r * r;
        for (let dy = -r; dy <= r; dy += 1) {
          const py = ty + dy;
          if (py <= 0 || py >= g - 1) continue;
          for (let dx = -r; dx <= r; dx += 1) {
            if (dx * dx + dy * dy > rSq) continue;
            const px = tx + dx;
            if (px <= 0 || px >= g - 1) continue;
            const cell = py * g + px;
            const cur = this.grid[cell] ?? TILE_EMPTY;
            if (paint && cur === TILE_EMPTY && this.resources >= TIDEBREAK_TUNING.wallCostPerTile) {
              this.grid[cell] = TILE_WALL_MAX_HP;
              this.enemyFlow.setCost(px, py, COST_WALL);
              this.friendlyFlow.setCost(px, py, COST_IMPASSABLE);
              this.resources -= TIDEBREAK_TUNING.wallCostPerTile;
              this.wallCount += 1;
              terrainChanged = true;
            } else if (!paint && isWallCell(cur)) {
              this.grid[cell] = TILE_EMPTY;
              this.enemyFlow.setCost(px, py, COST_OPEN);
              this.friendlyFlow.setCost(px, py, COST_OPEN);
              this.resources += TIDEBREAK_TUNING.wallRefundPerTile;
              this.wallCount -= 1;
              terrainChanged = true;
            }
          }
        }
      } else if (cmd.kind === CMD_SET_BEACON) {
        this.beaconX = tx;
        this.beaconY = ty;
        this.friendlyFlowDirty = true;
        worldChanged = true;
      } else if (cmd.kind === CMD_PLACE_SPAWNER || cmd.kind === CMD_PLACE_TURRET) {
        const isSpawner = cmd.kind === CMD_PLACE_SPAWNER;
        const cost = isSpawner ? TIDEBREAK_TUNING.spawnerCost : TIDEBREAK_TUNING.turretCost;
        if (this.structureCount < MAX_STRUCTURES && this.resources >= cost && (this.grid[ty * g + tx] ?? 0) === TILE_EMPTY) {
          this.resources -= cost;
          this.addStruct(
            isSpawner ? STRUCT_SPAWNER : STRUCT_TURRET,
            TEAM_FRIENDLY,
            tx,
            ty,
            isSpawner ? TIDEBREAK_TUNING.spawnerMaxHp : TIDEBREAK_TUNING.turretMaxHp,
          );
          worldChanged = true;
        }
      } else if (cmd.kind === CMD_DROP_BOMB) {
        if (this.resources >= TIDEBREAK_TUNING.bombCost) {
          this.resources -= TIDEBREAK_TUNING.bombCost;
          const bxQ = (tx << Q10_SHIFT) + Q10_HALF;
          const byQ = (ty << Q10_SHIFT) + Q10_HALF;
          const pushQ = TIDEBREAK_TUNING.bombPushRadiusTiles * Q10_SCALE;
          const pushR2 = (TIDEBREAK_TUNING.bombPushRadiusTiles * 64) * (TIDEBREAK_TUNING.bombPushRadiusTiles * 64);
          const killR2 = (TIDEBREAK_TUNING.bombKillRadiusTiles * 64) * (TIDEBREAK_TUNING.bombKillRadiusTiles * 64);
          let blasted = 0;
          for (let u = 0; u < this.activeUnits; u += 1) {
            const ue = u * UNIT_EXTRA_STRIDE_I32;
            const uhp = this.unitExtra[ue + UE_HP] ?? 0;
            if (uhp <= 0) continue;
            const dx = (this.posX[u] ?? 0) - bxQ;
            const dy = (this.posY[u] ?? 0) - byQ;
            const adx = dx < 0 ? -dx : dx;
            const ady = dy < 0 ? -dy : dy;
            if (adx > pushQ || ady > pushQ) continue;
            const dxS = dx >> 4;
            const dyS = dy >> 4;
            const d2 = dxS * dxS + dyS * dyS;
            if (d2 > pushR2) continue;
            if (((this.unitExtra[ue + UE_META] ?? 0) & 0x3) === TEAM_ENEMY && d2 <= killR2) {
              this.unitExtra[ue + UE_HP] = uhp - TIDEBREAK_TUNING.bombDamage;
              this.unitExtra[ue + UE_FLASH] = ((this.unitExtra[ue + UE_FLASH] ?? 0) & ~0xff) | 8;
              blasted += 1;
            }
            const magX = 360 - Math.min(280, adx >> 7);
            const magY = 360 - Math.min(280, ady >> 7);
            const kx = dx > 0 ? magX : dx < 0 ? -magX : (u & 1) === 0 ? 220 : -220;
            const ky = dy > 0 ? magY : dy < 0 ? -magY : (u & 2) === 0 ? 220 : -220;
            this.unitExtra[ue + UE_VX] = clampInt((this.unitExtra[ue + UE_VX] ?? 0) + kx, -480, 480);
            this.unitExtra[ue + UE_VY] = clampInt((this.unitExtra[ue + UE_VY] ?? 0) + ky, -480, 480);
          }
          if (this.fxCount < MAX_FX_EVENTS_PER_TICK) {
            const fb = this.fxCount * FX_STRIDE_I32;
            this.fxBuf[fb] = FX_BOMB_BLAST;
            this.fxBuf[fb + 1] = bxQ;
            this.fxBuf[fb + 2] = byQ;
            this.fxBuf[fb + 3] = pushQ;
            this.fxBuf[fb + 4] = blasted;
            this.fxBuf[fb + 5] = 0;
            this.fxCount += 1;
          }
        }
      } else if (cmd.kind === CMD_DROP_LURE) {
        if (this.resources >= TIDEBREAK_TUNING.lureCost && (this.grid[ty * g + tx] ?? 0) === TILE_EMPTY) {
          let reused = -1;
          for (let s = 0; s < this.structureCount; s += 1) {
            const sb = s * STRUCT_STRIDE_I32;
            if (((this.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_LURE && (this.structs[sb + ST_HP] ?? 0) <= 0) {
              reused = s;
              break;
            }
          }
          if (reused >= 0 || this.structureCount < MAX_STRUCTURES) {
            this.resources -= TIDEBREAK_TUNING.lureCost;
            if (reused >= 0) {
              const sb = reused * STRUCT_STRIDE_I32;
              this.structs[sb + ST_KIND_TEAM] = (STRUCT_LURE & 0xff) | ((TEAM_FRIENDLY & 0xff) << 8);
              this.structs[sb + ST_X] = tx;
              this.structs[sb + ST_Y] = ty;
              this.structs[sb + ST_HP] = TIDEBREAK_TUNING.lureMaxHp;
              this.structs[sb + ST_MAX_HP] = TIDEBREAK_TUNING.lureMaxHp;
              this.structs[sb + ST_CD] = 0;
            } else {
              this.addStruct(STRUCT_LURE, TEAM_FRIENDLY, tx, ty, TIDEBREAK_TUNING.lureMaxHp);
            }
            if (this.fxCount < MAX_FX_EVENTS_PER_TICK) {
              const fb = this.fxCount * FX_STRIDE_I32;
              this.fxBuf[fb] = FX_LURE_DROP;
              this.fxBuf[fb + 1] = (tx << Q10_SHIFT) + Q10_HALF;
              this.fxBuf[fb + 2] = (ty << Q10_SHIFT) + Q10_HALF;
              this.fxBuf[fb + 3] = TIDEBREAK_TUNING.lureRangeTiles * Q10_SCALE;
              this.fxBuf[fb + 4] = 0;
              this.fxBuf[fb + 5] = 0;
              this.fxCount += 1;
            }
            worldChanged = true;
          }
        }
      }
    }

    if (terrainChanged) {
      this.terrainVersion = (this.terrainVersion + 1) >>> 0;
      this.enemyFlowDirty = true;
      this.friendlyFlowDirty = true;
    }
    if (worldChanged) this.worldVersion = (this.worldVersion + 1) >>> 0;
  }

  public step(tick: number, commands: readonly TidebreakCommand[]): void {
    this.tick = tick >>> 0;
    this.fxCount = 0;
    this.rebuiltFlowThisTick = false;
    if (this.matchStatus !== MATCH_ACTIVE) return;

    this.applyCommands(commands);
    if (this.enemyFlowDirty || this.friendlyFlowDirty) {
      this.rebuildFlows(this.enemyFlowDirty, this.friendlyFlowDirty);
      this.rebuiltFlowThisTick = true;
    }

    this.wave = (1 + Math.trunc(this.tick / TIDEBREAK_TUNING.wavePeriodTicks)) >>> 0;
    if (this.tick % TIDEBREAK_TUNING.passiveFluxIntervalTicks === 0) {
      this.resources += TIDEBREAK_TUNING.passiveFluxAmount;
    }
    this.spatialGrid.rebuild(this.posX, this.posY, this.activeUnits);
    this.stepStructures();
    this.stepUnits();
    this.compactDeadUnits();

    if (this.coreHp <= 0) {
      this.coreHp = 0;
      this.matchStatus = MATCH_DEFEAT;
      this.worldVersion = (this.worldVersion + 1) >>> 0;
      return;
    }
    let hivesAlive = 0;
    for (let s = 0; s < this.structureCount; s += 1) {
      const b = s * STRUCT_STRIDE_I32;
      if (((this.structs[b + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_HIVE && (this.structs[b + ST_HP] ?? 0) > 0) {
        hivesAlive += 1;
      }
    }
    if (hivesAlive === 0) {
      this.matchStatus = MATCH_VICTORY;
      this.worldVersion = (this.worldVersion + 1) >>> 0;
    }
  }

  private stepStructures(): void {
    const g = this.gridSize;
    const maxCoord = (g - 1) * Q10_SCALE - 1;
    const friendlyCap = Math.trunc((this.maxUnits * TIDEBREAK_TUNING.friendlyCapPct) / 100);
    const enemyCap = this.maxUnits - friendlyCap;
    const batchBase = clampInt(Math.trunc(this.maxUnits / 800), 2, 96);
    const shouldSpawn = this.tick % TIDEBREAK_TUNING.spawnIntervalTicks === 0;

    for (let s = 0; s < this.structureCount; s += 1) {
      const b = s * STRUCT_STRIDE_I32;
      if ((this.structs[b + ST_HP] ?? 0) <= 0) continue;
      const kind = (this.structs[b + ST_KIND_TEAM] ?? 0) & 0xff;
      const sx = this.structs[b + ST_X] ?? 0;
      const sy = this.structs[b + ST_Y] ?? 0;

      if (kind === STRUCT_TURRET) {
        const cd = (this.structs[b + ST_CD] ?? 0) - 1;
        if (cd > 0) {
          this.structs[b + ST_CD] = cd;
          continue;
        }
        const cxQ = (sx << Q10_SHIFT) + Q10_HALF;
        const cyQ = (sy << Q10_SHIFT) + Q10_HALF;
        const found = this.spatialGrid.queryRadius(
          cxQ,
          cyQ,
          TIDEBREAK_TUNING.turretRangeQ10,
          this.posX,
          this.posY,
          this.turretQueryOut,
          TIDEBREAK_TUNING.turretMaxTargets,
        );
        let hits = 0;
        let lx = cxQ;
        let ly = cyQ;
        for (let k = 0; k < found; k += 1) {
          const uid = this.turretQueryOut[k] ?? 0;
          const e = uid * UNIT_EXTRA_STRIDE_I32;
          if (((this.unitExtra[e + UE_META] ?? 0) & 0x3) !== TEAM_ENEMY) continue;
          const uhp = this.unitExtra[e + UE_HP] ?? 0;
          if (uhp <= 0) continue;
          this.unitExtra[e + UE_HP] = uhp - TIDEBREAK_TUNING.turretDamage;
          this.unitExtra[e + UE_FLASH] = ((this.unitExtra[e + UE_FLASH] ?? 0) & ~0xff) | 4;
          lx = this.posX[uid] ?? cxQ;
          ly = this.posY[uid] ?? cyQ;
          hits += 1;
        }
        if (hits > 0) {
          this.structs[b + ST_CD] = TIDEBREAK_TUNING.turretCooldownTicks;
          if (this.fxCount < MAX_FX_EVENTS_PER_TICK) {
            const fb = this.fxCount * FX_STRIDE_I32;
            this.fxBuf[fb] = FX_TURRET_PULSE;
            this.fxBuf[fb + 1] = cxQ;
            this.fxBuf[fb + 2] = cyQ;
            this.fxBuf[fb + 3] = lx;
            this.fxBuf[fb + 4] = ly;
            this.fxBuf[fb + 5] = hits;
            this.fxCount += 1;
          }
        }
      } else if (kind === STRUCT_SPAWNER && shouldSpawn) {
        let n = 0;
        while (n < batchBase && this.friendlyUnits < friendlyCap && this.activeUnits < this.maxUnits) {
          const ux = clampInt((sx + this.prng.nextRange(-2, 2)) * Q10_SCALE + this.prng.nextInt(Q10_SCALE), Q10_SCALE, maxCoord);
          const uy = clampInt((sy + this.prng.nextRange(-2, 2)) * Q10_SCALE + this.prng.nextInt(Q10_SCALE), Q10_SCALE, maxCoord);
          this.spawnUnit(TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, s);
          n += 1;
        }
        if (n > 0 && (this.tick + s * 5) % 20 === 0 && this.fxCount < MAX_FX_EVENTS_PER_TICK) {
          const fb = this.fxCount * FX_STRIDE_I32;
          this.fxBuf[fb] = FX_SPAWN_PULSE;
          this.fxBuf[fb + 1] = (sx << Q10_SHIFT) + Q10_HALF;
          this.fxBuf[fb + 2] = (sy << Q10_SHIFT) + Q10_HALF;
          this.fxBuf[fb + 3] = n;
          this.fxBuf[fb + 4] = 0;
          this.fxBuf[fb + 5] = 0;
          this.fxCount += 1;
        }
      } else if (kind === STRUCT_HIVE && shouldSpawn) {
        const enemyBatch = batchBase + clampInt(this.wave - 1, 0, 24);
        let n = 0;
        while (n < enemyBatch && this.enemyUnits < enemyCap && this.activeUnits < this.maxUnits) {
          const ux = clampInt((sx + this.prng.nextRange(-3, 3)) * Q10_SCALE + this.prng.nextInt(Q10_SCALE), Q10_SCALE, maxCoord);
          const uy = clampInt((sy + this.prng.nextRange(-3, 3)) * Q10_SCALE + this.prng.nextInt(Q10_SCALE), Q10_SCALE, maxCoord);
          this.spawnUnit(TEAM_ENEMY, (this.tick + n) % 6 === 0 ? UNIT_BREACHER : UNIT_SWARMER, ux, uy, s);
          n += 1;
        }
      }
    }
  }

  private stepUnits(): void {
    const g = this.gridSize;
    const minCoord = Q10_SCALE;
    const maxCoord = (g - 1) * Q10_SCALE - 1;
    const cx = g >> 1;
    const cy = g >> 1;
    const cellStart = this.spatialGrid.cellStart;
    const cellCursor = this.spatialGrid.cellCursor;
    const sortedIds = this.spatialGrid.sortedUnitIds;
    const grid = this.grid;
    const uxArr = this.unitExtra;
    const maxDelta = TIDEBREAK_TUNING.maxStepDeltaQ10;
    let terrainBreached = false;
    let hiveDestroyed = false;

    let lureCount = 0;
    for (let s = 0; s < this.structureCount && lureCount < 16; s += 1) {
      const sb = s * STRUCT_STRIDE_I32;
      if (((this.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_LURE && (this.structs[sb + ST_HP] ?? 0) > 0) {
        this.activeLureSlots[lureCount] = s;
        this.activeLureX[lureCount] = this.structs[sb + ST_X] ?? 0;
        this.activeLureY[lureCount] = this.structs[sb + ST_Y] ?? 0;
        lureCount += 1;
      }
    }
    const beaconOrbitR2 = TIDEBREAK_TUNING.beaconOrbitRadiusTiles * TIDEBREAK_TUNING.beaconOrbitRadiusTiles;
    const beaconInnerR2 = TIDEBREAK_TUNING.beaconInnerRadiusTiles * TIDEBREAK_TUNING.beaconInnerRadiusTiles;
    const lureRangeR2 = TIDEBREAK_TUNING.lureRangeTiles * TIDEBREAK_TUNING.lureRangeTiles;
    const lureFeedR2 = TIDEBREAK_TUNING.lureFeedRadiusTiles * TIDEBREAK_TUNING.lureFeedRadiusTiles;

    for (let i = 0; i < this.activeUnits; i += 1) {
      const px = this.posX[i] ?? 0;
      const py = this.posY[i] ?? 0;
      const e = i * UNIT_EXTRA_STRIDE_I32;
      uxArr[e + UE_PREV_X] = px;
      uxArr[e + UE_PREV_Y] = py;
      if ((uxArr[e + UE_HP] ?? 0) <= 0) continue;

      const meta = uxArr[e + UE_META] ?? 0;
      const team = meta & 0x3;
      const kind = (meta >>> 2) & 0xf;
      const flWord = uxArr[e + UE_FLASH] ?? 0;
      if ((flWord & 0xff) > 0) uxArr[e + UE_FLASH] = (flWord & ~0xff) | ((flWord & 0xff) - 1);

      const tx = clampInt(px >> Q10_SHIFT, 0, g - 1);
      const ty = clampInt(py >> Q10_SHIFT, 0, g - 1);
      const flow = team === TEAM_FRIENDLY ? this.friendlyFlow : this.enemyFlow;
      flow.sampleVectorQ10(tx, ty, this.flowVec, 0);
      let steerX = this.flowVec[0] ?? 0;
      let steerY = this.flowVec[1] ?? 0;

      // Replace 8-direction octile quantization with smooth 360-degree radial steering in open water
      // while preserving exact FlowField pathing whenever routing around walls.
      const goalBaseX = team === TEAM_FRIENDLY ? this.beaconX : cx;
      const goalBaseY = team === TEAM_FRIENDLY ? this.beaconY : cy;
      const spreadAng = (i * 7) & 255;
      const goalX = goalBaseX + ((COS_LUT_Q10[spreadAng] ?? 0) >> 7);
      const goalY = goalBaseY + ((SIN_LUT_Q10[spreadAng] ?? 0) >> 7);
      const rdx = goalX - tx;
      const rdy = goalY - ty;
      const arx = rdx < 0 ? -rdx : rdx;
      const ary = rdy < 0 ? -rdy : rdy;
      const rMax = arx > ary ? arx : ary;
      const rMin = arx > ary ? ary : arx;
      const rLen = rMax + ((rMin * 3) >> 3);
      if (rLen > 2) {
        const radX = Math.trunc((rdx * Q10_SCALE) / rLen);
        const radY = Math.trunc((rdy * Q10_SCALE) / rLen);
        const dot = (steerX * radX + steerY * radY) >> Q10_SHIFT;
        if (dot >= 450) {
          const stepX = radX > 256 ? 1 : radX < -256 ? -1 : 0;
          const stepY = radY > 256 ? 1 : radY < -256 ? -1 : 0;
          const p1x = clampInt(tx + stepX, 0, g - 1);
          const p1y = clampInt(ty + stepY, 0, g - 1);
          const p2x = clampInt(tx + stepX * 2, 0, g - 1);
          const p2y = clampInt(ty + stepY * 2, 0, g - 1);
          if (
            !isWallCell(grid[p1y * g + p1x] ?? TILE_EMPTY) &&
            !isWallCell(grid[p2y * g + p2x] ?? TILE_EMPTY)
          ) {
            steerX = radX;
            steerY = radY;
          }
        }
      }

      if (team === TEAM_FRIENDLY) {
        const bdx = tx - this.beaconX;
        const bdy = ty - this.beaconY;
        const bd2 = bdx * bdx + bdy * bdy;
        if (bd2 <= beaconOrbitR2) {
          steerX = (-bdy * 64) | 0;
          steerY = (bdx * 64) | 0;
          if (bd2 < beaconInnerR2) {
            if (bdx === 0 && bdy === 0) {
              const oa = (i * 19) & 255;
              steerX = (steerX + ((COS_LUT_Q10[oa] ?? 0) >> 1)) | 0;
              steerY = (steerY + ((SIN_LUT_Q10[oa] ?? 0) >> 1)) | 0;
            } else {
              steerX = (steerX + bdx * 110) | 0;
              steerY = (steerY + bdy * 110) | 0;
            }
          }
        }
      } else if (lureCount > 0) {
        let bestIdx = -1;
        let bestD2 = lureRangeR2 + 1;
        for (let l = 0; l < lureCount; l += 1) {
          const slot = this.activeLureSlots[l] ?? 0;
          if ((this.structs[slot * STRUCT_STRIDE_I32 + ST_HP] ?? 0) <= 0) continue;
          const ldx = (this.activeLureX[l] ?? 0) - tx;
          const ldy = (this.activeLureY[l] ?? 0) - ty;
          const d2 = ldx * ldx + ldy * ldy;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = l;
          }
        }
        if (bestIdx >= 0) {
          const ldx = (this.activeLureX[bestIdx] ?? 0) - tx;
          const ldy = (this.activeLureY[bestIdx] ?? 0) - ty;
          if (bestD2 <= lureFeedR2) {
            steerX = (-ldy * 96 + ldx * 32) | 0;
            steerY = (ldx * 96 + ldy * 32) | 0;
            if (((this.tick + i) & 3) === 0) {
              const sb = (this.activeLureSlots[bestIdx] ?? 0) * STRUCT_STRIDE_I32;
              const nextLureHp = (this.structs[sb + ST_HP] ?? 0) - 1;
              if (nextLureHp <= 0) {
                this.structs[sb + ST_HP] = 0;
                hiveDestroyed = true;
              } else {
                this.structs[sb + ST_HP] = nextLureHp;
              }
            }
          } else {
            steerX = clampInt(ldx * 48, -1024, 1024);
            steerY = clampInt(ldy * 48, -1024, 1024);
          }
        }
      }

      const wAng = ((i * 13) + (this.tick >>> 2)) & 255;
      steerX = (steerX + ((COS_LUT_Q10[wAng] ?? 0) >> 2)) | 0;
      steerY = (steerY + ((SIN_LUT_Q10[wAng] ?? 0) >> 2)) | 0;

      const cell = ty * g + tx;
      const start = cellStart[cell] ?? 0;
      const end = cellCursor[cell] ?? 0;
      let sepX = 0;
      let sepY = 0;
      let engaged = false;
      let checked = 0;

      for (let k = start; k < end && checked < 6; k += 1) {
        const other = sortedIds[k] ?? 0;
        if (other === i) continue;
        const oe = other * UNIT_EXTRA_STRIDE_I32;
        const otherHp = uxArr[oe + UE_HP] ?? 0;
        if (otherHp <= 0) continue;
        checked += 1;
        if (((uxArr[oe + UE_META] ?? 0) & 0x3) !== team) {
          const dmg =
            team === TEAM_FRIENDLY
              ? TIDEBREAK_TUNING.friendlyDamage
              : kind === UNIT_BREACHER
                ? TIDEBREAK_TUNING.enemyBreacherDamage
                : TIDEBREAK_TUNING.enemySwarmerDamage;
          uxArr[oe + UE_HP] = otherHp - dmg;
          uxArr[oe + UE_FLASH] = ((uxArr[oe + UE_FLASH] ?? 0) & ~0xff) | 4;
          engaged = true;
          break;
        }
        const dx = px - (this.posX[other] ?? 0);
        const dy = py - (this.posY[other] ?? 0);
        sepX = (sepX + (dx > 0 ? 240 : dx < 0 ? -240 : (i & 1) === 0 ? 120 : -120)) | 0;
        sepY = (sepY + (dy > 0 ? 240 : dy < 0 ? -240 : (i & 2) === 0 ? 120 : -120)) | 0;
      }

      const baseSpeed =
        team === TEAM_FRIENDLY
          ? TIDEBREAK_TUNING.friendlySpeedQ10
          : kind === UNIT_BREACHER
            ? TIDEBREAK_TUNING.enemyBreacherSpeedQ10
            : TIDEBREAK_TUNING.enemySwarmerSpeedQ10;
      const jitter = (((Math.imul(i, 2654435761) >>> 24) & 63) - 32);
      const speed = (baseSpeed + ((baseSpeed * jitter) >> 8)) | 0;
      steerX = (steerX + sepX) | 0;
      steerY = (steerY + sepY) | 0;
      let vx = (mulQ10(uxArr[e + UE_VX] ?? 0, 560) + mulQ10(steerX, speed)) | 0;
      let vy = (mulQ10(uxArr[e + UE_VY] ?? 0, 560) + mulQ10(steerY, speed)) | 0;
      if (engaged) {
        vx >>= 1;
        vy >>= 1;
      }
      vx = clampInt(vx, -maxDelta, maxDelta);
      vy = clampInt(vy, -maxDelta, maxDelta);

      const nx = clampInt((px + vx) | 0, minCoord, maxCoord);
      const ny = clampInt((py + vy) | 0, minCoord, maxCoord);
      const ntx = nx >> Q10_SHIFT;
      const nty = ny >> Q10_SHIFT;
      const nCell = nty * g + ntx;
      const dest = grid[nCell] ?? TILE_EMPTY;

      if (isWallCell(dest)) {
        if (team === TEAM_ENEMY) {
          const rem = dest - (kind === UNIT_BREACHER ? TIDEBREAK_TUNING.breacherWallDamage : TIDEBREAK_TUNING.enemyWallDamage);
          if (rem <= 0) {
            grid[nCell] = TILE_EMPTY;
            this.enemyFlow.costField[nCell] = COST_OPEN;
            this.enemyFlow.markDirtyCell(nCell);
            this.friendlyFlow.costField[nCell] = COST_OPEN;
            this.friendlyFlow.markDirtyCell(nCell);
            this.wallCount -= 1;
            terrainBreached = true;
          } else {
            grid[nCell] = rem;
          }
          uxArr[e + UE_VX] = 0;
          uxArr[e + UE_VY] = 0;
        } else if (!isWallCell(grid[ty * g + ntx] ?? 0)) {
          this.posX[i] = nx;
          uxArr[e + UE_VX] = vx;
          uxArr[e + UE_VY] = 0;
        } else if (!isWallCell(grid[nty * g + tx] ?? 0)) {
          this.posY[i] = ny;
          uxArr[e + UE_VX] = 0;
          uxArr[e + UE_VY] = vy;
        } else {
          uxArr[e + UE_VX] = 0;
          uxArr[e + UE_VY] = 0;
        }
        continue;
      }

      this.posX[i] = nx;
      this.posY[i] = ny;
      uxArr[e + UE_VX] = vx;
      uxArr[e + UE_VY] = vy;

      if (team === TEAM_ENEMY && (dest === TILE_CORE || (Math.abs(ntx - cx) <= 2 && Math.abs(nty - cy) <= 2))) {
        this.coreHp -= kind === UNIT_BREACHER ? 24 : 10;
        uxArr[e + UE_HP] = 0;
      } else if (team === TEAM_FRIENDLY && dest === TILE_HIVE) {
        for (let s = 0; s < this.structureCount; s += 1) {
          const b = s * STRUCT_STRIDE_I32;
          if (((this.structs[b + ST_KIND_TEAM] ?? 0) & 0xff) !== STRUCT_HIVE) continue;
          const shp = this.structs[b + ST_HP] ?? 0;
          if (shp <= 0) continue;
          const hx = this.structs[b + ST_X] ?? 0;
          const hy = this.structs[b + ST_Y] ?? 0;
          if (Math.abs(ntx - hx) <= 2 && Math.abs(nty - hy) <= 2) {
            const nextHp = shp - TIDEBREAK_TUNING.friendlyDamage;
            if (nextHp <= 0) {
              this.structs[b + ST_HP] = 0;
              this.resources += TIDEBREAK_TUNING.hiveKillReward;
              for (let dy = -1; dy <= 1; dy += 1) {
                for (let dx = -1; dx <= 1; dx += 1) {
                  const hc = (hy + dy) * g + (hx + dx);
                  if (grid[hc] === TILE_HIVE) {
                    grid[hc] = TILE_EMPTY;
                    terrainBreached = true;
                  }
                }
              }
              hiveDestroyed = true;
            } else {
              this.structs[b + ST_HP] = nextHp;
            }
            break;
          }
        }
      }
    }

    if (terrainBreached) {
      this.terrainVersion = (this.terrainVersion + 1) >>> 0;
      this.rebuildFlows(true, true, false);
      this.rebuiltFlowThisTick = true;
    }
    if (hiveDestroyed) this.worldVersion = (this.worldVersion + 1) >>> 0;
  }

  private compactDeadUnits(): void {
    let i = 0;
    const ux = this.unitExtra;
    while (i < this.activeUnits) {
      const e = i * UNIT_EXTRA_STRIDE_I32;
      if ((ux[e + UE_HP] ?? 0) > 0) {
        i += 1;
        continue;
      }
      if (((ux[e + UE_META] ?? 0) & 0x3) === TEAM_FRIENDLY) {
        this.friendlyUnits -= 1;
      } else {
        this.enemyUnits -= 1;
        this.kills = (this.kills + 1) >>> 0;
        this.resources += TIDEBREAK_TUNING.enemyKillReward;
      }
      const last = this.activeUnits - 1;
      this.activeUnits = last;
      if (i < last) {
        this.posX[i] = this.posX[last] ?? 0;
        this.posY[i] = this.posY[last] ?? 0;
        const le = last * UNIT_EXTRA_STRIDE_I32;
        for (let f = 0; f < UNIT_EXTRA_STRIDE_I32; f += 1) {
          ux[e + f] = ux[le + f] ?? 0;
        }
      }
    }
  }

  public hash(): StateDigest {
    let s0: number = FNV1A_OFFSET_BASIS;
    s0 = fnv1aU32(s0, this.tick);
    s0 = fnv1aU32(s0, this.branchId);
    s0 = fnv1aU32(s0, this.seed);
    s0 = fnv1aU32(s0, this.prng.hash());
    s0 = fnv1aU32(s0, this.gridSize);
    s0 = fnv1aU32(s0, this.maxUnits);
    s0 = fnv1aU32(s0, this.tickHz);
    s0 = fnv1aU32(s0, this.activeUnits);
    s0 = fnv1aU32(s0, this.structureCount);
    s0 = fnv1aI32(s0, this.coreHp);
    s0 = fnv1aI32(s0, this.coreMaxHp);
    s0 = fnv1aI32(s0, this.resources);
    s0 = fnv1aU32(s0, this.wave);
    s0 = fnv1aU32(s0, this.kills);
    s0 = fnv1aU32(s0, this.matchStatus);
    s0 = fnv1aI32(s0, this.beaconX);
    s0 = fnv1aI32(s0, this.beaconY);
    s0 = fnv1aU32(s0, this.wallCount);
    s0 = fnv1aU32(s0, this.worldVersion);
    s0 = fnv1aU32(s0, this.terrainVersion);

    const s1 = fnv1aBytes(this.grid, 0, this.gridSize * this.gridSize, FNV1A_OFFSET_BASIS);
    const s2 = fnv1aI32Array(this.structs, this.structureCount * STRUCT_STRIDE_I32, FNV1A_OFFSET_BASIS);

    let s3: number = FNV1A_OFFSET_BASIS;
    s3 = fnv1aI32Array(this.posX, this.activeUnits, s3);
    s3 = fnv1aI32Array(this.posY, this.activeUnits, s3);
    s3 = fnv1aI32Array(this.unitExtra, this.activeUnits * UNIT_EXTRA_STRIDE_I32, s3);

    let s4: number = FNV1A_OFFSET_BASIS;
    s4 = fnv1aU32(s4, this.enemyFlow.hash());
    s4 = fnv1aU32(s4, this.friendlyFlow.hash());
    return createStateDigest(s0, s1, s2, s3, s4);
  }

  public serializeInto(dest: Uint8Array): number {
    const cells = this.gridSize * this.gridSize;
    const total = computeTidebreakSnapshotBytes(this.gridSize, this.activeUnits);
    if (dest.byteLength < total) throw new RangeError(`dest too small: ${dest.byteLength} < ${total}`);
    const dv = new DataView(dest.buffer, dest.byteOffset, total);
    const [p0, p1, p2, p3] = this.prng.getState();
    const hdr = [
      TIDEBREAK_SNAPSHOT_MAGIC, TIDEBREAK_SNAPSHOT_VERSION, this.tick, this.branchId, this.seed,
      p0, p1, p2, p3, this.gridSize, this.maxUnits, this.tickHz, this.activeUnits, this.structureCount,
      this.coreHp, this.coreMaxHp, this.resources, this.wave, this.kills, this.matchStatus,
      this.beaconX, this.beaconY, this.wallCount, this.worldVersion, this.terrainVersion, 0,
    ];
    for (let i = 0; i < hdr.length; i += 1) dv.setUint32(i * 4, (hdr[i] ?? 0) >>> 0, true);

    let off: number = SNAPSHOT_HEADER_BYTES;
    dest.set(this.grid.subarray(0, cells), off);
    off += cells;

    const writeI32 = (arr: Int32Array, count: number): void => {
      for (let i = 0; i < count; i += 1) {
        dv.setInt32(off, arr[i] ?? 0, true);
        off += 4;
      }
    };
    writeI32(this.structs, MAX_STRUCTURES * STRUCT_STRIDE_I32);
    writeI32(this.posX, this.activeUnits);
    writeI32(this.posY, this.activeUnits);
    writeI32(this.unitExtra, this.activeUnits * UNIT_EXTRA_STRIDE_I32);
    return total;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(computeTidebreakSnapshotBytes(this.gridSize, this.activeUnits));
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(src: Uint8Array): void {
    if (src.byteLength < SNAPSHOT_HEADER_BYTES) throw new RangeError(`snapshot too short: ${src.byteLength}`);
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    if (dv.getUint32(0, true) !== TIDEBREAK_SNAPSHOT_MAGIC || dv.getUint32(4, true) !== TIDEBREAK_SNAPSHOT_VERSION) {
      throw new RangeError('invalid snapshot header');
    }
    const gridSize = dv.getUint32(36, true);
    const maxUnits = dv.getUint32(40, true);
    const tickHz = dv.getUint32(44, true);
    const activeUnits = dv.getUint32(48, true);
    const structureCount = dv.getUint32(52, true);
    validateTidebreakConfig({ gridSize, maxUnits, tickHz, initialUnits: 0 });
    if (activeUnits > maxUnits || structureCount > MAX_STRUCTURES || dv.getUint32(100, true) !== 0) {
      throw new RangeError('invalid snapshot bounds');
    }
    if (src.byteLength !== computeTidebreakSnapshotBytes(gridSize, activeUnits)) {
      throw new RangeError('snapshot length mismatch');
    }

    this.gridSize = gridSize;
    this.maxUnits = maxUnits;
    this.tickHz = tickHz;
    this.allocateBuffers(gridSize, maxUnits);

    this.tick = dv.getUint32(8, true);
    this.branchId = dv.getUint32(12, true);
    this.seed = dv.getUint32(16, true);
    this.prng.setState(dv.getUint32(20, true), dv.getUint32(24, true), dv.getUint32(28, true), dv.getUint32(32, true));
    this.activeUnits = activeUnits;
    this.structureCount = structureCount;
    this.coreHp = dv.getInt32(56, true);
    this.coreMaxHp = dv.getInt32(60, true);
    this.resources = dv.getInt32(64, true);
    this.wave = dv.getUint32(68, true);
    this.kills = dv.getUint32(72, true);
    const rawStatus = dv.getUint32(76, true);
    this.matchStatus = rawStatus === MATCH_VICTORY ? MATCH_VICTORY : rawStatus === MATCH_DEFEAT ? MATCH_DEFEAT : MATCH_ACTIVE;
    this.beaconX = dv.getInt32(80, true);
    this.beaconY = dv.getInt32(84, true);
    this.wallCount = dv.getUint32(88, true);
    this.worldVersion = dv.getUint32(92, true);
    this.terrainVersion = dv.getUint32(96, true);

    const cells = gridSize * gridSize;
    let off: number = SNAPSHOT_HEADER_BYTES;
    this.grid.set(src.subarray(off, off + cells), 0);
    off += cells;

    const readI32 = (arr: Int32Array, count: number): void => {
      for (let i = 0; i < count; i += 1) {
        arr[i] = dv.getInt32(off, true);
        off += 4;
      }
    };
    readI32(this.structs, MAX_STRUCTURES * STRUCT_STRIDE_I32);
    readI32(this.posX, activeUnits);
    readI32(this.posY, activeUnits);
    readI32(this.unitExtra, activeUnits * UNIT_EXTRA_STRIDE_I32);

    let fCount = 0;
    let eCount = 0;
    for (let i = 0; i < activeUnits; i += 1) {
      if (((this.unitExtra[i * UNIT_EXTRA_STRIDE_I32 + UE_META] ?? 0) & 0x3) === TEAM_FRIENDLY) fCount += 1;
      else eCount += 1;
    }
    this.friendlyUnits = fCount;
    this.enemyUnits = eCount;
    this.fxCount = 0;
    this.syncFlowCosts();
    this.rebuildFlows(true, true, true);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion: number = -1,
  ): PackedFrameMeta<TidebreakWorldDelta, TidebreakHudState> {
    const out = new Int32Array(unitBuf);
    const maxOut = Math.min(Math.trunc(out.length / UNIT_STRIDE_I32), MAX_PACKED_RENDER_UNITS);
    const { minX, minY, maxX, maxY } = this.viewport;
    const ux = this.unitExtra;

    let visible = 0;
    for (let i = 0; i < this.activeUnits && visible < maxOut; i += 1) {
      const x = this.posX[i] ?? 0;
      const y = this.posY[i] ?? 0;
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      const b = visible * UNIT_STRIDE_I32;
      const e = i * UNIT_EXTRA_STRIDE_I32;
      const meta = ux[e + UE_META] ?? 0;
      const flash = ((ux[e + UE_FLASH] ?? 0) & 0xff) > 0 ? 1 : 0;
      out[b] = ux[e + UE_PREV_X] ?? x;
      out[b + 1] = ux[e + UE_PREV_Y] ?? y;
      out[b + 2] = x;
      out[b + 3] = y;
      out[b + 4] = (meta & 0x3f) | (flash << 6);
      out[b + 5] = ux[e + UE_HP] ?? 0;
      visible += 1;
    }

    let hivesAlive = 0;
    let hivesTotal = 0;
    let spawnerCount = 0;
    let turretCount = 0;
    for (let s = 0; s < this.structureCount; s += 1) {
      const sb = s * STRUCT_STRIDE_I32;
      const kind = (this.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff;
      const shp = this.structs[sb + ST_HP] ?? 0;
      if (kind === STRUCT_HIVE) {
        hivesTotal += 1;
        if (shp > 0) hivesAlive += 1;
      } else if (kind === STRUCT_SPAWNER && shp > 0) {
        spawnerCount += 1;
      } else if (kind === STRUCT_TURRET && shp > 0) {
        turretCount += 1;
      }
    }

    const needGrid = lastTerrainVersion !== this.terrainVersion;
    const needWorld = needGrid || lastWorldVersion !== this.worldVersion || hivesAlive !== hivesTotal;
    const worldDelta: TidebreakWorldDelta | null = needWorld
      ? {
          gridSize: this.gridSize,
          grid: needGrid ? this.grid.slice(0, this.gridSize * this.gridSize) : null,
          structures: this.structs.slice(0, this.structureCount * STRUCT_STRIDE_I32),
          structureCount: this.structureCount,
          beaconX: this.beaconX,
          beaconY: this.beaconY,
        }
      : null;

    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: visible,
      worldVersion: this.worldVersion,
      terrainVersion: this.terrainVersion,
      worldDelta,
      fxEvents: this.fxCount > 0 ? this.fxBuf.slice(0, this.fxCount * FX_STRIDE_I32) : null,
      hud: {
        tick: this.tick,
        gridSize: this.gridSize,
        maxUnits: this.maxUnits,
        totalUnits: this.activeUnits,
        visibleUnits: visible,
        friendlyUnits: this.friendlyUnits,
        enemyUnits: this.enemyUnits,
        coreHp: this.coreHp,
        coreMaxHp: this.coreMaxHp,
        resources: this.resources,
        wave: this.wave,
        kills: this.kills,
        hivesAlive,
        hivesTotal,
        spawnerCount,
        turretCount,
        wallCount: this.wallCount,
        matchStatus: this.matchStatus,
        beaconX: this.beaconX,
        beaconY: this.beaconY,
        rebuiltFlowThisTick: this.rebuiltFlowThisTick,
        snapshotBytesEstimate: computeTidebreakSnapshotBytes(this.gridSize, this.activeUnits),
      },
      hashes: this.hash(),
    };
  }
}

export function createTidebreakSim(): TidebreakSim {
  return new TidebreakSim();
}
