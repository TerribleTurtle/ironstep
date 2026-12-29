import { FX_STRIDE_I32, Prng, Q10_SCALE, Q10_SHIFT, clampInt } from '@terribleturtles/ironstep/sim';
import {
  COST_IMPASSABLE,
  COST_OPEN,
  COST_WALL,
  FlowField,
  SpatialGrid,
} from '@terribleturtles/ironstep/spatial';
import {
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  MAX_FX_EVENTS_PER_TICK,
  MAX_STRUCTURES,
  STRUCT_STRIDE_I32,
  TEAM_FRIENDLY,
  TIDEBREAK_TICK_HZ,
  TIDEBREAK_TUNING,
  TILE_EMPTY,
  TILE_WALL_MAX_HP,
  UNIT_BREACHER,
  UNIT_EXTRA_STRIDE_I32,
} from './config.ts';
import type { TidebreakMatchStatus, TidebreakViewportRect } from './config.ts';

// Per-unit extra layout in `unitExtra` (stride = 8 i32s; paired with posX/posY = 40 B/unit)
export const UE_PREV_X = 0 as const;
export const UE_PREV_Y = 1 as const;
export const UE_VX = 2 as const;
export const UE_VY = 3 as const;
export const UE_HP = 4 as const;
export const UE_MAX_HP = 5 as const;
export const UE_META = 6 as const; // team | (kind << 2)
export const UE_FLASH = 7 as const; // hit flash ticks | (homeIdx << 8)

// Per-structure layout in `structs` (stride = 6 i32s = 24 B)
export const ST_KIND_TEAM = 0 as const; // kind | (team << 8)
export const ST_X = 1 as const;
export const ST_Y = 2 as const;
export const ST_HP = 3 as const;
export const ST_MAX_HP = 4 as const;
export const ST_CD = 5 as const;

export function isWallCell(v: number): boolean {
  return v > TILE_EMPTY && v <= TILE_WALL_MAX_HP;
}

export interface TidebreakSimState {
  gridSize: number;
  maxUnits: number;
  tickHz: number;
  seed: number;
  tick: number;
  branchId: number;
  readonly prng: Prng;

  activeUnits: number;
  friendlyUnits: number;
  enemyUnits: number;
  structureCount: number;
  coreHp: number;
  coreMaxHp: number;
  resources: number;
  wave: number;
  kills: number;
  wallCount: number;
  matchStatus: TidebreakMatchStatus;
  beaconX: number;
  beaconY: number;
  worldVersion: number;
  terrainVersion: number;
  rebuiltFlowThisTick: boolean;

  grid: Uint8Array;
  enemyFlow: FlowField;
  friendlyFlow: FlowField;
  spatialGrid: SpatialGrid;
  enemyFlowDirty: boolean;
  friendlyFlowDirty: boolean;

  posX: Int32Array;
  posY: Int32Array;
  unitExtra: Int32Array;
  readonly structs: Int32Array;

  readonly turretQueryOut: Int32Array;
  readonly fxBuf: Int32Array;
  fxCount: number;
  readonly flowVec: Int32Array;
  readonly activeLureSlots: Int32Array;
  readonly activeLureX: Int32Array;
  readonly activeLureY: Int32Array;

  viewport: TidebreakViewportRect;
}

export function createInitialTidebreakState(): TidebreakSimState {
  return {
    gridSize: DEFAULT_GRID_SIZE,
    maxUnits: DEFAULT_UNIT_CAP,
    tickHz: TIDEBREAK_TICK_HZ,
    seed: 1,
    tick: 0,
    branchId: 0,
    prng: new Prng(1),

    activeUnits: 0,
    friendlyUnits: 0,
    enemyUnits: 0,
    structureCount: 0,
    coreHp: TIDEBREAK_TUNING.coreMaxHp,
    coreMaxHp: TIDEBREAK_TUNING.coreMaxHp,
    resources: TIDEBREAK_TUNING.startingResources,
    wave: 1,
    kills: 0,
    wallCount: 0,
    matchStatus: MATCH_ACTIVE,
    beaconX: 0,
    beaconY: 0,
    worldVersion: 1,
    terrainVersion: 1,
    rebuiltFlowThisTick: false,

    grid: new Uint8Array(0),
    enemyFlow: new FlowField(32, 32),
    friendlyFlow: new FlowField(32, 32),
    spatialGrid: new SpatialGrid(32, 32, 32, Q10_SHIFT),
    enemyFlowDirty: false,
    friendlyFlowDirty: false,

    posX: new Int32Array(0),
    posY: new Int32Array(0),
    unitExtra: new Int32Array(0),
    structs: new Int32Array(MAX_STRUCTURES * STRUCT_STRIDE_I32),

    turretQueryOut: new Int32Array(TIDEBREAK_TUNING.turretMaxTargets),
    fxBuf: new Int32Array(MAX_FX_EVENTS_PER_TICK * FX_STRIDE_I32),
    fxCount: 0,
    flowVec: new Int32Array(2),
    activeLureSlots: new Int32Array(16),
    activeLureX: new Int32Array(16),
    activeLureY: new Int32Array(16),

    viewport: {
      minX: 0,
      minY: 0,
      maxX: DEFAULT_GRID_SIZE * Q10_SCALE,
      maxY: DEFAULT_GRID_SIZE * Q10_SCALE,
    },
  };
}

export function allocateSimBuffers(
  state: TidebreakSimState,
  gridSize: number,
  maxUnits: number,
): void {
  const cells = gridSize * gridSize;
  if (state.grid.length !== cells) {
    state.grid = new Uint8Array(cells);
    state.enemyFlow = new FlowField(gridSize, gridSize);
    state.friendlyFlow = new FlowField(gridSize, gridSize);
  }
  if (state.posX.length !== maxUnits) {
    state.posX = new Int32Array(maxUnits);
    state.posY = new Int32Array(maxUnits);
    state.unitExtra = new Int32Array(maxUnits * UNIT_EXTRA_STRIDE_I32);
  }
  if (
    state.spatialGrid.width !== gridSize ||
    state.spatialGrid.height !== gridSize ||
    state.spatialGrid.maxUnits !== maxUnits
  ) {
    state.spatialGrid = new SpatialGrid(gridSize, gridSize, maxUnits, Q10_SHIFT);
  }
}

export function addStructure(
  state: TidebreakSimState,
  kind: number,
  team: number,
  tx: number,
  ty: number,
  maxHp: number,
): void {
  if (state.structureCount >= MAX_STRUCTURES) return;
  const b = state.structureCount * STRUCT_STRIDE_I32;
  state.structureCount += 1;
  state.structs[b + ST_KIND_TEAM] = (kind & 0xff) | ((team & 0xff) << 8);
  state.structs[b + ST_X] = tx;
  state.structs[b + ST_Y] = ty;
  state.structs[b + ST_HP] = maxHp;
  state.structs[b + ST_MAX_HP] = maxHp;
  state.structs[b + ST_CD] = 0;
}

export function placeWallRaw(state: TidebreakSimState, tx: number, ty: number): void {
  const g = state.gridSize;
  if (tx <= 0 || tx >= g - 1 || ty <= 0 || ty >= g - 1) return;
  const cell = ty * g + tx;
  if ((state.grid[cell] ?? TILE_EMPTY) !== TILE_EMPTY) return;
  state.grid[cell] = TILE_WALL_MAX_HP;
  state.wallCount += 1;
}

export function spawnUnit(
  state: TidebreakSimState,
  team: number,
  kind: number,
  xQ10: number,
  yQ10: number,
  homeIdx: number,
): void {
  if (state.activeUnits >= state.maxUnits) return;
  const idx = state.activeUnits;
  state.activeUnits = idx + 1;
  if (team === TEAM_FRIENDLY) state.friendlyUnits += 1;
  else state.enemyUnits += 1;
  const baseHp =
    team === TEAM_FRIENDLY
      ? TIDEBREAK_TUNING.friendlyHp
      : kind === UNIT_BREACHER
        ? TIDEBREAK_TUNING.enemyBreacherHp
        : TIDEBREAK_TUNING.enemySwarmerHp;
  state.posX[idx] = xQ10;
  state.posY[idx] = yQ10;
  const e = idx * UNIT_EXTRA_STRIDE_I32;
  state.unitExtra[e + UE_PREV_X] = xQ10;
  state.unitExtra[e + UE_PREV_Y] = yQ10;
  state.unitExtra[e + UE_VX] = 0;
  state.unitExtra[e + UE_VY] = 0;
  state.unitExtra[e + UE_HP] = baseHp;
  state.unitExtra[e + UE_MAX_HP] = baseHp;
  state.unitExtra[e + UE_META] = (team & 0x3) | ((kind & 0xf) << 2);
  state.unitExtra[e + UE_FLASH] = (homeIdx & 0xff) << 8;
}

export function syncFlowCosts(state: TidebreakSimState): void {
  const cells = state.gridSize * state.gridSize;
  const ec = state.enemyFlow.costField;
  const fc = state.friendlyFlow.costField;
  for (let i = 0; i < cells; i += 1) {
    if (isWallCell(state.grid[i] ?? 0)) {
      ec[i] = COST_WALL;
      fc[i] = COST_IMPASSABLE;
    } else {
      ec[i] = COST_OPEN;
      fc[i] = COST_OPEN;
    }
  }
}

export function rebuildFlows(
  state: TidebreakSimState,
  enemy: boolean,
  friendly: boolean,
  forceFull = false,
): void {
  const g = state.gridSize;
  const center = (g >> 1) * g + (g >> 1);
  if (enemy) {
    if (forceFull) state.enemyFlow.compute([center]);
    else state.enemyFlow.updateDirty([center]);
    state.enemyFlowDirty = false;
  }
  if (friendly) {
    const cell = clampInt(state.beaconY, 1, g - 2) * g + clampInt(state.beaconX, 1, g - 2);
    const goal =
      (state.friendlyFlow.costField[cell] ?? COST_IMPASSABLE) !== COST_IMPASSABLE ? cell : center;
    if (forceFull) state.friendlyFlow.compute([goal]);
    else state.friendlyFlow.updateDirty([goal]);
    state.friendlyFlowDirty = false;
  }
}
