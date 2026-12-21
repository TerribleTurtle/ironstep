import { FlowField } from '@terribleturtles/ironstep/spatial';
import { Prng } from '@terribleturtles/ironstep/sim';
import { SpatialGrid } from '@terribleturtles/ironstep/spatial';
import { FX_STRIDE_I32, Q10_SHIFT } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_NONE,
  COMBAT_TUNING,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_KILL_POP,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  MAP_GEN_CONFIG,
  MATCH_STATUS_ACTIVE,
  POWER_STATE_DRAINING,
  POWER_STATE_NONE,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SIM_TUNING,
  TILE_CLIFF,
  UNIT_FLAG_NONE,
  getBuildingDef,
  getTileDef,
  validateSwarmConfig,
} from './config.ts';
import type { MatchStatus, SwarmSimConfig } from './config.ts';

/**
 * Authoritative deterministic state for the Swarm Sandbox simulation.
 * All hot entity data lives in contiguous typed-array SoA buffers; derived
 * acceleration structures (flowField, pylonFlowField, spatialGrid, BFS power
 * connectivity, turret index list) are rebuilt deterministically on
 * topologyDirty and deserialize().
 */
export interface SwarmState {
  config: SwarmSimConfig;
  seed: number;
  tick: number;
  branchId: number;
  worldVersion: number;
  terrainVersion: number;
  /** True when worldVersion bumped due to structural/power-state changes (not minor HP ticks). */
  hasStructuralWorldChange: boolean;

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
  /** Remaining Arc slow status duration in 20Hz simulation ticks. */
  readonly slowTicks: Uint8Array;

  // World & building layers (size = width * height)
  readonly tiles: Uint8Array;
  readonly buildings: Uint8Array;
  readonly buildingHp: Uint16Array;
  readonly buildingMaxHp: Uint16Array;
  /** Authoritative remaining local capacitor buffer in ticks per cell. */
  readonly buildingCapacitor: Uint16Array;
  /** Authoritative remaining turret fire cooldown in ticks per cell (0 for non-turrets). */
  readonly buildingCooldown: Uint8Array;

  coreTileX: number;
  coreTileY: number;
  coreHp: number;
  coreMaxHp: number;
  topologyDirty: boolean;

  // Authoritative Spawn Portals (variable-length, serialized in Snapshot v5)
  portalCount: number;
  /** Flat pairs [px0, py0, px1, py1, ...] of Spawn Portal center tiles. */
  portalCoords: Int32Array;
  /** Per-portal cardinal front bitmask (N=1, E=2, S=4, W=8). */
  portalFrontMask: Uint8Array;

  // Economy, wave director & match status counters
  credits: number;
  incomeAccumTicks: number;
  wave: number;
  nextWaveBurstIndex: number;
  matchStatus: MatchStatus;
  matchEndTick: number;
  totalSpawned: number;
  totalKilled: number;
  buildingsBuilt: number;
  buildingsDestroyed: number;
  wallsBuilt: number;
  wallsDestroyed: number;
  peakIncomePerSec: number;
  coreDamageTaken: number;
  pylonsLost: number;

  // Authoritative PRNG
  readonly prng: Prng;

  // Derived power-network & turret structures (rebuilt deterministically on topologyDirty & deserialize)
  readonly buildingConnected: Uint8Array;
  readonly buildingPowerState: Uint8Array;
  powerNodeCells: Int32Array;
  powerNodeCount: number;
  turretCells: Int32Array;
  turretCount: number;
  bfsQueue: Int32Array;
  powerLinks: Int32Array;
  powerLinkCount: number;
  poweredBuildings: number;
  drainingBuildings: number;
  unpoweredBuildings: number;
  activeExtractors: number;
  incomePerSec: number;

  // Derived flow/spatial acceleration structures (never serialized; rebuilt on init & deserialize)
  readonly flowField: FlowField;
  readonly pylonFlowField: FlowField;
  hasPylonFlowField: boolean;
  readonly spatialGrid: SpatialGrid;
  goalCells: Int32Array;
  pylonGoalCells: Int32Array;
  readonly sepForceScratch: Int32Array;
  readonly splashScratchIds: Int32Array;
  readonly chainVisitedIds: Int32Array;

  // Transient per-tick visual FX side-channel (never serialized or hashed)
  readonly fxBuffer: Int32Array;
  fxCount: number;
  fxTurretCount: number;
  fxKillPopCount: number;
  fxBuildingHitCount: number;
  fxBuildingDestroyedCount: number;
  fxCriticalCount: number;
}

export function createSwarmState(seed: number, config: SwarmSimConfig): SwarmState {
  validateSwarmConfig(config);

  const width = config.width;
  const height = config.height;
  const mapSize = width * height;
  const maxUnits = config.maxUnits;
  const coreTileX = width >> 1;
  const coreTileY = height >> 1;
  const initPowerCap = SIM_TUNING.initialPowerCapacity;

  return {
    config: { ...config },
    seed: seed >>> 0,
    tick: 0,
    branchId: 0,
    worldVersion: 1,
    terrainVersion: 1,
    hasStructuralWorldChange: true,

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
    slowTicks: new Uint8Array(maxUnits),

    tiles: new Uint8Array(mapSize),
    buildings: new Uint8Array(mapSize),
    buildingHp: new Uint16Array(mapSize),
    buildingMaxHp: new Uint16Array(mapSize),
    buildingCapacitor: new Uint16Array(mapSize),
    buildingCooldown: new Uint8Array(mapSize),

    coreTileX,
    coreTileY,
    coreHp: config.coreMaxHp | 0,
    coreMaxHp: config.coreMaxHp | 0,
    topologyDirty: true,

    portalCount: 0,
    portalCoords: new Int32Array(MAP_GEN_CONFIG.maxPortals * 2),
    portalFrontMask: new Uint8Array(MAP_GEN_CONFIG.maxPortals),

    credits: config.startingCredits | 0,
    incomeAccumTicks: 0,
    wave: 1,
    nextWaveBurstIndex: 0,
    matchStatus: MATCH_STATUS_ACTIVE,
    matchEndTick: 0,
    totalSpawned: 0,
    totalKilled: 0,
    buildingsBuilt: 0,
    buildingsDestroyed: 0,
    wallsBuilt: 0,
    wallsDestroyed: 0,
    peakIncomePerSec: config.passiveIncomePerSec | 0,
    coreDamageTaken: 0,
    pylonsLost: 0,

    prng: new Prng(seed >>> 0),

    buildingConnected: new Uint8Array(mapSize),
    buildingPowerState: new Uint8Array(mapSize),
    powerNodeCells: new Int32Array(initPowerCap),
    powerNodeCount: 0,
    turretCells: new Int32Array(COMBAT_TUNING.initialTurretCapacity),
    turretCount: 0,
    bfsQueue: new Int32Array(initPowerCap),
    powerLinks: new Int32Array(initPowerCap * 2),
    powerLinkCount: 0,
    poweredBuildings: 0,
    drainingBuildings: 0,
    unpoweredBuildings: 0,
    activeExtractors: 0,
    incomePerSec: config.passiveIncomePerSec | 0,

    flowField: new FlowField(width, height),
    pylonFlowField: new FlowField(width, height),
    hasPylonFlowField: false,
    spatialGrid: new SpatialGrid(width, height, maxUnits, Q10_SHIFT),
    goalCells: new Int32Array(0),
    pylonGoalCells: new Int32Array(0),
    sepForceScratch: new Int32Array(2),
    splashScratchIds: new Int32Array(COMBAT_TUNING.maxSplashScratch),
    chainVisitedIds: new Int32Array(COMBAT_TUNING.maxChainTargets),

    fxBuffer: new Int32Array(COMBAT_TUNING.maxFxEventsPerTick * FX_STRIDE_I32),
    fxCount: 0,
    fxTurretCount: 0,
    fxKillPopCount: 0,
    fxBuildingHitCount: 0,
    fxBuildingDestroyedCount: 0,
    fxCriticalCount: 0,
  };
}

/** Check whether tile (tx, ty) is inside the map grid. */
export function inMapBounds(state: SwarmState, tx: number, ty: number): boolean {
  return tx >= 0 && tx < state.width && ty >= 0 && ty < state.height;
}

/** Check whether a tile blocks unit body movement (natural cliff or blocking building). */
export function isSolidCell(state: SwarmState, cell: number): boolean {
  const tileDef = getTileDef(state.tiles[cell] ?? TILE_CLIFF);
  if (tileDef.blocksMovement) return true;
  const building = state.buildings[cell] ?? BUILDING_NONE;
  return getBuildingDef(building).blocksMovement;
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
  state.slowTicks[idx] = 0;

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
    throw new RangeError(
      `removeUnitSwap index out of bounds: ${idx} (active=${state.activeUnits})`,
    );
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
    state.slowTicks[idx] = state.slowTicks[last] ?? 0;
  }

  state.activeUnits = last;
  state.totalKilled = (state.totalKilled + 1) >>> 0;
}

/** Reset all transient per-tick FX side-channel counters (never affects hashes/snapshots). */
export function resetTickFx(state: SwarmState): void {
  state.fxCount = 0;
  state.fxTurretCount = 0;
  state.fxKillPopCount = 0;
  state.fxBuildingHitCount = 0;
  state.fxBuildingDestroyedCount = 0;
  state.fxCriticalCount = 0;
}

/** Pack splash/metadata word (low 16 bits) + visual duration ticks (bits 16..23) into one i32 FX param. */
export function packFxParam(splashRadiusQ10: number, durationTicks: number): number {
  return ((splashRadiusQ10 & 0xffff) | ((durationTicks & 0xff) << 16)) | 0;
}

/**
 * Record a priority-budgeted transient visual FX event into the pre-allocated side-channel buffer.
 * Reserves `COMBAT_TUNING.reservedCriticalFxSlots` for critical alerts (CORE_HIT, PYLON_SEVERED,
 * WAVE_BURST) and caps melee/kill-pop FX per tick so `stepUnits()` never starves turret shots or alerts.
 */
export function pushFxEvent(
  state: SwarmState,
  fxKind: number,
  srcX: number,
  srcY: number,
  dstX: number,
  dstY: number,
  paramWord: number,
): boolean {
  const idx = state.fxCount;
  const maxTotal = COMBAT_TUNING.maxFxEventsPerTick;
  if (idx >= maxTotal) {
    return false;
  }

  const isCritical =
    fxKind === FX_KIND_CORE_HIT ||
    fxKind === FX_KIND_PYLON_SEVERED ||
    fxKind === FX_KIND_WAVE_BURST;

  if (isCritical) {
    if (state.fxCriticalCount >= COMBAT_TUNING.maxCriticalFxPerTick) {
      return false;
    }
    state.fxCriticalCount++;
  } else {
    const nonCriticalLimit = maxTotal - COMBAT_TUNING.reservedCriticalFxSlots;
    if (idx >= nonCriticalLimit) {
      return false;
    }
    if (fxKind === FX_KIND_KILL_POP) {
      if (state.fxKillPopCount >= COMBAT_TUNING.maxKillPopFxPerTick) {
        return false;
      }
      state.fxKillPopCount++;
    } else if (fxKind === FX_KIND_BUILDING_HIT) {
      if (state.fxBuildingHitCount >= COMBAT_TUNING.maxBuildingHitFxPerTick) {
        return false;
      }
      state.fxBuildingHitCount++;
    } else if (fxKind === FX_KIND_BUILDING_DESTROYED) {
      if (state.fxBuildingDestroyedCount >= COMBAT_TUNING.maxBuildingDestroyedFxPerTick) {
        return false;
      }
      state.fxBuildingDestroyedCount++;
    } else {
      if (state.fxTurretCount >= COMBAT_TUNING.maxTurretFxPerTick) {
        return false;
      }
      state.fxTurretCount++;
    }
  }

  const base = idx * FX_STRIDE_I32;
  const buf = state.fxBuffer;
  buf[base] = fxKind | 0;
  buf[base + 1] = srcX | 0;
  buf[base + 2] = srcY | 0;
  buf[base + 3] = dstX | 0;
  buf[base + 4] = dstY | 0;
  buf[base + 5] = paramWord | 0;
  state.fxCount = idx + 1;
  return true;
}

function growInt32Array(arr: Int32Array, minCapacity: number): Int32Array {
  let nextCap = arr.length > 0 ? arr.length : SIM_TUNING.initialPowerCapacity;
  while (nextCap < minCapacity) {
    nextCap *= 2;
  }
  const next = new Int32Array(nextCap);
  next.set(arr);
  return next;
}

/**
 * Recompute derived power summary counters & buildingPowerState from
 * buildingConnected + buildingCapacitor without re-running BFS.
 */
export function refreshPowerCounters(state: SwarmState): void {
  const { tiles, buildings, buildingConnected, buildingCapacitor, buildingPowerState } = state;
  const nodeCells = state.powerNodeCells;
  const nodeCount = state.powerNodeCount;

  let powered = 0;
  let draining = 0;
  let unpowered = 0;
  let activeExtractors = 0;
  let extraIncome = 0;

  for (let i = 0; i < nodeCount; i++) {
    const cell = nodeCells[i] ?? 0;
    const def = getBuildingDef(buildings[cell] ?? BUILDING_NONE);
    const tileIncome = def.requiresOreTile
      ? getTileDef(tiles[cell] ?? TILE_CLIFF).extractorIncomePerSec
      : 0;
    if ((buildingConnected[cell] ?? 0) !== 0) {
      buildingPowerState[cell] = POWER_STATE_POWERED;
      powered++;
      if (tileIncome > 0) {
        activeExtractors++;
        extraIncome = (extraIncome + tileIncome) | 0;
      }
    } else if ((buildingCapacitor[cell] ?? 0) > 0) {
      buildingPowerState[cell] = POWER_STATE_DRAINING;
      draining++;
      if (tileIncome > 0) {
        activeExtractors++;
        extraIncome = (extraIncome + tileIncome) | 0;
      }
    } else {
      buildingPowerState[cell] = POWER_STATE_UNPOWERED;
      unpowered++;
    }
  }

  state.poweredBuildings = powered;
  state.drainingBuildings = draining;
  state.unpoweredBuildings = unpowered;
  state.activeExtractors = activeExtractors;
  state.incomePerSec = (state.config.passiveIncomePerSec + extraIncome) | 0;
  if (state.incomePerSec > state.peakIncomePerSec) {
    state.peakIncomePerSec = state.incomePerSec;
  }
}

/**
 * Deterministic BFS power/supply connectivity graph from the Core through Relay Pylons,
 * plus ascending cell-order active turret registry.
 * Recomputed on `topologyDirty` and `deserialize()` using strict ascending cell-index order
 * and integer squared-distance checks. Never mutates authoritative `buildingCapacitor`.
 */
export function rebuildPowerNetwork(state: SwarmState): void {
  const { width, mapSize, buildings, buildingConnected, buildingPowerState } = state;

  buildingConnected.fill(0);
  buildingPowerState.fill(POWER_STATE_NONE);

  let nodeCount = 0;
  let turretCount = 0;
  for (let cell = 0; cell < mapSize; cell++) {
    const b = buildings[cell] ?? BUILDING_NONE;
    if (b === BUILDING_NONE) continue;
    const def = getBuildingDef(b);
    if (def.isPowerSource) {
      buildingConnected[cell] = 1;
      buildingPowerState[cell] = POWER_STATE_POWERED;
    } else if (def.requiresPower) {
      if (nodeCount >= state.powerNodeCells.length) {
        state.powerNodeCells = growInt32Array(state.powerNodeCells, nodeCount + 1);
      }
      state.powerNodeCells[nodeCount] = cell;
      nodeCount++;
    }
    if (def.isTurret) {
      if (turretCount >= state.turretCells.length) {
        state.turretCells = growInt32Array(state.turretCells, turretCount + 1);
      }
      state.turretCells[turretCount] = cell;
      turretCount++;
    }
  }
  state.powerNodeCount = nodeCount;
  state.turretCount = turretCount;

  // Ensure BFS queue and link buffer can accommodate all power nodes + Core root
  if (state.bfsQueue.length < nodeCount + 1) {
    state.bfsQueue = growInt32Array(state.bfsQueue, nodeCount + 1);
  }
  if (state.powerLinks.length < nodeCount * 2) {
    state.powerLinks = growInt32Array(state.powerLinks, nodeCount * 2);
  }

  const queue = state.bfsQueue;
  const nodeCells = state.powerNodeCells;
  const links = state.powerLinks;
  let head = 0;
  let tail = 0;
  let linkCount = 0;

  const coreCenterCell = state.coreTileY * width + state.coreTileX;
  const coreCenterDef = getBuildingDef(buildings[coreCenterCell] ?? BUILDING_NONE);
  if (state.coreHp > 0 && coreCenterDef.isPowerSource) {
    queue[tail] = coreCenterCell;
    tail++;
  }

  while (head < tail) {
    const srcCell = queue[head] ?? 0;
    head++;
    const srcDef = getBuildingDef(buildings[srcCell] ?? BUILDING_NONE);
    const range = srcDef.relayRangeTiles;
    if (range <= 0) continue;

    const rangeSq = range * range;
    const sx = srcCell % width;
    const sy = Math.trunc(srcCell / width);

    for (let i = 0; i < nodeCount; i++) {
      const dstCell = nodeCells[i] ?? 0;
      if ((buildingConnected[dstCell] ?? 0) !== 0) continue;

      const dx = (dstCell % width) - sx;
      const dy = Math.trunc(dstCell / width) - sy;
      if (dx * dx + dy * dy <= rangeSq) {
        buildingConnected[dstCell] = 1;
        const linkOff = linkCount * 2;
        links[linkOff] = srcCell;
        links[linkOff + 1] = dstCell;
        linkCount++;

        const dstDef = getBuildingDef(buildings[dstCell] ?? BUILDING_NONE);
        if (dstDef.relaysPower) {
          queue[tail] = dstCell;
          tail++;
        }
      }
    }
  }

  state.powerLinkCount = linkCount;
  refreshPowerCounters(state);
}

/**
 * Recompute Core flowField and optional multi-goal Relay Pylon flanking flowField
 * strictly from authoritative tiles + buildings arrays via BUILDING_DEFS.
 */
export function rebuildFlowField(state: SwarmState): void {
  const size = state.mapSize;
  const tiles = state.tiles;
  const buildings = state.buildings;
  const costField = state.flowField.costField;

  let goalCount = 0;
  let pylonGoalCount = 0;
  for (let i = 0; i < size; i++) {
    const b = buildings[i] ?? BUILDING_NONE;
    const tileDef = getTileDef(tiles[i] ?? TILE_CLIFF);

    if (tileDef.blocksMovement) {
      costField[i] = tileDef.flowCost;
    } else if (b !== BUILDING_NONE) {
      const def = getBuildingDef(b);
      costField[i] = def.flowCost;
      if (def.isPowerSource) {
        goalCount++;
      } else if (def.category === 'pylon' && (state.buildingConnected[i] ?? 0) !== 0) {
        pylonGoalCount++;
      }
    } else {
      costField[i] = tileDef.flowCost;
    }
  }

  if (state.goalCells.length !== goalCount) {
    state.goalCells = new Int32Array(goalCount);
  }
  if (state.pylonGoalCells.length !== pylonGoalCount) {
    state.pylonGoalCells = new Int32Array(pylonGoalCount);
  }

  let g = 0;
  let p = 0;
  for (let i = 0; i < size; i++) {
    const b = buildings[i] ?? BUILDING_NONE;
    if (b === BUILDING_NONE) continue;
    const def = getBuildingDef(b);
    if (def.isPowerSource) {
      state.goalCells[g] = i;
      g++;
    } else if (def.category === 'pylon' && (state.buildingConnected[i] ?? 0) !== 0) {
      state.pylonGoalCells[p] = i;
      p++;
    }
  }

  state.flowField.compute(state.goalCells);

  if (pylonGoalCount > 0) {
    state.pylonFlowField.costField.set(costField);
    state.pylonFlowField.compute(state.pylonGoalCells);
    state.hasPylonFlowField = true;
  } else {
    state.hasPylonFlowField = false;
  }
}

/**
 * Flush all topology-dependent derived structures (BFS power network + turrets + flow fields)
 * on the shared `topologyDirty` flag or after `deserialize()`.
 * Power connectivity runs first so unpowered decoy pylons never attract Pylon Runners.
 */
export function rebuildTopology(state: SwarmState): void {
  rebuildPowerNetwork(state);
  rebuildFlowField(state);
  state.topologyDirty = false;
}
