import {
  COST_BUILDING,
  COST_IMPASSABLE,
  COST_OPEN,
  COST_ROUGH,
  COST_WALL,
  FlowField,
} from '../../engine/sim/flowField.ts';
import { Prng } from '../../engine/sim/prng.ts';
import { SpatialGrid } from '../../engine/sim/spatialGrid.ts';
import { Q10_SHIFT } from '../../engine/sim/types.ts';
import {
  BUILDING_CORE,
  BUILDING_NONE,
  BUILDING_WALL,
  TILE_CLIFF,
  TILE_ROUGH,
  UNIT_FLAG_NONE,
  validateSwarmConfig,
} from './config.ts';
import type { SwarmSimConfig } from './config.ts';

/**
 * Authoritative deterministic state for the Swarm Sandbox simulation.
 * All hot entity data lives in contiguous typed-array SoA buffers; derived
 * acceleration structures (flowField, spatialGrid) are rebuilt deterministically.
 */
export interface SwarmState {
  config: SwarmSimConfig;
  seed: number;
  tick: number;
  branchId: number;
  worldVersion: number;

  readonly width: number;
  readonly height: number;
  readonly mapSize: number;
  readonly maxUnits: number;

  // Unit SoA compacted in [0 .. activeUnits - 1]
  activeUnits: number;
  readonly prevX: Int32Array;
  readonly prevY: Int32Array;
  readonly currX: Int32Array;
  readonly currY: Int32Array;
  readonly vx: Int32Array;
  readonly vy: Int32Array;
  readonly hp: Uint16Array;
  readonly maxHp: Uint16Array;
  readonly kind: Uint8Array;
  readonly flags: Uint8Array;
  readonly attackCooldown: Uint8Array;

  // World & building layers (size = width * height)
  readonly tiles: Uint8Array;
  readonly buildings: Uint8Array;
  readonly buildingHp: Uint16Array;
  readonly buildingMaxHp: Uint16Array;

  coreTileX: number;
  coreTileY: number;
  coreHp: number;
  coreMaxHp: number;
  topologyDirty: boolean;

  // Economy & telemetry counters
  credits: number;
  incomeAccumTicks: number;
  totalSpawned: number;
  totalKilled: number;
  wallsBuilt: number;
  wallsDestroyed: number;

  // Authoritative PRNG
  readonly prng: Prng;

  // Derived acceleration structures (never serialized; rebuilt on init & deserialize)
  readonly flowField: FlowField;
  readonly spatialGrid: SpatialGrid;
  goalCells: Int32Array;
  readonly sepForceScratch: Int32Array;
}

export function createSwarmState(seed: number, config: SwarmSimConfig): SwarmState {
  validateSwarmConfig(config);

  const width = config.width;
  const height = config.height;
  const mapSize = width * height;
  const maxUnits = config.maxUnits;
  const coreTileX = width >> 1;
  const coreTileY = height >> 1;

  return {
    config: { ...config },
    seed: seed >>> 0,
    tick: 0,
    branchId: 0,
    worldVersion: 1,

    width,
    height,
    mapSize,
    maxUnits,

    activeUnits: 0,
    prevX: new Int32Array(maxUnits),
    prevY: new Int32Array(maxUnits),
    currX: new Int32Array(maxUnits),
    currY: new Int32Array(maxUnits),
    vx: new Int32Array(maxUnits),
    vy: new Int32Array(maxUnits),
    hp: new Uint16Array(maxUnits),
    maxHp: new Uint16Array(maxUnits),
    kind: new Uint8Array(maxUnits),
    flags: new Uint8Array(maxUnits),
    attackCooldown: new Uint8Array(maxUnits),

    tiles: new Uint8Array(mapSize),
    buildings: new Uint8Array(mapSize),
    buildingHp: new Uint16Array(mapSize),
    buildingMaxHp: new Uint16Array(mapSize),

    coreTileX,
    coreTileY,
    coreHp: config.coreMaxHp | 0,
    coreMaxHp: config.coreMaxHp | 0,
    topologyDirty: true,

    credits: config.startingCredits | 0,
    incomeAccumTicks: 0,
    totalSpawned: 0,
    totalKilled: 0,
    wallsBuilt: 0,
    wallsDestroyed: 0,

    prng: new Prng(seed >>> 0),

    flowField: new FlowField(width, height),
    spatialGrid: new SpatialGrid(width, height, maxUnits, Q10_SHIFT),
    goalCells: new Int32Array(0),
    sepForceScratch: new Int32Array(2),
  };
}

/** Check whether tile (tx, ty) is inside the map grid. */
export function inMapBounds(state: SwarmState, tx: number, ty: number): boolean {
  return tx >= 0 && tx < state.width && ty >= 0 && ty < state.height;
}

/** Check whether a tile blocks unit body movement (natural cliff or intact wall). */
export function isSolidCell(state: SwarmState, cell: number): boolean {
  const tile = state.tiles[cell] ?? TILE_CLIFF;
  if (tile === TILE_CLIFF) return true;
  const building = state.buildings[cell] ?? BUILDING_NONE;
  return building === BUILDING_WALL;
}

/**
 * Append a new unit at (xQ10, yQ10). Sets prev === curr so initial render never streaks.
 * Returns the assigned unit index, or -1 if at maxUnits capacity.
 */
export function spawnUnit(
  state: SwarmState,
  xQ10: number,
  yQ10: number,
  unitKind: number,
  unitHp: number,
): number {
  const idx = state.activeUnits;
  if (idx >= state.maxUnits) {
    return -1;
  }

  const ix = xQ10 | 0;
  const iy = yQ10 | 0;
  const hpClamped = unitHp > 0xffff ? 0xffff : unitHp < 1 ? 1 : unitHp | 0;

  state.prevX[idx] = ix;
  state.prevY[idx] = iy;
  state.currX[idx] = ix;
  state.currY[idx] = iy;
  state.vx[idx] = 0;
  state.vy[idx] = 0;
  state.hp[idx] = hpClamped;
  state.maxHp[idx] = hpClamped;
  state.kind[idx] = unitKind & 0xff;
  state.flags[idx] = UNIT_FLAG_NONE;
  state.attackCooldown[idx] = 0;

  state.activeUnits = idx + 1;
  state.totalSpawned = (state.totalSpawned + 1) >>> 0;
  return idx;
}

/**
 * Deterministic swap-remove for unit `idx`.
 * Moves prevX/prevY together with currX/currY so single-buffer interpolation never ghosts.
 */
export function removeUnitSwap(state: SwarmState, idx: number): void {
  const last = state.activeUnits - 1;
  if (idx < 0 || idx > last) {
    throw new RangeError(`removeUnitSwap index out of bounds: ${idx} (active=${state.activeUnits})`);
  }

  if (idx !== last) {
    state.prevX[idx] = state.prevX[last] ?? 0;
    state.prevY[idx] = state.prevY[last] ?? 0;
    state.currX[idx] = state.currX[last] ?? 0;
    state.currY[idx] = state.currY[last] ?? 0;
    state.vx[idx] = state.vx[last] ?? 0;
    state.vy[idx] = state.vy[last] ?? 0;
    state.hp[idx] = state.hp[last] ?? 0;
    state.maxHp[idx] = state.maxHp[last] ?? 0;
    state.kind[idx] = state.kind[last] ?? 0;
    state.flags[idx] = state.flags[last] ?? 0;
    state.attackCooldown[idx] = state.attackCooldown[last] ?? 0;
  }

  state.activeUnits = last;
  state.totalKilled = (state.totalKilled + 1) >>> 0;
}

/**
 * Recompute flowField.costField, goalCells, integrationField, and flowDir strictly
 * from authoritative tiles + buildings arrays. Guarantees exact parity after deserialize().
 */
export function rebuildFlowField(state: SwarmState): void {
  const size = state.mapSize;
  const tiles = state.tiles;
  const buildings = state.buildings;
  const costField = state.flowField.costField;

  let goalCount = 0;
  for (let i = 0; i < size; i++) {
    const b = buildings[i] ?? BUILDING_NONE;
    const t = tiles[i] ?? TILE_CLIFF;

    if (t === TILE_CLIFF) {
      costField[i] = COST_IMPASSABLE;
    } else if (b === BUILDING_WALL) {
      costField[i] = COST_WALL;
    } else if (b === BUILDING_CORE) {
      costField[i] = COST_OPEN;
      goalCount++;
    } else if (b !== BUILDING_NONE) {
      costField[i] = COST_BUILDING;
    } else if (t === TILE_ROUGH) {
      costField[i] = COST_ROUGH;
    } else {
      costField[i] = COST_OPEN;
    }
  }

  if (state.goalCells.length !== goalCount) {
    state.goalCells = new Int32Array(goalCount);
  }
  let g = 0;
  for (let i = 0; i < size; i++) {
    if ((buildings[i] ?? BUILDING_NONE) === BUILDING_CORE) {
      state.goalCells[g] = i;
      g++;
    }
  }

  state.flowField.compute(state.goalCells);
  state.topologyDirty = false;
}
