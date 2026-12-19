import { mulQ10 } from '../../engine/sim/fixed.ts';
import {
  COST_BUILDING,
  COST_OPEN,
  COST_WALL,
} from '../../engine/sim/flowField.ts';
import { Q10_SCALE, SIM_TICK_HZ } from '../../engine/sim/types.ts';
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

export const FX_KIND_PULSE = 0 as const;
export const FX_KIND_GATLING = 1 as const;
export const FX_KIND_MORTAR = 2 as const;
export const FX_KIND_LASER = 3 as const;
export const FX_KIND_ARC = 4 as const;

export type FxKindId =
  | typeof FX_KIND_PULSE
  | typeof FX_KIND_GATLING
  | typeof FX_KIND_MORTAR
  | typeof FX_KIND_LASER
  | typeof FX_KIND_ARC;

export const FX_KIND_IDS = [
  FX_KIND_PULSE,
  FX_KIND_GATLING,
  FX_KIND_MORTAR,
  FX_KIND_LASER,
  FX_KIND_ARC,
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
    isTurret: false,
    relayRangeTiles: 0,
    capacitorTicks: 60,
    incomePerSec: 6,
  },
  [BUILDING_TURRET_PULSE]: {
    id: BUILDING_TURRET_PULSE,
    category: 'turret',
    key: 'turret_pulse',
    label: 'Pulse',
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
    buildCost: 65,
    refundCredits: 32,
    maxHp: 130,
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
    buildCost: 95,
    refundCredits: 47,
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
    capacitorTicks: 120,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_LASER]: {
    id: BUILDING_TURRET_LASER,
    category: 'turret',
    key: 'turret_laser',
    label: 'Laser',
    hotkey: '7',
    buildCost: 110,
    refundCredits: 55,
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
    capacitorTicks: 100,
    incomePerSec: 0,
  },
  [BUILDING_TURRET_ARC]: {
    id: BUILDING_TURRET_ARC,
    category: 'turret',
    key: 'turret_arc',
    label: 'Arc',
    hotkey: '8',
    buildCost: 80,
    refundCredits: 40,
    maxHp: 130,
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
    damage: 18,
    armorPierce: 2,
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
    damage: 9,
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
    fireIntervalTicks: 30,
    damage: 34,
    armorPierce: 4,
    splashRadiusQ10: 2304,
    splashMaxTargets: 16,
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
    fireIntervalTicks: 16,
    damage: 56,
    armorPierce: 16,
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
    fireIntervalTicks: 14,
    damage: 10,
    armorPierce: 2,
    splashRadiusQ10: 0,
    splashMaxTargets: 1,
    chainCount: 3,
    chainRadiusQ10: 3072,
    slowDurationTicks: 50,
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
    maxHp: 40,
    armor: 0,
    speedQ10: 154,
    attackDamage: 12,
    wallDamageScaleQ10: Q10_SCALE,
    pylonDamageScaleQ10: Q10_SCALE,
    attackCooldownTicks: 10,
    killBountyCredits: 2,
    targetsPylons: false,
  },
  [UNIT_KIND_BREAKER]: {
    id: UNIT_KIND_BREAKER,
    key: 'breaker',
    label: 'Armored Breaker',
    maxHp: 160,
    armor: 10,
    speedQ10: 102,
    attackDamage: 20,
    wallDamageScaleQ10: 2560,
    pylonDamageScaleQ10: Q10_SCALE,
    attackCooldownTicks: 14,
    killBountyCredits: 8,
    targetsPylons: false,
  },
  [UNIT_KIND_RUNNER]: {
    id: UNIT_KIND_RUNNER,
    key: 'runner',
    label: 'Pylon Runner',
    maxHp: 32,
    armor: 0,
    speedQ10: 246,
    attackDamage: 10,
    wallDamageScaleQ10: 768,
    pylonDamageScaleQ10: 2560,
    attackCooldownTicks: 8,
    killBountyCredits: 4,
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
 *   0:00-0:45 Calm            -> build economy, relay pylons, and opening defenses
 *   0:45-2:15 Scout           -> escalating perimeter probes across rotating fronts
 *   2:15-3:45 Armored         -> heavy Armored Wall-Breakers pushing perimeter choke points
 *   3:45-4:30 Two-Front Probe -> dual opposite-front Runner + Swarmer strikes testing relays
 *   4:30-5:00 Climax          -> all-front mega-swarm surge to the 5:00 victory line
 */
export const WAVE_PHASE_DEFS = [
  {
    id: 1,
    key: 'calm',
    label: 'Calm',
    summary: 'Build Extractors, Relay Pylons, and opening defenses.',
    startTick: 0,
    endTick: 900,
    bursts: [],
  },
  {
    id: 2,
    key: 'scout',
    label: 'Scout',
    summary: 'Swarmers and fast Runners probing rotating perimeter edges.',
    startTick: 900,
    endTick: 2700,
    bursts: [
      {
        phaseId: 2,
        triggerTick: 900,
        front: SPAWN_FRONT_NORTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 36 },
          { unitKind: UNIT_KIND_RUNNER, count: 6 },
        ],
      },
      {
        phaseId: 2,
        triggerTick: 1350,
        front: SPAWN_FRONT_EAST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 48 },
          { unitKind: UNIT_KIND_RUNNER, count: 10 },
        ],
      },
      {
        phaseId: 2,
        triggerTick: 1800,
        front: SPAWN_FRONT_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 64 },
          { unitKind: UNIT_KIND_BREAKER, count: 6 },
          { unitKind: UNIT_KIND_RUNNER, count: 12 },
        ],
      },
      {
        phaseId: 2,
        triggerTick: 2250,
        front: SPAWN_FRONT_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 80 },
          { unitKind: UNIT_KIND_BREAKER, count: 10 },
          { unitKind: UNIT_KIND_RUNNER, count: 16 },
        ],
      },
    ],
  },
  {
    id: 3,
    key: 'armored',
    label: 'Armored',
    summary: 'Armored Wall-Breakers pushing perimeter fortifications.',
    startTick: 2700,
    endTick: 4500,
    bursts: [
      {
        phaseId: 3,
        triggerTick: 2700,
        front: SPAWN_FRONT_NORTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 70 },
          { unitKind: UNIT_KIND_BREAKER, count: 24 },
          { unitKind: UNIT_KIND_RUNNER, count: 12 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 3150,
        front: SPAWN_FRONT_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 90 },
          { unitKind: UNIT_KIND_BREAKER, count: 32 },
          { unitKind: UNIT_KIND_RUNNER, count: 16 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 3600,
        front: SPAWN_FRONT_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 110 },
          { unitKind: UNIT_KIND_BREAKER, count: 40 },
          { unitKind: UNIT_KIND_RUNNER, count: 20 },
        ],
      },
      {
        phaseId: 3,
        triggerTick: 4050,
        front: SPAWN_FRONT_EAST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 120 },
          { unitKind: UNIT_KIND_BREAKER, count: 48 },
          { unitKind: UNIT_KIND_RUNNER, count: 24 },
        ],
      },
    ],
  },
  {
    id: 4,
    key: 'probe',
    label: 'Two-Front Probe',
    summary: 'Simultaneous dual-front Runner and Swarmer strikes targeting relays.',
    startTick: 4500,
    endTick: 5400,
    bursts: [
      {
        phaseId: 4,
        triggerTick: 4500,
        front: SPAWN_FRONT_EAST_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 140 },
          { unitKind: UNIT_KIND_BREAKER, count: 24 },
          { unitKind: UNIT_KIND_RUNNER, count: 60 },
        ],
      },
      {
        phaseId: 4,
        triggerTick: 4800,
        front: SPAWN_FRONT_NORTH_SOUTH,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 160 },
          { unitKind: UNIT_KIND_BREAKER, count: 30 },
          { unitKind: UNIT_KIND_RUNNER, count: 72 },
        ],
      },
      {
        phaseId: 4,
        triggerTick: 5100,
        front: SPAWN_FRONT_EAST_WEST,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 180 },
          { unitKind: UNIT_KIND_BREAKER, count: 36 },
          { unitKind: UNIT_KIND_RUNNER, count: 80 },
        ],
      },
    ],
  },
  {
    id: 5,
    key: 'climax',
    label: 'Climax',
    summary: 'All-front mega-swarm surge — hold the Core until 5:00.',
    startTick: 5400,
    endTick: MATCH_CONFIG.durationTicks,
    bursts: [
      {
        phaseId: 5,
        triggerTick: 5400,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 320 },
          { unitKind: UNIT_KIND_BREAKER, count: 64 },
          { unitKind: UNIT_KIND_RUNNER, count: 96 },
        ],
      },
      {
        phaseId: 5,
        triggerTick: 5600,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 420 },
          { unitKind: UNIT_KIND_BREAKER, count: 80 },
          { unitKind: UNIT_KIND_RUNNER, count: 110 },
        ],
      },
      {
        phaseId: 5,
        triggerTick: 5800,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 560 },
          { unitKind: UNIT_KIND_BREAKER, count: 100 },
          { unitKind: UNIT_KIND_RUNNER, count: 140 },
        ],
      },
      {
        phaseId: 5,
        triggerTick: 5920,
        front: SPAWN_FRONT_ALL,
        groups: [
          { unitKind: UNIT_KIND_SWARMER, count: 360 },
          { unitKind: UNIT_KIND_BREAKER, count: 60 },
          { unitKind: UNIT_KIND_RUNNER, count: 80 },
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
    config.steeringKeepQ10 > Q10_SCALE
  ) {
    throw new RangeError(`Invalid steeringKeepQ10: ${config.steeringKeepQ10}`);
  }
  if (!Number.isInteger(config.unitSpeedQ10) || config.unitSpeedQ10 <= 0) {
    throw new RangeError(`Invalid unitSpeedQ10: ${config.unitSpeedQ10}`);
  }
  if (!Number.isInteger(config.initialSwarmCount) || config.initialSwarmCount < 0) {
    throw new RangeError(`Invalid initialSwarmCount: ${config.initialSwarmCount}`);
  }
  if (typeof config.waveDirectorEnabled !== 'boolean') {
    throw new RangeError(`Invalid waveDirectorEnabled: ${String(config.waveDirectorEnabled)}`);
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
