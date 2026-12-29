import type { BaseSimCommand, BaseSimConfig } from '@terribleturtles/ironstep/sim';
import { Q10_SCALE, validateTickHz } from '@terribleturtles/ironstep/sim';

export const TIDEBREAK_SIM_VERSION = '0.1.0' as const;
export const TIDEBREAK_TICK_HZ = 20 as const;
export const MAX_TIDEBREAK_PLAYERS = 4 as const;
export const DEFAULT_COOP_PLAYERS = 4 as const;
export const DEFAULT_GRID_SIZE = 512 as const;
export const MIN_GRID_SIZE = 32 as const;
export const MAX_GRID_SIZE = 512 as const;

export const DEFAULT_UNIT_CAP = 50_000 as const;
export const MIN_UNIT_CAP = 16 as const;
export const MAX_UNIT_CAP = 100_000 as const;
export const UNIT_CAP_PRESETS = [10_000, 25_000, 50_000, 100_000] as const;

export const MAX_PACKED_RENDER_UNITS = 65_536 as const;
export const MAX_STRUCTURES = 128 as const;
export const STRUCT_STRIDE_I32 = 6 as const;
export const UNIT_EXTRA_STRIDE_I32 = 8 as const;
export const MAX_FX_EVENTS_PER_TICK = 64 as const;

// Single-byte grid encoding: 0 = empty, 1..200 = wall HP, 254 = Core, 255 = Hive
export const TILE_EMPTY = 0 as const;
export const TILE_WALL_MAX_HP = 180 as const;
export const TILE_CORE = 254 as const;
export const TILE_HIVE = 255 as const;

export const TEAM_FRIENDLY = 0 as const;
export const TEAM_ENEMY = 1 as const;
export const UNIT_SWARMER = 0 as const;
export const UNIT_BREACHER = 1 as const;

export const STRUCT_SPAWNER = 1 as const;
export const STRUCT_TURRET = 2 as const;
export const STRUCT_HIVE = 3 as const;
export const STRUCT_LURE = 4 as const;

export const MATCH_ACTIVE = 0 as const;
export const MATCH_VICTORY = 1 as const;
export const MATCH_DEFEAT = 2 as const;
export type TidebreakMatchStatus = 0 | 1 | 2;

export function isValidTidebreakMatchStatus(raw: number): raw is TidebreakMatchStatus {
  return raw === MATCH_ACTIVE || raw === MATCH_VICTORY || raw === MATCH_DEFEAT;
}

export const CMD_PAINT_WALL = 1 as const;
export const CMD_ERASE_WALL = 2 as const;
export const CMD_SET_BEACON = 3 as const;
export const CMD_PLACE_SPAWNER = 4 as const;
export const CMD_PLACE_TURRET = 5 as const;
export const CMD_DROP_BOMB = 6 as const;
export const CMD_DROP_LURE = 7 as const;
export const FX_TURRET_PULSE = 1 as const;
export const FX_BOMB_BLAST = 2 as const;
export const FX_SPAWN_PULSE = 3 as const;
export const FX_LURE_DROP = 4 as const;

export const TIDEBREAK_SNAPSHOT_MAGIC = 0x4b424454 as const;
export const TIDEBREAK_SNAPSHOT_VERSION = 1 as const;
export const SNAPSHOT_HEADER_BYTES = 104 as const;
export const STRUCT_SNAPSHOT_BYTES = 24 as const;
export const UNIT_SNAPSHOT_BYTES = 40 as const;

export const TIDEBREAK_DIGEST_LABELS = ['meta', 'terrain', 'structures', 'units', 'flow'] as const;

export const TIDEBREAK_TUNING = {
  coreMaxHp: 60_000,
  coreHalfTiles: 2,
  wallCostPerTile: 1,
  wallRefundPerTile: 1,
  spawnerCost: 150,
  spawnerMaxHp: 1_200,
  turretCost: 220,
  turretMaxHp: 1_000,
  turretRangeQ10: 24 * Q10_SCALE,
  turretDamage: 40,
  turretCooldownTicks: 8,
  turretMaxTargets: 32,
  bombCost: 60,
  bombKillRadiusTiles: 16,
  bombPushRadiusTiles: 30,
  bombDamage: 160,
  lureCost: 40,
  lureMaxHp: 650,
  lureRangeTiles: 56,
  lureFeedRadiusTiles: 6,
  beaconOrbitRadiusTiles: 14,
  beaconInnerRadiusTiles: 5,
  passiveFluxIntervalTicks: 10,
  passiveFluxAmount: 8,
  hiveCount: 6,
  hiveMaxHp: 5_000,
  hiveKillReward: 250,
  enemyKillReward: 1,
  startingResources: 2_000,
  friendlyHp: 48,
  friendlySpeedQ10: 196,
  friendlyDamage: 12,
  enemySwarmerHp: 36,
  enemySwarmerSpeedQ10: 176,
  enemySwarmerDamage: 9,
  enemyBreacherHp: 88,
  enemyBreacherSpeedQ10: 140,
  enemyBreacherDamage: 16,
  enemyWallDamage: 6,
  breacherWallDamage: 18,
  maxStepDeltaQ10: 360,
  spawnIntervalTicks: 5,
  wavePeriodTicks: 200,
  friendlyCapPct: 45,
  initialFriendlyPct: 40,
} as const satisfies Record<string, number>;

export interface TidebreakConfig extends BaseSimConfig {
  readonly gridSize: number;
  readonly maxUnits: number;
  readonly initialUnits?: number;
  readonly playerCount?: number;
}

export interface TidebreakCommand extends BaseSimCommand {
  readonly argA: number;
  readonly argB: number;
  readonly argC: number;
}

export interface TidebreakWorldDelta {
  readonly gridSize: number;
  readonly grid: Uint8Array | null;
  readonly structures: Int32Array;
  readonly structureCount: number;
  readonly beaconX: number;
  readonly beaconY: number;
}

export interface TidebreakHudState {
  readonly tick: number;
  readonly gridSize: number;
  readonly maxUnits: number;
  readonly totalUnits: number;
  readonly visibleUnits: number;
  readonly friendlyUnits: number;
  readonly enemyUnits: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly resources: number;
  readonly wave: number;
  readonly kills: number;
  readonly hivesAlive: number;
  readonly hivesTotal: number;
  readonly spawnerCount: number;
  readonly turretCount: number;
  readonly wallCount: number;
  readonly matchStatus: TidebreakMatchStatus;
  readonly beaconX: number;
  readonly beaconY: number;
  readonly rebuiltFlowThisTick: boolean;
  readonly snapshotBytesEstimate: number;
  readonly runtimeEngine?: 'wasm' | 'js';
  readonly stepMs?: number;
  readonly flowRebuildMs?: number;
}

export interface TidebreakViewportRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export type TidebreakQueryReq = { readonly type: 'setViewport'; readonly viewport: TidebreakViewportRect };
export type TidebreakQueryRes = { readonly ok: true; readonly viewport: TidebreakViewportRect };

export function createDefaultTidebreakConfig(
  maxUnits: number = DEFAULT_UNIT_CAP,
  gridSize: number = DEFAULT_GRID_SIZE,
  playerCount?: number,
): TidebreakConfig {
  return {
    tickHz: TIDEBREAK_TICK_HZ,
    gridSize,
    maxUnits,
    initialUnits: maxUnits,
    ...(playerCount !== undefined ? { playerCount } : {}),
  };
}

export function validateTidebreakConfig(config: TidebreakConfig): {
  readonly tickHz: number;
  readonly gridSize: number;
  readonly maxUnits: number;
  readonly initialUnits: number;
  readonly playerCount: number;
} {
  const tickHz = validateTickHz(config.tickHz ?? TIDEBREAK_TICK_HZ);
  if (!Number.isInteger(config.gridSize) || config.gridSize < MIN_GRID_SIZE || config.gridSize > MAX_GRID_SIZE) {
    throw new RangeError(`gridSize out of range: ${config.gridSize}`);
  }
  if (!Number.isInteger(config.maxUnits) || config.maxUnits < MIN_UNIT_CAP || config.maxUnits > MAX_UNIT_CAP) {
    throw new RangeError(`maxUnits out of range: ${config.maxUnits}`);
  }
  const initialUnits = config.initialUnits ?? config.maxUnits;
  if (!Number.isInteger(initialUnits) || initialUnits < 0 || initialUnits > config.maxUnits) {
    throw new RangeError(`initialUnits out of range: ${initialUnits}`);
  }
  const playerCount = config.playerCount ?? 1;
  if (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > MAX_TIDEBREAK_PLAYERS) {
    throw new RangeError(`playerCount out of range: ${playerCount}`);
  }
  return { tickHz, gridSize: config.gridSize, maxUnits: config.maxUnits, initialUnits, playerCount };
}

export function computeTidebreakSnapshotBytes(gridSize: number, unitCount: number): number {
  return (
    SNAPSHOT_HEADER_BYTES +
    gridSize * gridSize +
    MAX_STRUCTURES * STRUCT_SNAPSHOT_BYTES +
    unitCount * UNIT_SNAPSHOT_BYTES
  );
}
