import type { BaseSimCommand, BaseSimConfig } from '../../engine/sim/types.ts';

export const SIM_VERSION = '0.1.0' as const;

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

export const UNIT_KIND_SWARMER = 0 as const;
export const UNIT_KIND_BREAKER = 1 as const;
export const UNIT_KIND_RUNNER = 2 as const;

export const UNIT_FLAG_NONE = 0 as const;
export const UNIT_FLAG_ATTACKING = 1 as const;
export const UNIT_FLAG_BLOCKED = 2 as const;

export const CMD_PLACE_WALL = 1 as const;
export const CMD_REMOVE_WALL = 2 as const;
export const CMD_SPAWN_SWARM = 3 as const;
export const CMD_CLEAR_UNITS = 4 as const;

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
  /** Command-specific integer parameter 0 (e.g. spawn count). */
  readonly arg0: number;
  /** Command-specific integer parameter 1 (e.g. unit kind). */
  readonly arg1: number;
}

export interface SwarmWorldDelta {
  readonly width: number;
  readonly height: number;
  readonly worldVersion: number;
  readonly tiles: Uint8Array;
  readonly buildings: Uint8Array;
  readonly buildingHp: Uint16Array;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly credits: number;
  readonly totalSpawned: number;
  readonly totalKilled: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
}

const SHARED_SANDBOX_DEFAULTS = {
  coreHalfExtent: 1,
  startingCredits: 500,
  wallBuildCost: 10,
  wallRefundCredits: 5,
  wallMaxHp: 120,
  coreMaxHp: 5000,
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
  if (!Number.isInteger(config.width) || config.width < 16 || config.width > 1024) {
    throw new RangeError(`Invalid map width: ${config.width}`);
  }
  if (!Number.isInteger(config.height) || config.height < 16 || config.height > 1024) {
    throw new RangeError(`Invalid map height: ${config.height}`);
  }
  if (!Number.isInteger(config.maxUnits) || config.maxUnits < 1 || config.maxUnits > 65536) {
    throw new RangeError(`Invalid maxUnits: ${config.maxUnits}`);
  }
  if (
    !Number.isInteger(config.coreHalfExtent) ||
    config.coreHalfExtent < 0 ||
    config.coreHalfExtent * 2 + 4 >= Math.min(config.width, config.height)
  ) {
    throw new RangeError(`Invalid coreHalfExtent: ${config.coreHalfExtent}`);
  }
  if (!Number.isInteger(config.steeringKeepQ10) || config.steeringKeepQ10 < 0 || config.steeringKeepQ10 > 1024) {
    throw new RangeError(`Invalid steeringKeepQ10: ${config.steeringKeepQ10}`);
  }
  if (!Number.isInteger(config.unitSpeedQ10) || config.unitSpeedQ10 <= 0) {
    throw new RangeError(`Invalid unitSpeedQ10: ${config.unitSpeedQ10}`);
  }
  if (!Number.isInteger(config.initialSwarmCount) || config.initialSwarmCount < 0) {
    throw new RangeError(`Invalid initialSwarmCount: ${config.initialSwarmCount}`);
  }
}

export function createPlaceWallCmd(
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
    kind: CMD_PLACE_WALL,
    tileX: tileX | 0,
    tileY: tileY | 0,
    arg0: 0,
    arg1: 0,
  };
}

export function createRemoveWallCmd(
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
    kind: CMD_REMOVE_WALL,
    tileX: tileX | 0,
    tileY: tileY | 0,
    arg0: 0,
    arg1: 0,
  };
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
