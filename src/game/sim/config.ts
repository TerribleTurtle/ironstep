import { mulQ10 } from '../../engine/sim/fixed.ts';
import {
  COST_BUILDING,
  COST_IMPASSABLE,
  COST_OPEN,
  COST_ROUGH,
  COST_WALL,
} from '../../engine/sim/flowField.ts';
import { Q10_SCALE, SIM_TICK_HZ } from '../../engine/sim/types.ts';
import type { BaseSimCommand, BaseSimConfig } from '../../engine/sim/types.ts';

export const SIM_VERSION = '0.2.0' as const;

export const PRESET_STANDARD = 0 as const;
/** Preserved stable wire ID for 192x192 stress preset. */
export const PRESET_STRESS = 1 as const;
export const PRESET_LARGE = 2 as const;

export type PresetId =
  | typeof PRESET_STANDARD
  | typeof PRESET_STRESS
  | typeof PRESET_LARGE;

export const MAP_LAYOUT_CANYON = 0 as const;
export const MAP_LAYOUT_OPEN = 1 as const;

export type MapLayoutId = typeof MAP_LAYOUT_CANYON | typeof MAP_LAYOUT_OPEN;

export interface MapLayoutDef {
  readonly id: MapLayoutId;
  readonly key: 'canyon' | 'open';
  readonly label: string;
}

export const MAP_LAYOUT_DEFS = {
  [MAP_LAYOUT_CANYON]: {
    id: MAP_LAYOUT_CANYON,
    key: 'canyon',
    label: 'Sculpted Canyon',
  },
  [MAP_LAYOUT_OPEN]: {
    id: MAP_LAYOUT_OPEN,
    key: 'open',
    label: 'Open Basin',
  },
} as const satisfies Record<MapLayoutId, MapLayoutDef>;

export const MAP_LAYOUT_IDS = [
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
] as const satisfies readonly MapLayoutId[];

export const TILE_OPEN = 0 as const;
export const TILE_ROUGH = 1 as const;
export const TILE_ORE = 2 as const;
export const TILE_CLIFF = 3 as const;
export const TILE_ORE_RICH = 4 as const;
export const TILE_PORTAL = 5 as const;

export type TileId =
  | typeof TILE_OPEN
  | typeof TILE_ROUGH
  | typeof TILE_ORE
  | typeof TILE_CLIFF
  | typeof TILE_ORE_RICH
  | typeof TILE_PORTAL;

export const TILE_IDS = [
  TILE_OPEN,
  TILE_ROUGH,
  TILE_ORE,
  TILE_CLIFF,
  TILE_ORE_RICH,
  TILE_PORTAL,
] as const satisfies readonly TileId[];

export interface TileDef {
  readonly id: TileId;
  readonly key: 'open' | 'rough' | 'ore' | 'cliff' | 'ore_rich' | 'portal';
  readonly label: string;
  /** Flow-field traversal cost (255 = impassable). */
  readonly flowCost: number;
  /** Q10 movement speed multiplier (1024 = 100%, 717 ≈ 70%, 0 = impassable). */
  readonly moveSpeedScaleQ10: number;
  /** Extractor credits/sec generated when an operational Extractor sits on this tile. */
  readonly extractorIncomePerSec: number;
  readonly buildable: boolean;
  readonly blocksMovement: boolean;
  readonly isOre: boolean;
}

export const TILE_DEFS = {
  [TILE_OPEN]: {
    id: TILE_OPEN,
    key: 'open',
    label: 'Open Ground',
    flowCost: COST_OPEN,
    moveSpeedScaleQ10: Q10_SCALE,
    extractorIncomePerSec: 0,
    buildable: true,
    blocksMovement: false,
    isOre: false,
  },
  [TILE_ROUGH]: {
    id: TILE_ROUGH,
    key: 'rough',
    label: 'Rough Ground',
    flowCost: COST_ROUGH,
    moveSpeedScaleQ10: 717,
    extractorIncomePerSec: 0,
    buildable: true,
    blocksMovement: false,
    isOre: false,
  },
  [TILE_ORE]: {
    id: TILE_ORE,
    key: 'ore',
    label: 'Ore Vein',
    flowCost: COST_OPEN,
    moveSpeedScaleQ10: Q10_SCALE,
    extractorIncomePerSec: 5,
    buildable: true,
    blocksMovement: false,
    isOre: true,
  },
  [TILE_CLIFF]: {
    id: TILE_CLIFF,
    key: 'cliff',
    label: 'Cliff',
    flowCost: COST_IMPASSABLE,
    moveSpeedScaleQ10: 0,
    extractorIncomePerSec: 0,
    buildable: false,
    blocksMovement: true,
    isOre: false,
  },
  [TILE_ORE_RICH]: {
    id: TILE_ORE_RICH,
    key: 'ore_rich',
    label: 'Rich Ore Vein',
    flowCost: COST_OPEN,
    moveSpeedScaleQ10: Q10_SCALE,
    extractorIncomePerSec: 8,
    buildable: true,
    blocksMovement: false,
    isOre: true,
  },
  [TILE_PORTAL]: {
    id: TILE_PORTAL,
    key: 'portal',
    label: 'Spawn Portal',
    flowCost: COST_OPEN,
    moveSpeedScaleQ10: Q10_SCALE,
    extractorIncomePerSec: 0,
    buildable: false,
    blocksMovement: false,
    isOre: false,
  },
} as const satisfies Record<TileId, TileDef>;

export const TILE_DEF_BY_ID: readonly TileDef[] = [
  TILE_DEFS[TILE_OPEN],
  TILE_DEFS[TILE_ROUGH],
  TILE_DEFS[TILE_ORE],
  TILE_DEFS[TILE_CLIFF],
  TILE_DEFS[TILE_ORE_RICH],
  TILE_DEFS[TILE_PORTAL],
];

export function getTileDef(tileId: number): TileDef {
  return TILE_DEF_BY_ID[tileId] ?? TILE_DEFS[TILE_CLIFF];
}

export const BUILDING_NONE = 0 as const;
export const BUILDING_CORE = 1 as const;
export const BUILDING_WALL = 2 as const;
export const BUILDING_PYLON = 3 as const;
export const BUILDING_EXTRACTOR = 4 as const;
export const BUILDING_TURRET_PULSE = 5 as const;
export const BUILDING_TURRET_GATLING = 6 as const;
export const BUILDING_TURRET_MORTAR = 7 as const;
export const BUILDING_TURRET_LASER = 8 as const;
export const BUILDING_TURRET_ARC = 9 as const;

/** Backwards-compatible alias for the default Pulse Turret. */
export const BUILDING_TURRET = BUILDING_TURRET_PULSE;

export type TurretBuildingId =
  | typeof BUILDING_TURRET_PULSE
  | typeof BUILDING_TURRET_GATLING
  | typeof BUILDING_TURRET_MORTAR
  | typeof BUILDING_TURRET_LASER
  | typeof BUILDING_TURRET_ARC;

export type BuildingId =
  | typeof BUILDING_NONE
  | typeof BUILDING_CORE
  | typeof BUILDING_WALL
  | typeof BUILDING_PYLON
  | typeof BUILDING_EXTRACTOR
  | TurretBuildingId;

export type PlaceableBuildingId =
  | typeof BUILDING_WALL
  | typeof BUILDING_PYLON
  | typeof BUILDING_EXTRACTOR
  | TurretBuildingId;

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

export type UnitKindId =
  | typeof UNIT_KIND_SWARMER
  | typeof UNIT_KIND_BREAKER
  | typeof UNIT_KIND_RUNNER;

export const UNIT_KIND_IDS = [
  UNIT_KIND_SWARMER,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
] as const satisfies readonly UnitKindId[];

export const UNIT_KIND_COUNT = 3 as const;

export const UNIT_FLAG_NONE = 0 as const;
export const UNIT_FLAG_ATTACKING = 1 as const;
export const UNIT_FLAG_BLOCKED = 2 as const;
export const UNIT_FLAG_SLOWED = 4 as const;
export const KNOWN_UNIT_FLAGS_MASK =
  UNIT_FLAG_ATTACKING | UNIT_FLAG_BLOCKED | UNIT_FLAG_SLOWED;

export const RULE_FLAG_NONE = 0 as const;
export const RULE_FLAG_ALLOW_DEBUG_COMMANDS = 1 as const;
export const KNOWN_RULE_FLAGS_MASK = RULE_FLAG_ALLOW_DEBUG_COMMANDS;

export const SYSTEM_PLAYER_ID = 0 as const;
export const MIN_PLAYER_COUNT = 1 as const;
export const MAX_PLAYER_COUNT = 8 as const;

export type PlayerCount = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/**
 * Pure Q10 sub-linear wave-size multipliers indexed by match `playerCount` (`1..8`).
 * - `1P`: exact `1.0x` (`1024`) identity (preserves solo hashes bit-for-bit).
 * - `2P..8P`: strictly increasing with strictly decreasing marginal increments (`<= 2.25x` at 8P,
 *   keeping 5-minute cumulative spawns `<= 7,448` safely under `STANDARD_CONFIG.maxUnits = 8192`).
 */
export const COOP_WAVE_SCALE_Q10 = {
  1: Q10_SCALE,
  2: 1280,
  3: 1504,
  4: 1704,
  5: 1880,
  6: 2040,
  7: 2180,
  8: 2304,
} as const satisfies Record<PlayerCount, number>;

const COOP_WAVE_SCALE_Q10_BY_COUNT: readonly number[] = [
  COOP_WAVE_SCALE_Q10[1],
  COOP_WAVE_SCALE_Q10[1],
  COOP_WAVE_SCALE_Q10[2],
  COOP_WAVE_SCALE_Q10[3],
  COOP_WAVE_SCALE_Q10[4],
  COOP_WAVE_SCALE_Q10[5],
  COOP_WAVE_SCALE_Q10[6],
  COOP_WAVE_SCALE_Q10[7],
  COOP_WAVE_SCALE_Q10[8],
];

/** Look up the deterministic Q10 wave-size multiplier for `playerCount` (clamped to `1..8`). */
export function getCoopWaveScaleQ10(playerCount: number): number {
  if (!Number.isFinite(playerCount)) {
    return COOP_WAVE_SCALE_Q10[1];
  }
  const count = Math.trunc(playerCount);
  if (count <= MIN_PLAYER_COUNT) {
    return COOP_WAVE_SCALE_Q10[1];
  }
  if (count >= MAX_PLAYER_COUNT) {
    return COOP_WAVE_SCALE_Q10[8];
  }
  return COOP_WAVE_SCALE_Q10_BY_COUNT[count] ?? COOP_WAVE_SCALE_Q10[1];
}

/**
 * Pure integer Q10 wave group count scaler shared by `stepWaveDirector()` and `formatWaveBurstForecast()`.
 * Preserves `1P` solo counts identically (`baseCount`) with zero floating-point drift.
 */
export function scaleWaveGroupCount(baseCount: number, playerCount: number): number {
  const safeBase = baseCount | 0;
  if (safeBase <= 0) {
    return 0;
  }
  const scaleQ10 = getCoopWaveScaleQ10(playerCount);
  if (scaleQ10 === Q10_SCALE) {
    return safeBase;
  }
  const scaled = mulQ10(safeBase, scaleQ10);
  return scaled > 0 ? scaled : 1;
}

export const FX_KIND_PULSE = 0 as const;
export const FX_KIND_GATLING = 1 as const;
export const FX_KIND_MORTAR = 2 as const;
export const FX_KIND_LASER = 3 as const;
export const FX_KIND_ARC = 4 as const;
export const FX_KIND_KILL_POP = 5 as const;
export const FX_KIND_BUILDING_HIT = 6 as const;
export const FX_KIND_BUILDING_DESTROYED = 7 as const;
export const FX_KIND_CORE_HIT = 8 as const;
export const FX_KIND_PYLON_SEVERED = 9 as const;
export const FX_KIND_WAVE_BURST = 10 as const;

export type FxKindId =
  | typeof FX_KIND_PULSE
  | typeof FX_KIND_GATLING
  | typeof FX_KIND_MORTAR
  | typeof FX_KIND_LASER
  | typeof FX_KIND_ARC
  | typeof FX_KIND_KILL_POP
  | typeof FX_KIND_BUILDING_HIT
  | typeof FX_KIND_BUILDING_DESTROYED
  | typeof FX_KIND_CORE_HIT
  | typeof FX_KIND_PYLON_SEVERED
  | typeof FX_KIND_WAVE_BURST;

export const FX_KIND_IDS = [
  FX_KIND_PULSE,
  FX_KIND_GATLING,
  FX_KIND_MORTAR,
  FX_KIND_LASER,
  FX_KIND_ARC,
  FX_KIND_KILL_POP,
  FX_KIND_BUILDING_HIT,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_CORE_HIT,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
] as const satisfies readonly FxKindId[];

export const CMD_PLACE_BUILDING = 1 as const;
export const CMD_REMOVE_BUILDING = 2 as const;
export const CMD_SPAWN_SWARM = 3 as const;
export const CMD_CLEAR_UNITS = 4 as const;

/** Backwards-compatible aliases kept for existing tests and callers. */
export const CMD_PLACE_WALL = CMD_PLACE_BUILDING;
export const CMD_REMOVE_WALL = CMD_REMOVE_BUILDING;

export type BuildingCategory =
  | 'none'
  | 'core'
  | 'wall'
  | 'pylon'
  | 'extractor'
  | 'turret';

export interface BuildingDef {
  readonly id: BuildingId;
  readonly category: BuildingCategory;
  readonly key:
    | 'none'
    | 'core'
    | 'wall'
    | 'pylon'
    | 'extractor'
    | 'turret_pulse'
    | 'turret_gatling'
    | 'turret_mortar'
    | 'turret_laser'
    | 'turret_arc';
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
  readonly isTurret: boolean;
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
    category: 'none',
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
    isTurret: false,
    relayRangeTiles: 0,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_CORE]: {
    id: BUILDING_CORE,
    category: 'core',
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
    isTurret: false,
    relayRangeTiles: 12,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_WALL]: {
    id: BUILDING_WALL,
    category: 'wall',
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
    isTurret: false,
    relayRangeTiles: 0,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_PYLON]: {
    id: BUILDING_PYLON,
    category: 'pylon',
    key: 'pylon',
    label: 'Relay Pylon',
    hotkey: '2',
    buildCost: 30,
    refundCredits: 15,
    maxHp: 95,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: true,
    requiresPower: true,
    isTurret: false,
    relayRangeTiles: 10,
    capacitorTicks: 0,
    incomePerSec: 0,
  },
  [BUILDING_EXTRACTOR]: {
    id: BUILDING_EXTRACTOR,
    category: 'extractor',
    key: 'extractor',
    label: 'Extractor',
    hotkey: '3',
    buildCost: 100,
    refundCredits: 50,
    maxHp: 120,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: true,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    isTurret: false,
    relayRangeTiles: 0,
    capacitorTicks: 60,
    incomePerSec: TILE_DEFS[TILE_ORE].extractorIncomePerSec,
  },
  [BUILDING_TURRET_PULSE]: {
    id: BUILDING_TURRET_PULSE,
    category: 'turret',
    key: 'turret_pulse',
    label: 'Pulse',
    hotkey: '4',
    buildCost: 55,
    refundCredits: 27,
    maxHp: 150,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    isTurret: true,
    relayRangeTiles: 0,
    capacitorTicks: 100,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_GATLING]: {
    id: BUILDING_TURRET_GATLING,
    category: 'turret',
    key: 'turret_gatling',
    label: 'Gatling',
    hotkey: '5',
    buildCost: 70,
    refundCredits: 35,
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
    isTurret: true,
    relayRangeTiles: 0,
    capacitorTicks: 90,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_MORTAR]: {
    id: BUILDING_TURRET_MORTAR,
    category: 'turret',
    key: 'turret_mortar',
    label: 'Mortar',
    hotkey: '6',
    buildCost: 105,
    refundCredits: 52,
    maxHp: 155,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    isTurret: true,
    relayRangeTiles: 0,
    capacitorTicks: 120,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_LASER]: {
    id: BUILDING_TURRET_LASER,
    category: 'turret',
    key: 'turret_laser',
    label: 'Laser',
    hotkey: '7',
    buildCost: 120,
    refundCredits: 60,
    maxHp: 150,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    isTurret: true,
    relayRangeTiles: 0,
    capacitorTicks: 100,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_ARC]: {
    id: BUILDING_TURRET_ARC,
    category: 'turret',
    key: 'turret_arc',
    label: 'Arc',
    hotkey: '8',
    buildCost: 85,
    refundCredits: 42,
    maxHp: 135,
    flowCost: COST_BUILDING,
    blocksMovement: true,
    attackable: true,
    removable: true,
    placeable: true,
    requiresOreTile: false,
    isPowerSource: false,
    relaysPower: false,
    requiresPower: true,
    isTurret: true,
    relayRangeTiles: 0,
    capacitorTicks: 110,
    incomePerSec: 0,
  },
} as const satisfies Record<BuildingId, BuildingDef>;

export const BUILDING_DEF_BY_ID: readonly BuildingDef[] = [
  BUILDING_DEFS[BUILDING_NONE],
  BUILDING_DEFS[BUILDING_CORE],
  BUILDING_DEFS[BUILDING_WALL],
  BUILDING_DEFS[BUILDING_PYLON],
  BUILDING_DEFS[BUILDING_EXTRACTOR],
  BUILDING_DEFS[BUILDING_TURRET_PULSE],
  BUILDING_DEFS[BUILDING_TURRET_GATLING],
  BUILDING_DEFS[BUILDING_TURRET_MORTAR],
  BUILDING_DEFS[BUILDING_TURRET_LASER],
  BUILDING_DEFS[BUILDING_TURRET_ARC],
];

export const TURRET_BUILDING_IDS = [
  BUILDING_TURRET_PULSE,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_ARC,
] as const satisfies readonly TurretBuildingId[];

export const PLACEABLE_BUILDING_IDS = [
  BUILDING_WALL,
  BUILDING_PYLON,
  BUILDING_EXTRACTOR,
  BUILDING_TURRET_PULSE,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_ARC,
] as const satisfies readonly PlaceableBuildingId[];

export function getBuildingDef(id: number): BuildingDef {
  return BUILDING_DEF_BY_ID[id] ?? BUILDING_DEFS[BUILDING_NONE];
}

export type TurretTargetPriority = 'nearest' | 'armored' | 'unslowed';

export interface TurretDef {
  readonly buildingId: TurretBuildingId;
  readonly key: 'pulse' | 'gatling' | 'mortar' | 'laser' | 'arc';
  readonly label: string;
  readonly fxKind: FxKindId;
  /** Maximum weapon range in map tiles. */
  readonly rangeTiles: number;
  /** Maximum weapon range in Q10 sub-units (`rangeTiles * Q10_SCALE`). */
  readonly rangeQ10: number;
  /** Cooldown between shots in 20Hz simulation ticks. */
  readonly fireIntervalTicks: number;
  /** Raw weapon damage per hit before armor reduction. */
  readonly damage: number;
  /** Armor points ignored on impact (effectiveArmor = max(0, targetArmor - armorPierce)). */
  readonly armorPierce: number;
  /** AoE splash radius in Q10 sub-units (0 = single target). */
  readonly splashRadiusQ10: number;
  /** Max total units damaged by one splash detonation (1 = single target). */
  readonly splashMaxTargets: number;
  /** Additional chain jumps after primary target (0 = no chain). */
  readonly chainCount: number;
  /** Max jump distance per chain hop in Q10 sub-units. */
  readonly chainRadiusQ10: number;
  /** Slow status duration applied on hit in 20Hz ticks (0 = no slow). */
  readonly slowDurationTicks: number;
  /** Visual projectile/beam lifetime hint in 20Hz ticks (packed into FX side-channel). */
  readonly fxDurationTicks: number;
  /** Deterministic targeting priority before (distSq, unitId) tie-break. */
  readonly targetPriority: TurretTargetPriority;
}

export const TURRET_DEFS = {
  [BUILDING_TURRET_PULSE]: {
    buildingId: BUILDING_TURRET_PULSE,
    key: 'pulse',
    label: 'Pulse Turret',
    fxKind: FX_KIND_PULSE,
    rangeTiles: 7,
    rangeQ10: 7 * Q10_SCALE,
    fireIntervalTicks: 10,
    damage: 20,
    armorPierce: 6,
    splashRadiusQ10: 0,
    splashMaxTargets: 1,
    chainCount: 0,
    chainRadiusQ10: 0,
    slowDurationTicks: 0,
    fxDurationTicks: 4,
    targetPriority: 'nearest',
  },
  [BUILDING_TURRET_GATLING]: {
    buildingId: BUILDING_TURRET_GATLING,
    key: 'gatling',
    label: 'Gatling Turret',
    fxKind: FX_KIND_GATLING,
    rangeTiles: 6,
    rangeQ10: 6 * Q10_SCALE,
    fireIntervalTicks: 3,
    damage: 10,
    armorPierce: 0,
    splashRadiusQ10: 0,
    splashMaxTargets: 1,
    chainCount: 0,
    chainRadiusQ10: 0,
    slowDurationTicks: 0,
    fxDurationTicks: 3,
    targetPriority: 'nearest',
  },
  [BUILDING_TURRET_MORTAR]: {
    buildingId: BUILDING_TURRET_MORTAR,
    key: 'mortar',
    label: 'Mortar Turret',
    fxKind: FX_KIND_MORTAR,
    rangeTiles: 11,
    rangeQ10: 11 * Q10_SCALE,
    fireIntervalTicks: 32,
    damage: 22,
    armorPierce: 0,
    splashRadiusQ10: 2048,
    splashMaxTargets: 10,
    chainCount: 0,
    chainRadiusQ10: 0,
    slowDurationTicks: 0,
    fxDurationTicks: 8,
    targetPriority: 'nearest',
  },
  [BUILDING_TURRET_LASER]: {
    buildingId: BUILDING_TURRET_LASER,
    key: 'laser',
    label: 'Laser Turret',
    fxKind: FX_KIND_LASER,
    rangeTiles: 9,
    rangeQ10: 9 * Q10_SCALE,
    fireIntervalTicks: 24,
    damage: 112,
    armorPierce: 22,
    splashRadiusQ10: 0,
    splashMaxTargets: 1,
    chainCount: 0,
    chainRadiusQ10: 0,
    slowDurationTicks: 0,
    fxDurationTicks: 6,
    targetPriority: 'armored',
  },
  [BUILDING_TURRET_ARC]: {
    buildingId: BUILDING_TURRET_ARC,
    key: 'arc',
    label: 'Arc Slow Turret',
    fxKind: FX_KIND_ARC,
    rangeTiles: 7,
    rangeQ10: 7 * Q10_SCALE,
    fireIntervalTicks: 18,
    damage: 6,
    armorPierce: 0,
    splashRadiusQ10: 0,
    splashMaxTargets: 1,
    chainCount: 3,
    chainRadiusQ10: 2816,
    slowDurationTicks: 46,
    fxDurationTicks: 6,
    targetPriority: 'unslowed',
  },
} as const satisfies Record<TurretBuildingId, TurretDef>;

const TURRET_DEF_BY_BUILDING_ID: readonly (TurretDef | null)[] = [
  null,
  null,
  null,
  null,
  null,
  TURRET_DEFS[BUILDING_TURRET_PULSE],
  TURRET_DEFS[BUILDING_TURRET_GATLING],
  TURRET_DEFS[BUILDING_TURRET_MORTAR],
  TURRET_DEFS[BUILDING_TURRET_LASER],
  TURRET_DEFS[BUILDING_TURRET_ARC],
];

export function getTurretDef(buildingId: number): TurretDef | null {
  return TURRET_DEF_BY_BUILDING_ID[buildingId] ?? null;
}

export interface UnitDef {
  readonly id: UnitKindId;
  readonly key: 'swarmer' | 'breaker' | 'runner';
  readonly label: string;
  readonly pluralLabel: string;
  readonly maxHp: number;
  /** Flat armor subtracted from incoming hits after weapon armorPierce. */
  readonly armor: number;
  /** Base travel speed in Q10 sub-units per 50 ms tick. */
  readonly speedQ10: number;
  /** Base melee damage per attack against buildings and Core. */
  readonly attackDamage: number;
  /** Q10 damage multiplier against walls (1024 = 1x, 2560 = 2.5x). */
  readonly wallDamageScaleQ10: number;
  /** Q10 damage multiplier against Relay Pylons (1024 = 1x, 2560 = 2.5x). */
  readonly pylonDamageScaleQ10: number;
  /** Ticks between melee strikes. */
  readonly attackCooldownTicks: number;
  /** Credits awarded when killed by player defenses. */
  readonly killBountyCredits: number;
  /** If true, follows the multi-goal Relay Pylon flanking field whenever Pylons exist. */
  readonly targetsPylons: boolean;
}

export const UNIT_DEFS = {
  [UNIT_KIND_SWARMER]: {
    id: UNIT_KIND_SWARMER,
    key: 'swarmer',
    label: 'Swarmer',
    pluralLabel: 'Swarmers',
    maxHp: 40,
    armor: 0,
    speedQ10: 154,
    attackDamage: 12,
    wallDamageScaleQ10: Q10_SCALE,
    pylonDamageScaleQ10: Q10_SCALE,
    attackCooldownTicks: 10,
    killBountyCredits: 1,
    targetsPylons: false,
  },
  [UNIT_KIND_BREAKER]: {
    id: UNIT_KIND_BREAKER,
    key: 'breaker',
    label: 'Armored Breaker',
    pluralLabel: 'Breakers',
    maxHp: 220,
    armor: 22,
    speedQ10: 114,
    attackDamage: 22,
    wallDamageScaleQ10: 2560,
    pylonDamageScaleQ10: Q10_SCALE,
    attackCooldownTicks: 14,
    killBountyCredits: 4,
    targetsPylons: false,
  },
  [UNIT_KIND_RUNNER]: {
    id: UNIT_KIND_RUNNER,
    key: 'runner',
    label: 'Pylon Runner',
    pluralLabel: 'Runners',
    maxHp: 42,
    armor: 0,
    speedQ10: 246,
    attackDamage: 12,
    wallDamageScaleQ10: 768,
    pylonDamageScaleQ10: 2560,
    attackCooldownTicks: 8,
    killBountyCredits: 2,
    targetsPylons: true,
  },
} as const satisfies Record<UnitKindId, UnitDef>;

const UNIT_DEF_BY_ID: readonly UnitDef[] = [
  UNIT_DEFS[UNIT_KIND_SWARMER],
  UNIT_DEFS[UNIT_KIND_BREAKER],
  UNIT_DEFS[UNIT_KIND_RUNNER],
];

export function getUnitDef(kind: number): UnitDef {
  return UNIT_DEF_BY_ID[kind] ?? UNIT_DEFS[UNIT_KIND_SWARMER];
}

export const COMBAT_TUNING = {
  /** Movement speed multiplier in Q10 while slowed by Arc turrets (512 = 50% speed). */
  slowSpeedScaleQ10: 512,
  /** Minimum damage dealt by any weapon hit after armor reduction. */
  minHitDamage: 1,
  /** Minimum melee damage dealt by any unit against buildings. */
  minMeleeDamage: 1,
  /** Maximum transient FX events emitted per tick (caps render side-channel). */
  maxFxEventsPerTick: 256,
  /** Reserved FX slots per tick guaranteed for critical alerts (CORE_HIT/PYLON_SEVERED/WAVE_BURST). */
  reservedCriticalFxSlots: 32,
  /** Per-tick FX emit cap for turret shots (pulse/gatling/mortar/laser/arc). */
  maxTurretFxPerTick: 160,
  /** Per-tick FX emit cap for enemy death pops. */
  maxKillPopFxPerTick: 24,
  /** Per-tick FX emit cap for melee building hit sparks (prevents starving turrets/alerts). */
  maxBuildingHitFxPerTick: 16,
  /** Per-tick FX emit cap for non-pylon building destruction shockwaves. */
  maxBuildingDestroyedFxPerTick: 12,
  /** Per-tick FX emit cap for critical alerts (CORE_HIT/PYLON_SEVERED/WAVE_BURST). */
  maxCriticalFxPerTick: 32,
  /** Transient visual lifetimes in 20 Hz ticks for combat juice FX events. */
  killPopFxDurationTicks: 5,
  buildingHitFxDurationTicks: 4,
  buildingDestroyedFxDurationTicks: 8,
  coreHitFxDurationTicks: 10,
  pylonSeveredFxDurationTicks: 10,
  waveBurstFxDurationTicks: 12,
  /** Pre-allocated scratch buffer capacity for AoE splash spatial queries. */
  maxSplashScratch: 64,
  /** Pre-allocated visited-ID scratch buffer capacity for Arc chain lightning. */
  maxChainTargets: 8,
  /** Initial pre-allocated capacity for active turret cell index list. */
  initialTurretCapacity: 64,
  /** Initial pre-allocated capacity for Relay Pylon goal cell list. */
  initialPylonGoalCapacity: 32,
} as const;

export function computeTurretHitDamage(
  rawDamage: number,
  armorPierce: number,
  targetArmor: number,
): number {
  const effectiveArmor = targetArmor > armorPierce ? targetArmor - armorPierce : 0;
  const reduced = rawDamage - effectiveArmor;
  return reduced < COMBAT_TUNING.minHitDamage ? COMBAT_TUNING.minHitDamage : reduced;
}

export function computeUnitMeleeDamage(
  baseDamage: number,
  unitDef: UnitDef,
  targetDef: BuildingDef,
): number {
  let dmg = baseDamage;
  if (targetDef.category === 'wall' && unitDef.wallDamageScaleQ10 !== Q10_SCALE) {
    dmg = mulQ10(dmg, unitDef.wallDamageScaleQ10);
  } else if (targetDef.category === 'pylon' && unitDef.pylonDamageScaleQ10 !== Q10_SCALE) {
    dmg = mulQ10(dmg, unitDef.pylonDamageScaleQ10);
  }
  return dmg < COMBAT_TUNING.minMeleeDamage ? COMBAT_TUNING.minMeleeDamage : dmg;
}

export function getUnitMaxHp(config: SwarmSimConfig, kind: number): number {
  const def = getUnitDef(kind);
  if (def.id === UNIT_KIND_SWARMER) {
    return config.unitMaxHp;
  }
  return def.maxHp;
}

export function getUnitSpeedQ10(config: SwarmSimConfig, kind: number): number {
  const def = getUnitDef(kind);
  if (def.id === UNIT_KIND_SWARMER) {
    return config.unitSpeedQ10;
  }
  return def.speedQ10;
}

export function getUnitAttackDamage(config: SwarmSimConfig, kind: number): number {
  const def = getUnitDef(kind);
  if (def.id === UNIT_KIND_SWARMER) {
    return config.unitAttackDamage;
  }
  return def.attackDamage;
}

export function getUnitAttackCooldownTicks(config: SwarmSimConfig, kind: number): number {
  const def = getUnitDef(kind);
  if (def.id === UNIT_KIND_SWARMER) {
    return config.unitAttackCooldownTicks;
  }
  return def.attackCooldownTicks;
}

export const MAP_GEN_CONFIG = {
  // Open-basin layout parameters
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

  // Sculpted canyon layout parameters (scaled proportionally from 80x80 base)
  canyonBaseDimension: 80,
  canyonLargeBorderThreshold: 112,
  canyonBorderMin: 2,
  canyonBorderMax: 3,
  canyonPortalInsetPadding: 2,
  canyonLargeInsetScaleNum: 2,
  canyonLargeInsetScaleDen: 5,
  canyonMaxChokeScaleQ10: 1180,
  canyonPortalPadHalf: 1,
  canyonPortalRoomRadius: 4,
  canyonPlazaBasePadding: 6,
  canyonPlazaScaleDivisor: 24,
  canyonPlazaMaxPadding: 10,
  canyonLaneCount: 4,
  canyonLatOffsetNum: 3,
  canyonLatOffsetDen: 10,
  canyonLatOffsetMin: 2,
  canyonLatOffsetMax: 24,
  canyonLatMinRatioDen: 10,
  canyonLatMinFloor: 1,
  canyonLatMinCeil: 8,
  canyonBowlProgressNum: 32,
  canyonBowlProgressDen: 100,
  canyonChokeProgressNum: 59,
  canyonChokeProgressDen: 100,
  canyonChokeWidthMinBase: 4,
  canyonChokeWidthMaxBase: 7,
  canyonBowlWidthMinBase: 8,
  canyonBowlWidthMaxBase: 11,
  canyonRoughBandHalfLen: 2,
  canyonRoughSweepExtra: 4,
  canyonFallbackCorridorWidth: 4,
  starterOreVeinCount: 2,
  starterOreTilesPerVein: 2,
  starterOreTotalCap: 4,
  starterOreMinDist: 6,
  starterOreMaxDist: 10,
  starterOreFallbackDist: 7,
  richOrePocketMin: 3,
  richOrePocketMax: 4,
  richOreMinSpanPct: 48,
  richOreMaxSpanPct: 70,
  richOreVeinSpan: 1,
  maxPortals: 16,
} as const;

export const SPAWN_CONFIG = {
  placementAttempts: 8,
  perimeterEdgeCount: 4,
  perimeterDepthMin: 1,
  perimeterDepthMax: 2,
  perimeterEdgeMargin: 2,
  clusterSpreadTiles: 3,
  portalSpawnSpreadTiles: 2,
  portalLargeBatchThreshold: 500,
  portalLargeBatchSpreadTiles: 4,
  tileJitterMinQ10: -256,
  tileJitterMaxQ10: 255,
} as const;

export const PORTAL_FRONT_MASK_NORTH = 1 as const;
export const PORTAL_FRONT_MASK_EAST = 2 as const;
export const PORTAL_FRONT_MASK_SOUTH = 4 as const;
export const PORTAL_FRONT_MASK_WEST = 8 as const;

export const TELEGRAPH_CONFIG = {
  /** Pre-burst directional telegraph lead window (15 s * 20 Hz = 300 ticks). */
  leadTicks: 15 * SIM_TICK_HZ,
  /** Number of waypoints emitted per portal in structural `portalPaths` deltas. */
  portalPathWaypoints: 12,
  /** Flow-field cells walked between consecutive portal path waypoints. */
  portalPathStepStride: 2,
} as const;

export const SPAWN_FRONT_ALL = 0 as const;
export const SPAWN_FRONT_NORTH = 1 as const;
export const SPAWN_FRONT_EAST = 2 as const;
export const SPAWN_FRONT_SOUTH = 3 as const;
export const SPAWN_FRONT_WEST = 4 as const;
export const SPAWN_FRONT_EAST_WEST = 5 as const;
export const SPAWN_FRONT_NORTH_SOUTH = 6 as const;

export type SpawnFrontId =
  | typeof SPAWN_FRONT_ALL
  | typeof SPAWN_FRONT_NORTH
  | typeof SPAWN_FRONT_EAST
  | typeof SPAWN_FRONT_SOUTH
  | typeof SPAWN_FRONT_WEST
  | typeof SPAWN_FRONT_EAST_WEST
  | typeof SPAWN_FRONT_NORTH_SOUTH;

/** Perimeter edge indices (0=North, 1=East, 2=South, 3=West) for each spawn front. */
export const SPAWN_FRONT_EDGES = {
  [SPAWN_FRONT_ALL]: [0, 1, 2, 3],
  [SPAWN_FRONT_NORTH]: [0],
  [SPAWN_FRONT_EAST]: [1],
  [SPAWN_FRONT_SOUTH]: [2],
  [SPAWN_FRONT_WEST]: [3],
  [SPAWN_FRONT_EAST_WEST]: [1, 3],
  [SPAWN_FRONT_NORTH_SOUTH]: [0, 2],
} as const satisfies Record<SpawnFrontId, readonly number[]>;

/** Portal bitmask (N=1, E=2, S=4, W=8) matching each spawn front. */
export const SPAWN_FRONT_PORTAL_MASKS = {
  [SPAWN_FRONT_ALL]:
    PORTAL_FRONT_MASK_NORTH |
    PORTAL_FRONT_MASK_EAST |
    PORTAL_FRONT_MASK_SOUTH |
    PORTAL_FRONT_MASK_WEST,
  [SPAWN_FRONT_NORTH]: PORTAL_FRONT_MASK_NORTH,
  [SPAWN_FRONT_EAST]: PORTAL_FRONT_MASK_EAST,
  [SPAWN_FRONT_SOUTH]: PORTAL_FRONT_MASK_SOUTH,
  [SPAWN_FRONT_WEST]: PORTAL_FRONT_MASK_WEST,
  [SPAWN_FRONT_EAST_WEST]: PORTAL_FRONT_MASK_EAST | PORTAL_FRONT_MASK_WEST,
  [SPAWN_FRONT_NORTH_SOUTH]: PORTAL_FRONT_MASK_NORTH | PORTAL_FRONT_MASK_SOUTH,
} as const satisfies Record<SpawnFrontId, number>;

/** Human-readable directional labels for HUD wave forecast chips. */
export const SPAWN_FRONT_LABELS = {
  [SPAWN_FRONT_ALL]: 'ALL FRONTS',
  [SPAWN_FRONT_NORTH]: 'NORTH',
  [SPAWN_FRONT_EAST]: 'EAST',
  [SPAWN_FRONT_SOUTH]: 'SOUTH',
  [SPAWN_FRONT_WEST]: 'WEST',
  [SPAWN_FRONT_EAST_WEST]: 'EAST + WEST',
  [SPAWN_FRONT_NORTH_SOUTH]: 'NORTH + SOUTH',
} as const satisfies Record<SpawnFrontId, string>;

export const MATCH_STATUS_ACTIVE = 0 as const;
export const MATCH_STATUS_VICTORY = 1 as const;
export const MATCH_STATUS_DEFEAT = 2 as const;

export type MatchStatus =
  | typeof MATCH_STATUS_ACTIVE
  | typeof MATCH_STATUS_VICTORY
  | typeof MATCH_STATUS_DEFEAT;

export const MATCH_CONFIG = {
  /** Standard 5-minute vertical-slice match length (300 s * 20 Hz = 6,000 ticks). */
  durationTicks: 300 * SIM_TICK_HZ,
  /** Default rewind window offered on the defeat overlay (15 s * 20 Hz = 300 ticks). */
  rewindRetryOffsetTicks: 15 * SIM_TICK_HZ,
  secondsPerMinute: 60,
  doubleDigitThreshold: 10,
} as const;

export type WavePhaseId = 1 | 2 | 3 | 4 | 5;
export type WavePhaseKey = 'calm' | 'scout' | 'armored' | 'probe' | 'climax';

export interface WaveSpawnGroup {
  readonly unitKind: UnitKindId;
  readonly count: number;
}

export interface WaveBurstDef {
  readonly phaseId: WavePhaseId;
  readonly triggerTick: number;
  readonly front: SpawnFrontId;
  readonly groups: readonly WaveSpawnGroup[];
}

export interface WavePhaseDef {
  readonly id: WavePhaseId;
  readonly key: WavePhaseKey;
  readonly label: string;
  readonly summary: string;
  readonly startTick: number;
  readonly endTick: number;
  readonly bursts: readonly WaveBurstDef[];
}

/**
 * Declarative 5-minute (6,000-tick @ 20 Hz) wave schedule:
 *   0:00-0:30 Calm            -> build starter Extractors, Relay Pylons, and opening choke defense
 *   0:30-2:00 Scout           -> pure-Swarmer opener then escalating probes with Pylon Runners
 *   2:00-3:35 Armored         -> heavy Armored Wall-Breakers pushing canyon choke points
 *   3:35-4:20 Two-Front Probe -> dual opposite-front Runner + Swarmer strikes testing relays
 *   4:20-5:00 Climax          -> front-loaded all-front assault (5200/5400/5560) reachable on 80x80 & 128x128
 */
export const WAVE_PHASE_DEFS = [
  {
    id: 1,
    key: 'calm',
    label: 'Calm',
    summary: 'Build Extractors, Relay Pylons, and opening choke defenses.',
    startTick: 0,
    endTick: 600,
    bursts: [],
  },
  {
    id: 2,
    key: 'scout',
    label: 'Scout',
    summary: 'Swarmers followed by fast Pylon Runners probing rotating portals.',
    startTick: 600,
    endTick: 2400,
    bursts: [
      {
        phaseId: 2,
        triggerTick: 600,
        front: SPAWN_FRONT_NORTH,
        groups: [{ unitKind: UNIT_KIND_SWARMER, count: 32 }],
      },
      {
        phaseId: 2,
        triggerTick: 1000,
        front: SPAWN_FRONT_EAST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 46 },
          { unitKind: UNIT_KIND_RUNNER, count: 16 },
        ],
      },
      {
        phaseId: 2,
        triggerTick: 1480,
        front: SPAWN_FRONT_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 60 },
          { unitKind: UNIT_KIND_BREAKER, count: 4 },
          { unitKind: UNIT_KIND_RUNNER, count: 18 },
        ],
      },
      {
        phaseId: 2,
        triggerTick: 1940,
        front: SPAWN_FRONT_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 78 },
          { unitKind: UNIT_KIND_BREAKER, count: 8 },
          { unitKind: UNIT_KIND_RUNNER, count: 22 },
        ],
      },
    ],
  },
  {
    id: 3,
    key: 'armored',
    label: 'Armored',
    summary: 'Armored Wall-Breakers pushing canyon fortifications.',
    startTick: 2400,
    endTick: 4300,
    bursts: [
      {
        phaseId: 3,
        triggerTick: 2400,
        front: SPAWN_FRONT_NORTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 84 },
          { unitKind: UNIT_KIND_BREAKER, count: 18 },
          { unitKind: UNIT_KIND_RUNNER, count: 18 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 2875,
        front: SPAWN_FRONT_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 106 },
          { unitKind: UNIT_KIND_BREAKER, count: 26 },
          { unitKind: UNIT_KIND_RUNNER, count: 24 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 3350,
        front: SPAWN_FRONT_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 128 },
          { unitKind: UNIT_KIND_BREAKER, count: 34 },
          { unitKind: UNIT_KIND_RUNNER, count: 30 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 3825,
        front: SPAWN_FRONT_EAST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 150 },
          { unitKind: UNIT_KIND_BREAKER, count: 42 },
          { unitKind: UNIT_KIND_RUNNER, count: 36 },
        ],
      },
    ],
  },
  {
    id: 4,
    key: 'probe',
    label: 'Two-Front Probe',
    summary: 'Simultaneous dual-front Runner and Swarmer strikes targeting relays.',
    startTick: 4300,
    endTick: 5200,
    bursts: [
      {
        phaseId: 4,
        triggerTick: 4300,
        front: SPAWN_FRONT_EAST_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 176 },
          { unitKind: UNIT_KIND_BREAKER, count: 32 },
          { unitKind: UNIT_KIND_RUNNER, count: 72 },
        ],
      },
      {
        phaseId: 4,
        triggerTick: 4600,
        front: SPAWN_FRONT_NORTH_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 204 },
          { unitKind: UNIT_KIND_BREAKER, count: 40 },
          { unitKind: UNIT_KIND_RUNNER, count: 84 },
        ],
      },
      {
        phaseId: 4,
        triggerTick: 4900,
        front: SPAWN_FRONT_EAST_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 236 },
          { unitKind: UNIT_KIND_BREAKER, count: 48 },
          { unitKind: UNIT_KIND_RUNNER, count: 96 },
        ],
      },
    ],
  },
  {
    id: 5,
    key: 'climax',
    label: 'Climax',
    summary: 'All-front mega-swarm surge — hold the Core until 5:00.',
    startTick: 5200,
    endTick: MATCH_CONFIG.durationTicks,
    bursts: [
      {
        phaseId: 5,
        triggerTick: 5200,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 250 },
          { unitKind: UNIT_KIND_BREAKER, count: 52 },
          { unitKind: UNIT_KIND_RUNNER, count: 84 },
        ],
      },
      {
        phaseId: 5,
        triggerTick: 5400,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 296 },
          { unitKind: UNIT_KIND_BREAKER, count: 64 },
          { unitKind: UNIT_KIND_RUNNER, count: 104 },
        ],
      },
      {
        phaseId: 5,
        triggerTick: 5560,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 360 },
          { unitKind: UNIT_KIND_RUNNER, count: 132 },
        ],
      },
    ],
  },
] as const satisfies readonly WavePhaseDef[];

export const WAVE_PHASE_COUNT: number = WAVE_PHASE_DEFS.length;

/** Canonical flattened spawn-burst schedule in ascending triggerTick order for 0-GC O(1) stepping. */
export const WAVE_SPAWN_BURSTS: readonly WaveBurstDef[] = Object.freeze(
  WAVE_PHASE_DEFS.flatMap((phase: WavePhaseDef): readonly WaveBurstDef[] => phase.bursts),
);

export function getWavePhaseById(phaseId: number): WavePhaseDef {
  const idx = phaseId - 1;
  if (idx >= 0 && idx < WAVE_PHASE_DEFS.length) {
    const found = WAVE_PHASE_DEFS[idx];
    if (found !== undefined) {
      return found;
    }
  }
  return WAVE_PHASE_DEFS[0];
}

export function getWavePhaseForTick(tick: number): WavePhaseDef {
  const clamped = tick < 0 ? 0 : tick;
  for (let i = WAVE_PHASE_DEFS.length - 1; i >= 0; i--) {
    const phase = WAVE_PHASE_DEFS[i];
    if (phase !== undefined && clamped >= phase.startTick) {
      return phase;
    }
  }
  return WAVE_PHASE_DEFS[0];
}

export function getNextWavePhaseStartTick(tick: number): number {
  const clamped = tick < 0 ? 0 : tick;
  for (let i = 0; i < WAVE_PHASE_DEFS.length; i++) {
    const phase = WAVE_PHASE_DEFS[i];
    if (phase !== undefined && phase.startTick > clamped) {
      return phase.startTick;
    }
  }
  return MATCH_CONFIG.durationTicks;
}

/** Deterministic integer MM:SS clock formatter for 20 Hz simulation ticks. */
export function formatMatchClock(ticks: number): string {
  const safeTicks = ticks > 0 ? ticks : 0;
  const totalSeconds = Math.trunc(safeTicks / SIM_TICK_HZ);
  const minutes = Math.trunc(totalSeconds / MATCH_CONFIG.secondsPerMinute);
  const seconds = totalSeconds % MATCH_CONFIG.secondsPerMinute;
  const secStr =
    seconds < MATCH_CONFIG.doubleDigitThreshold ? `0${seconds}` : String(seconds);
  return `${minutes}:${secStr}`;
}

/** Check whether a scheduled burst lies inside the active pre-burst telegraph lead window. */
export function isWaveBurstTelegraphed(
  burst: WaveBurstDef,
  currentTick: number,
): boolean {
  const remaining = burst.triggerTick - currentTick;
  return remaining >= 0 && remaining <= TELEGRAPH_CONFIG.leadTicks;
}

/**
 * Format an arbitrary scheduled wave burst into a concise directional HUD forecast string,
 * e.g. `IN 0:15 · NORTH · 32 Swarmers` or `IN 0:12 · EAST · 44 Swarmers + 8 Runners`.
 * Scales group counts deterministically via `scaleWaveGroupCount` for co-op `playerCount` (`1..8`).
 */
export function formatWaveBurstForecast(
  burst: WaveBurstDef,
  ticksRemaining: number,
  playerCount: number = MIN_PLAYER_COUNT,
): string {
  const safeRemaining = ticksRemaining > 0 ? ticksRemaining : 0;
  const frontLabel = SPAWN_FRONT_LABELS[burst.front];
  const groupParts: string[] = [];
  for (let i = 0; i < burst.groups.length; i++) {
    const g = burst.groups[i];
    if (g === undefined || g.count <= 0) continue;
    const scaledCount = scaleWaveGroupCount(g.count, playerCount);
    if (scaledCount <= 0) continue;
    const def = getUnitDef(g.unitKind);
    groupParts.push(`${scaledCount} ${scaledCount === 1 ? def.label : def.pluralLabel}`);
  }
  const summary = groupParts.length > 0 ? groupParts.join(' + ') : 'Swarm';
  return `IN ${formatMatchClock(safeRemaining)} · ${frontLabel} · ${summary}`;
}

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
  /** Base Swarmer travel speed in Q10 sub-units per 50 ms tick. */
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
  /** Whether the 5-minute deterministic Wave Director spawns waves and checks 5:00 victory. */
  readonly waveDirectorEnabled: boolean;
  /** Pluggable deterministic map layout identifier (0 = Canyon, 1 = Open Basin). */
  readonly mapLayoutId: MapLayoutId;
  /** Unsigned 32-bit match rule bitmask (e.g. `RULE_FLAG_ALLOW_DEBUG_COMMANDS` vs `RULE_FLAG_NONE`). */
  readonly rulesFlags: number;
  /** Fixed match-start co-op player count (`1..8`; slot `0` is reserved for system commands). */
  readonly playerCount: number;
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
  readonly waveCount: number;
  readonly matchStatus: MatchStatus;
  readonly matchEndTick: number;
  readonly matchDurationTicks: number;
  readonly nextWaveTick: number;
  readonly nextBurstTick: number;
  /** Index into WAVE_SPAWN_BURSTS for the next scheduled burst, or -1 if none. */
  readonly nextBurstIndex: number;
  readonly totalSpawned: number;
  readonly totalKilled: number;
  readonly buildingsBuilt: number;
  readonly buildingsDestroyed: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
  readonly peakIncomePerSec: number;
  readonly coreDamageTaken: number;
  readonly pylonsLost: number;
}

export function createInitialHudTelemetry(config: SwarmSimConfig): SwarmHudTelemetry {
  const hasBurst = config.waveDirectorEnabled && WAVE_SPAWN_BURSTS.length > 0;
  return {
    credits: config.startingCredits,
    incomePerSec: config.passiveIncomePerSec,
    coreHp: config.coreMaxHp,
    coreMaxHp: config.coreMaxHp,
    poweredBuildings: 0,
    drainingBuildings: 0,
    unpoweredBuildings: 0,
    activeExtractors: 0,
    wave: 1,
    waveCount: WAVE_PHASE_COUNT,
    matchStatus: MATCH_STATUS_ACTIVE,
    matchEndTick: 0,
    matchDurationTicks: MATCH_CONFIG.durationTicks,
    nextWaveTick: getNextWavePhaseStartTick(0),
    nextBurstTick: hasBurst ? (WAVE_SPAWN_BURSTS[0]?.triggerTick ?? 0) : 0,
    nextBurstIndex: hasBurst ? 0 : -1,
    totalSpawned: 0,
    totalKilled: 0,
    buildingsBuilt: 0,
    buildingsDestroyed: 0,
    wallsBuilt: 0,
    wallsDestroyed: 0,
    peakIncomePerSec: config.passiveIncomePerSec,
    coreDamageTaken: 0,
    pylonsLost: 0,
  };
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
  /** Compact flat pairs [px0, py0, ...] of active Spawn Portals (always present). */
  readonly portalCoords: Int32Array;
  /** Per-portal cardinal front bitmask (N=1, E=2, S=4, W=8), matching portalCoords order. */
  readonly portalFrontMask?: Uint8Array;
  /** Optional structural-only portal-to-Core flow paths preserved across damage deltas. */
  readonly portalPaths?: Int32Array | null;
  readonly coreHp: number;
  readonly coreMaxHp: number;
}

/**
 * Coalesce consecutive worker world deltas that arrive before the next RAF render
 * so static `tiles`, structural `portalPaths`, and `hasStructuralChange` never drop.
 */
export function coalesceWorldDelta(
  prev: SwarmWorldDelta | null,
  next: SwarmWorldDelta,
): SwarmWorldDelta {
  if (prev === null) {
    return next;
  }
  const sameTerrain =
    prev.width === next.width &&
    prev.height === next.height &&
    prev.terrainVersion === next.terrainVersion;
  if (!sameTerrain) {
    return next;
  }

  const preserveTiles = prev.tiles !== null && next.tiles === null;
  const preservePortalPaths =
    prev.portalPaths !== undefined &&
    prev.portalPaths !== null &&
    (next.portalPaths === undefined || next.portalPaths === null);
  const mergedStructural = prev.hasStructuralChange || next.hasStructuralChange;

  if (
    !preserveTiles &&
    !preservePortalPaths &&
    mergedStructural === next.hasStructuralChange
  ) {
    return next;
  }

  return {
    ...next,
    hasStructuralChange: mergedStructural,
    tiles: preserveTiles ? prev.tiles : next.tiles,
    ...(preservePortalPaths ? { portalPaths: prev.portalPaths } : {}),
  };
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
  unitSpeedQ10: UNIT_DEFS[UNIT_KIND_SWARMER].speedQ10,
  unitMaxHp: UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
  unitAttackDamage: UNIT_DEFS[UNIT_KIND_SWARMER].attackDamage,
  unitAttackCooldownTicks: UNIT_DEFS[UNIT_KIND_SWARMER].attackCooldownTicks,
  steeringKeepQ10: 768,
  separationRadiusQ10: 768,
  separationWeightQ10: 448,
  separationMaxNeighbors: 6,
  unitCollisionRadiusQ10: 256,
  initialSwarmCount: 0,
  waveDirectorEnabled: true,
  mapLayoutId: MAP_LAYOUT_CANYON,
  rulesFlags: RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  playerCount: 1,
} as const;

export const STANDARD_CONFIG: SwarmSimConfig = Object.freeze({
  width: 80,
  height: 80,
  maxUnits: 8192,
  presetId: PRESET_STANDARD,
  ...SHARED_SANDBOX_DEFAULTS,
});

export const LARGE_CONFIG: SwarmSimConfig = Object.freeze({
  width: 128,
  height: 128,
  maxUnits: 8192,
  presetId: PRESET_LARGE,
  ...SHARED_SANDBOX_DEFAULTS,
});

export const STRESS_CONFIG: SwarmSimConfig = Object.freeze({
  width: 192,
  height: 192,
  maxUnits: 16384,
  presetId: PRESET_STRESS,
  ...SHARED_SANDBOX_DEFAULTS,
});

export interface PresetDef {
  readonly id: PresetId;
  readonly label: string;
  readonly title: string;
  readonly config: SwarmSimConfig;
}

export const PRESET_DEFS = {
  [PRESET_STANDARD]: {
    id: PRESET_STANDARD,
    label: '80×80 (8k)',
    title: 'Standard Canyon preset: 80x80 map, 8,192 max units',
    config: STANDARD_CONFIG,
  },
  [PRESET_STRESS]: {
    id: PRESET_STRESS,
    label: '192×192 (16k)',
    title: 'Stress Canyon preset: 192x192 map, 16,384 max units',
    config: STRESS_CONFIG,
  },
  [PRESET_LARGE]: {
    id: PRESET_LARGE,
    label: '128×128 (8k)',
    title: 'Large Canyon preset: 128x128 map, 8,192 max units',
    config: LARGE_CONFIG,
  },
} as const satisfies Record<PresetId, PresetDef>;

export const PRESET_DISPLAY_ORDER = [
  PRESET_STANDARD,
  PRESET_LARGE,
  PRESET_STRESS,
] as const satisfies readonly PresetId[];

const PRESET_DEF_BY_ID: readonly PresetDef[] = [
  PRESET_DEFS[PRESET_STANDARD],
  PRESET_DEFS[PRESET_STRESS],
  PRESET_DEFS[PRESET_LARGE],
];

export function getPresetConfig(presetId: number): SwarmSimConfig {
  return PRESET_DEF_BY_ID[presetId]?.config ?? STANDARD_CONFIG;
}

export interface CompetitiveConfigOptions {
  readonly playerCount?: number;
  readonly mapLayoutId?: MapLayoutId;
}

/**
 * Derive an authoritative competitive/co-op config with debug/cheat opcodes disabled
 * (`rulesFlags = RULE_FLAG_NONE`) and validated `playerCount` (`1..8`).
 */
export function createCompetitiveConfig(
  base: SwarmSimConfig = STANDARD_CONFIG,
  optionsOrPlayerCount?: number | CompetitiveConfigOptions,
): SwarmSimConfig {
  const playerCount =
    typeof optionsOrPlayerCount === 'number'
      ? optionsOrPlayerCount
      : (optionsOrPlayerCount?.playerCount ?? base.playerCount);
  const mapLayoutId =
    typeof optionsOrPlayerCount === 'object' &&
    optionsOrPlayerCount !== null &&
    optionsOrPlayerCount.mapLayoutId !== undefined
      ? optionsOrPlayerCount.mapLayoutId
      : base.mapLayoutId;
  const competitive: SwarmSimConfig = Object.freeze({
    ...base,
    mapLayoutId,
    rulesFlags: RULE_FLAG_NONE,
    playerCount,
  });
  validateSwarmConfig(competitive);
  return competitive;
}

/**
 * Check whether a command opcode (or full command struct) is permitted under `config.rulesFlags`
 * and valid unsigned tick/seq/player-slot bounds (`playerId` in `0..8`).
 */
export function isCommandAllowedInConfig(
  config: SwarmSimConfig,
  commandOrKind: BaseSimCommand | number,
): boolean {
  let kind: number;
  if (typeof commandOrKind === 'number') {
    kind = commandOrKind;
  } else {
    if (
      !Number.isInteger(commandOrKind.playerId) ||
      commandOrKind.playerId < SYSTEM_PLAYER_ID ||
      commandOrKind.playerId > MAX_PLAYER_COUNT
    ) {
      return false;
    }
    if (
      !Number.isInteger(commandOrKind.tick) ||
      commandOrKind.tick < 0 ||
      commandOrKind.tick > 0xffffffff ||
      !Number.isInteger(commandOrKind.seq) ||
      commandOrKind.seq < 0 ||
      commandOrKind.seq > 0xffffffff
    ) {
      return false;
    }
    kind = commandOrKind.kind;
  }

  switch (kind) {
    case CMD_PLACE_BUILDING:
    case CMD_REMOVE_BUILDING:
      return true;
    case CMD_SPAWN_SWARM:
    case CMD_CLEAR_UNITS:
      return (config.rulesFlags & RULE_FLAG_ALLOW_DEBUG_COMMANDS) !== 0;
    default:
      return false;
  }
}

function assertIntInRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

export function validateSwarmConfig(config: SwarmSimConfig): void {
  assertIntInRange(
    config.width,
    SIM_TUNING.minMapDimension,
    SIM_TUNING.maxMapDimension,
    'map width',
  );
  assertIntInRange(
    config.height,
    SIM_TUNING.minMapDimension,
    SIM_TUNING.maxMapDimension,
    'map height',
  );
  assertIntInRange(config.maxUnits, 1, SIM_TUNING.maxAllowedUnits, 'maxUnits');
  assertIntInRange(config.presetId, -0x80000000, 0x7fffffff, 'presetId');
  if (
    !Number.isInteger(config.coreHalfExtent) ||
    config.coreHalfExtent < 0 ||
    config.coreHalfExtent * 2 + SIM_TUNING.coreBoundaryPadding >=
      Math.min(config.width, config.height)
  ) {
    throw new RangeError(`Invalid coreHalfExtent: ${config.coreHalfExtent}`);
  }
  assertIntInRange(config.startingCredits, 0, 0x7fffffff, 'startingCredits');
  assertIntInRange(config.wallBuildCost, 0, 0x7fffffff, 'wallBuildCost');
  assertIntInRange(config.wallRefundCredits, 0, 0x7fffffff, 'wallRefundCredits');
  assertIntInRange(config.wallMaxHp, 1, 0xffff, 'wallMaxHp');
  assertIntInRange(config.coreMaxHp, 1, 0x7fffffff, 'coreMaxHp');
  assertIntInRange(config.passiveIncomePerSec, 0, 0x7fffffff, 'passiveIncomePerSec');
  assertIntInRange(config.unitSpeedQ10, 1, 0x7fffffff, 'unitSpeedQ10');
  assertIntInRange(config.unitMaxHp, 1, 0xffff, 'unitMaxHp');
  assertIntInRange(config.unitAttackDamage, 0, 0x7fffffff, 'unitAttackDamage');
  assertIntInRange(
    config.unitAttackCooldownTicks,
    0,
    0xff,
    'unitAttackCooldownTicks',
  );
  assertIntInRange(config.steeringKeepQ10, 0, Q10_SCALE, 'steeringKeepQ10');
  assertIntInRange(config.separationRadiusQ10, 0, 0x7fffffff, 'separationRadiusQ10');
  assertIntInRange(config.separationWeightQ10, 0, 0x7fffffff, 'separationWeightQ10');
  assertIntInRange(
    config.separationMaxNeighbors,
    0,
    0x7fffffff,
    'separationMaxNeighbors',
  );
  assertIntInRange(
    config.unitCollisionRadiusQ10,
    0,
    (Q10_SCALE >> 1) - 1,
    'unitCollisionRadiusQ10',
  );
  assertIntInRange(config.initialSwarmCount, 0, 0x7fffffff, 'initialSwarmCount');
  if (typeof config.waveDirectorEnabled !== 'boolean') {
    throw new RangeError(
      `Invalid waveDirectorEnabled: ${String(config.waveDirectorEnabled)}`,
    );
  }
  if (
    config.mapLayoutId !== MAP_LAYOUT_CANYON &&
    config.mapLayoutId !== MAP_LAYOUT_OPEN
  ) {
    throw new RangeError(`Invalid mapLayoutId: ${String(config.mapLayoutId)}`);
  }
  if (
    !Number.isInteger(config.rulesFlags) ||
    config.rulesFlags < 0 ||
    config.rulesFlags > 0xffffffff ||
    (config.rulesFlags & ~KNOWN_RULE_FLAGS_MASK) !== 0
  ) {
    throw new RangeError(`Invalid rulesFlags: ${config.rulesFlags}`);
  }
  assertIntInRange(
    config.playerCount,
    MIN_PLAYER_COUNT,
    MAX_PLAYER_COUNT,
    'playerCount',
  );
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
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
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
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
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
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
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
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
    kind: CMD_CLEAR_UNITS,
    tileX: -1,
    tileY: -1,
    arg0: 0,
    arg1: 0,
  };
}
