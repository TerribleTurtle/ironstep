import {
  COST_BUILDING,
  COST_OPEN,
  COST_WALL,
} from '../../engine/sim/flowField.ts';
import type { BaseSimCommand, BaseSimConfig } from '../../engine/sim/types.ts';

export const SIM_VERSION = '0.2.0' as const;

export const PRESET_STANDARD = 0 as const;
export const PRESET_STRESS = 1 as const;

export const TILE_OPEN = 0 as const;
export const TILE_ROUGH = 1 as const;
export const TILE_ORE = 2 as const;
export const TILE_CLIFF = 3 as const;

export const BUILDING_NONE = 0 as const;
export const BUILDING_CORE = 1 as const;
export const BUILDING_WALL = 2 as const;
export const BUILDING_PYLON = 3 as const;
export const BUILDING_EXTRACTOR = 4 as const;
export const BUILDING_TURRET = 5 as const;

export type BuildingId =
  | typeof BUILDING_NONE
  | typeof BUILDING_CORE
  | typeof BUILDING_WALL
  | typeof BUILDING_PYLON
  | typeof BUILDING_EXTRACTOR
  | typeof BUILDING_TURRET;

export type PlaceableBuildingId =
  | typeof BUILDING_WALL
  | typeof BUILDING_PYLON
  | typeof BUILDING_EXTRACTOR
  | typeof BUILDING_TURRET;

export const POWER_STATE_NONE = 0 as const;
export const POWER_STATE_UNPOWERED = 1 as const;
export const POWER_STATE_DRAINING = 2 as const;
export const POWER_STATE_POWERED = 3 as const;

export type PowerState =
  | typeof POWER_STATE_NONE
  | typeof POWER_STATE_UNPOWERED
  | typeof POWER_STATE_DRAINING
  | typeof POWER_STATE_POWERED;

export const UNIT_KIND_SWARMER = 0 as const;
export const UNIT_KIND_BREAKER = 1 as const;
export const UNIT_KIND_RUNNER = 2 as const;

export const UNIT_FLAG_NONE = 0 as const;
export const UNIT_FLAG_ATTACKING = 1 as const;
export const UNIT_FLAG_BLOCKED = 2 as const;

export const CMD_PLACE_BUILDING = 1 as const;
export const CMD_REMOVE_BUILDING = 2 as const;
export const CMD_SPAWN_SWARM = 3 as const;
export const CMD_CLEAR_UNITS = 4 as const;

/** Backwards-compatible aliases kept for existing tests and callers. */
export const CMD_PLACE_WALL = CMD_PLACE_BUILDING;
export const CMD_REMOVE_WALL = CMD_REMOVE_BUILDING;

export interface BuildingDef {
  readonly id: BuildingId;
  readonly key: 'none' | 'core' | 'wall' | 'pylon' | 'extractor' | 'turret';
  readonly label: string;
  readonly hotkey: string;
  readonly buildCost: number;
  readonly refundCredits: number;
  readonly maxHp: number;
  readonly flowCost: number;
  readonly blocksMovement: boolean;
  readonly attackable: boolean;
  readonly removable: boolean;
  readonly placeable: boolean;
  readonly requiresOreTile: boolean;
  readonly isPowerSource: boolean;
  readonly relaysPower: boolean;
  readonly requiresPower: boolean;
  /** Euclidean relay reach in tiles (checked with integer squared distance). */
  readonly relayRangeTiles: number;
  /** Local capacitor buffer in ticks (20 ticks = 1 simulated second). */
  readonly capacitorTicks: number;
  /** Credits generated per simulated second (every 20 ticks) while operational. */
  readonly incomePerSec: number;
}

export const BUILDING_DEFS = {
  [BUILDING_NONE]: {
    id: BUILDING_NONE,
    key: 'none',
    label: 'Empty',
    hotkey: '',
    buildCost: 0,
    refundCredits: 0,
    maxHp: 0,
    flowCost: COST_OPEN,
    blocksMovement: false,
    attackable: false,
    removable: false,
    placeable: false,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: false,
    relayRangeTiles: 0,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_CORE]: {
    id: BUILDING_CORE,
    key: 'core',
    label: 'Core',
    hotkey: '',
    buildCost: 0,
    refundCredits: 0,
    maxHp: 5000,
    flowCost: COST_OPEN,
    blocksMovement: false,
    attackable: true,
    removable: false,
    placeable: false,
    requiresOreTile: false,
    isPowerSource: true,
    relaysPower: true,
    requiresPower: false,
    relayRangeTiles: 12,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_WALL]: {
    id: BUILDING_WALL,
    key: 'wall',
    label: 'Wall',
    hotkey: '1',
    buildCost: 10,
    refundCredits: 5,
    maxHp: 120,
    flowCost: COST_WALL,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: false,
    relayRangeTiles: 0,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_PYLON]: {
    id: BUILDING_PYLON,
    key: 'pylon',
    label: 'Relay Pylon',
    hotkey: '2',
    buildCost: 25,
    refundCredits: 12,
    maxHp: 80,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: true,
    requiresPower: true,
    relayRangeTiles: 10,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_EXTRACTOR]: {
    id: BUILDING_EXTRACTOR,
    key: 'extractor',
    label: 'Ore Extractor',
    hotkey: '3',
    buildCost: 40,
    refundCredits: 20,
    maxHp: 100,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: true,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    relayRangeTiles: 0,
    capacitorTicks: 60,
    incomePerSec: 6,
  },
  [BUILDING_TURRET]: {
    id: BUILDING_TURRET,
    key: 'turret',
    label: 'Pulse Turret',
    hotkey: '4',
    buildCost: 50,
    refundCredits: 25,
    maxHp: 140,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    relayRangeTiles: 0,
    capacitorTicks: 100,
    incomePerSec: 0,
  },
} as const satisfies Record<BuildingId, BuildingDef>;

export const BUILDING_DEF_BY_ID: readonly BuildingDef[] = [
  BUILDING_DEFS[BUILDING_NONE],
  BUILDING_DEFS[BUILDING_CORE],
  BUILDING_DEFS[BUILDING_WALL],
  BUILDING_DEFS[BUILDING_PYLON],
  BUILDING_DEFS[BUILDING_EXTRACTOR],
  BUILDING_DEFS[BUILDING_TURRET],
];

export const PLACEABLE_BUILDING_IDS = [
  BUILDING_WALL,
  BUILDING_PYLON,
  BUILDING_EXTRACTOR,
  BUILDING_TURRET,
] as const satisfies readonly PlaceableBuildingId[];

export function getBuildingDef(id: number): BuildingDef {
  return BUILDING_DEF_BY_ID[id] ?? BUILDING_DEFS[BUILDING_NONE];
}

export const MAP_GEN_CONFIG = {
  coreSafeRadiusPadding: 8,
  edgeMargin: 4,
  roughTileDivisor: 512,
  roughClusterMin: 6,
  roughClusterMax: 96,
  roughRadiusMin: 2,
  roughRadiusMax: 4,
  roughFillChanceNum: 3,
  roughFillChanceDen: 4,
  roughCoreBuffer: 2,
  cliffTileDivisor: 1024,
  cliffClusterMin: 4,
  cliffClusterMax: 48,
  cliffEdgePadding: 2,
  cliffWalkMinSteps: 4,
  cliffWalkMaxSteps: 10,
  cliffCardinalDirs: 4,
  oreTileDivisor: 1536,
  oreVeinMin: 6,
  oreVeinMax: 32,
  oreEdgePadding: 2,
  oreCoreMinDistPadding: 3,
  oreVeinSpan: 1,
} as const;

export const SPAWN_CONFIG = {
  placementAttempts: 8,
  perimeterEdgeCount: 4,
  perimeterDepthMin: 1,
  perimeterDepthMax: 2,
  perimeterEdgeMargin: 2,
  clusterSpreadTiles: 3,
  tileJitterMinQ10: -256,
  tileJitterMaxQ10: 255,
} as const;

export const SIM_TUNING = {
  /** Max desired speed multiplier in Q10 (1280 = 1.25x base speed). */
  maxSpeedScaleQ10: 1280,
  /** HP percentage thresholds for building visual damage tiers. */
  damageMidRatioPct: 70,
  damageCriticalRatioPct: 35,
  coreCriticalRatioPct: 35,
  /** Capacitor ticks between visual delta updates while draining (avoids 20Hz redraws). */
  capacitorVisualStepTicks: 15,
  /** Initial pre-allocated capacity for power BFS buffers. */
  initialPowerCapacity: 128,
  minMapDimension: 16,
  maxMapDimension: 1024,
  maxAllowedUnits: 65536,
  coreBoundaryPadding: 4,
} as const;

export interface SwarmSimConfig extends BaseSimConfig {
  /** Half-extent of the square Core footprint (1 => 3x3 tiles). */
  readonly coreHalfExtent: number;
  readonly startingCredits: number;
  readonly wallBuildCost: number;
  readonly wallRefundCredits: number;
  readonly wallMaxHp: number;
  readonly coreMaxHp: number;
  /** Passive credits added every 20 ticks (1 simulated second). */
  readonly passiveIncomePerSec: number;
  /** Base unit travel speed in Q10 sub-units per 50 ms tick. */
  readonly unitSpeedQ10: number;
  readonly unitMaxHp: number;
  readonly unitAttackDamage: number;
  readonly unitAttackCooldownTicks: number;
  /** Low-pass steering velocity retention in Q10 (768 = 75% kept, 256 = 25% desired). */
  readonly steeringKeepQ10: number;
  /** Separation neighborhood radius in Q10 sub-units. */
  readonly separationRadiusQ10: number;
  /** Separation steering weight in Q10 relative to unit speed. */
  readonly separationWeightQ10: number;
  /** Cap on neighbors sampled per unit for 0-GC separation. */
  readonly separationMaxNeighbors: number;
  /** Half-width collision probe offset in Q10 sub-units for wall sliding. */
  readonly unitCollisionRadiusQ10: number;
  /** Units spawned automatically around the perimeter during init(). */
  readonly initialSwarmCount: number;
}

export interface SwarmCommand extends BaseSimCommand {
  /** Target tile X, or -1 for perimeter/global commands. */
  readonly tileX: number;
  /** Target tile Y, or -1 for perimeter/global commands. */
  readonly tileY: number;
  /** Command-specific integer parameter 0 (e.g. BuildingId or spawn count). */
  readonly arg0: number;
  /** Command-specific integer parameter 1 (e.g. unit kind). */
  readonly arg1: number;
}

/**
 * Lightweight per-tick HUD scalar telemetry sent on every render frame
 * without triggering terrain or building canvas uploads.
 */
export interface SwarmHudTelemetry {
  readonly credits: number;
  readonly incomePerSec: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly poweredBuildings: number;
  readonly drainingBuildings: number;
  readonly unpoweredBuildings: number;
  readonly activeExtractors: number;
  readonly wave: number;
  readonly totalSpawned: number;
  readonly totalKilled: number;
  readonly buildingsBuilt: number;
  readonly buildingsDestroyed: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
}

/**
 * Dirty-versioned world/building render payload.
 * Static `tiles` is only populated when `terrainVersion` changes (once per map).
 */
export interface SwarmWorldDelta {
  readonly width: number;
  readonly height: number;
  readonly worldVersion: number;
  readonly terrainVersion: number;
  readonly hasStructuralChange: boolean;
  readonly tiles: Uint8Array | null;
  readonly buildings: Uint8Array;
  readonly buildingHp: Uint16Array;
  readonly buildingMaxHp: Uint16Array;
  readonly buildingPowerState: Uint8Array;
  readonly buildingCapacitor: Uint16Array;
  /** Flat pairs [fromCell0, toCell0, ...] of active BFS relay power links. */
  readonly powerLinks: Int32Array;
  readonly coreHp: number;
  readonly coreMaxHp: number;
}

export function getBuildingBuildCost(config: SwarmSimConfig, id: BuildingId): number {
  if (id === BUILDING_WALL) {
    return config.wallBuildCost;
  }
  return BUILDING_DEFS[id].buildCost;
}

export function getBuildingRefundCredits(config: SwarmSimConfig, id: BuildingId): number {
  if (id === BUILDING_WALL) {
    return config.wallRefundCredits;
  }
  return BUILDING_DEFS[id].refundCredits;
}

export function getBuildingMaxHp(config: SwarmSimConfig, id: BuildingId): number {
  if (id === BUILDING_WALL) {
    return config.wallMaxHp;
  }
  if (id === BUILDING_CORE) {
    return config.coreMaxHp;
  }
  return BUILDING_DEFS[id].maxHp;
}

const SHARED_SANDBOX_DEFAULTS = {
  coreHalfExtent: 1,
  startingCredits: 500,
  wallBuildCost: BUILDING_DEFS[BUILDING_WALL].buildCost,
  wallRefundCredits: BUILDING_DEFS[BUILDING_WALL].refundCredits,
  wallMaxHp: BUILDING_DEFS[BUILDING_WALL].maxHp,
  coreMaxHp: BUILDING_DEFS[BUILDING_CORE].maxHp,
  passiveIncomePerSec: 4,
  unitSpeedQ10: 154,
  unitMaxHp: 40,
  unitAttackDamage: 12,
  unitAttackCooldownTicks: 10,
  steeringKeepQ10: 768,
  separationRadiusQ10: 768,
  separationWeightQ10: 448,
  separationMaxNeighbors: 6,
  unitCollisionRadiusQ10: 256,
  initialSwarmCount: 0,
} as const;

export const STANDARD_CONFIG: SwarmSimConfig = Object.freeze({
  width: 128,
  height: 128,
  maxUnits: 8192,
  presetId: PRESET_STANDARD,
  ...SHARED_SANDBOX_DEFAULTS,
});

export const STRESS_CONFIG: SwarmSimConfig = Object.freeze({
  width: 192,
  height: 192,
  maxUnits: 16384,
  presetId: PRESET_STRESS,
  ...SHARED_SANDBOX_DEFAULTS,
});

export function getPresetConfig(presetId: number): SwarmSimConfig {
  if (presetId === PRESET_STRESS) {
    return STRESS_CONFIG;
  }
  return STANDARD_CONFIG;
}

export function validateSwarmConfig(config: SwarmSimConfig): void {
  if (
    !Number.isInteger(config.width) ||
    config.width < SIM_TUNING.minMapDimension ||
    config.width > SIM_TUNING.maxMapDimension
  ) {
    throw new RangeError(`Invalid map width: ${config.width}`);
  }
  if (
    !Number.isInteger(config.height) ||
    config.height < SIM_TUNING.minMapDimension ||
    config.height > SIM_TUNING.maxMapDimension
  ) {
    throw new RangeError(`Invalid map height: ${config.height}`);
  }
  if (
    !Number.isInteger(config.maxUnits) ||
    config.maxUnits < 1 ||
    config.maxUnits > SIM_TUNING.maxAllowedUnits
  ) {
    throw new RangeError(`Invalid maxUnits: ${config.maxUnits}`);
  }
  if (
    !Number.isInteger(config.coreHalfExtent) ||
    config.coreHalfExtent < 0 ||
    config.coreHalfExtent * 2 + SIM_TUNING.coreBoundaryPadding >=
      Math.min(config.width, config.height)
  ) {
    throw new RangeError(`Invalid coreHalfExtent: ${config.coreHalfExtent}`);
  }
  if (
    !Number.isInteger(config.steeringKeepQ10) ||
    config.steeringKeepQ10 < 0 ||
    config.steeringKeepQ10 > 1024
  ) {
    throw new RangeError(`Invalid steeringKeepQ10: ${config.steeringKeepQ10}`);
  }
  if (!Number.isInteger(config.unitSpeedQ10) || config.unitSpeedQ10 <= 0) {
    throw new RangeError(`Invalid unitSpeedQ10: ${config.unitSpeedQ10}`);
  }
  if (!Number.isInteger(config.initialSwarmCount) || config.initialSwarmCount < 0) {
    throw new RangeError(`Invalid initialSwarmCount: ${config.initialSwarmCount}`);
  }
}

export function createPlaceBuildingCmd(
  tick: number,
  seq: number,
  playerId: number,
  tileX: number,
  tileY: number,
  buildingId: PlaceableBuildingId,
): SwarmCommand {
  return {
    tick: tick | 0,
    seq: seq | 0,
    playerId: playerId | 0,
    kind: CMD_PLACE_BUILDING,
    tileX: tileX | 0,
    tileY: tileY | 0,
    arg0: buildingId | 0,
    arg1: 0,
  };
}

export function createRemoveBuildingCmd(
  tick: number,
  seq: number,
  playerId: number,
  tileX: number,
  tileY: number,
): SwarmCommand {
  return {
    tick: tick | 0,
    seq: seq | 0,
    playerId: playerId | 0,
    kind: CMD_REMOVE_BUILDING,
    tileX: tileX | 0,
    tileY: tileY | 0,
    arg0: 0,
    arg1: 0,
  };
}

export function createPlaceWallCmd(
  tick: number,
  seq: number,
  playerId: number,
  tileX: number,
  tileY: number,
): SwarmCommand {
  return createPlaceBuildingCmd(tick, seq, playerId, tileX, tileY, BUILDING_WALL);
}

export function createRemoveWallCmd(
  tick: number,
  seq: number,
  playerId: number,
  tileX: number,
  tileY: number,
): SwarmCommand {
  return createRemoveBuildingCmd(tick, seq, playerId, tileX, tileY);
}

export function createSpawnSwarmCmd(
  tick: number,
  seq: number,
  playerId: number,
  count: number,
  tileX = -1,
  tileY = -1,
  unitKind: number = UNIT_KIND_SWARMER,
): SwarmCommand {
  return {
    tick: tick | 0,
    seq: seq | 0,
    playerId: playerId | 0,
    kind: CMD_SPAWN_SWARM,
    tileX: tileX | 0,
    tileY: tileY | 0,
    arg0: count | 0,
    arg1: unitKind | 0,
  };
}

export function createClearUnitsCmd(
  tick: number,
  seq: number,
  playerId: number,
): SwarmCommand {
  return {
    tick: tick | 0,
    seq: seq | 0,
    playerId: playerId | 0,
    kind: CMD_CLEAR_UNITS,
    tileX: -1,
    tileY: -1,
    arg0: 0,
    arg1: 0,
  };
}
