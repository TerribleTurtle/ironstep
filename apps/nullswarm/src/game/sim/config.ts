import {
  Q10_SCALE,
  Q10_SHIFT,
  clampInt,
  tickHzToMs,
  validateTickHz,
} from '@terribleturtles/ironstep/sim';
import type { BaseSimCommand, BaseSimConfig } from '@terribleturtles/ironstep/sim';

export const SIM_VERSION = '0.2.0' as const;
export const SIM_TICK_HZ = 30 as const;
export const SIM_TICK_MS = tickHzToMs(SIM_TICK_HZ);

export const ARENA_WIDTH = 64 as const;
export const ARENA_HEIGHT = 64 as const;
/** Local 64x64 sliding SpatialGrid window ceiling in Q10. */
export const ARENA_MAX_COORD_Q10 = (ARENA_WIDTH << Q10_SHIFT) - 1;
export const ARENA_MARGIN_Q10 = Q10_SCALE;

/** Stage layout modes (`0 = Random` resolved deterministically from run seed into `1..3`). */
export const STAGE_LAYOUT_RANDOM = 0 as const;
export const STAGE_LAYOUT_CORRIDOR_H = 1 as const;
export const STAGE_LAYOUT_CORRIDOR_V = 2 as const;
export const STAGE_LAYOUT_OPEN_FIELD = 3 as const;
export const STAGE_LAYOUT_COUNT = 4 as const;

export type StageLayoutId =
  | typeof STAGE_LAYOUT_RANDOM
  | typeof STAGE_LAYOUT_CORRIDOR_H
  | typeof STAGE_LAYOUT_CORRIDOR_V
  | typeof STAGE_LAYOUT_OPEN_FIELD;

export type ResolvedStageLayoutId =
  | typeof STAGE_LAYOUT_CORRIDOR_H
  | typeof STAGE_LAYOUT_CORRIDOR_V
  | typeof STAGE_LAYOUT_OPEN_FIELD;

export const STAGE_LAYOUT_LABELS: Readonly<Record<StageLayoutId, string>> = {
  [STAGE_LAYOUT_RANDOM]: 'Random',
  [STAGE_LAYOUT_CORRIDOR_H]: 'Horizontal Corridor',
  [STAGE_LAYOUT_CORRIDOR_V]: 'Vertical Shaft',
  [STAGE_LAYOUT_OPEN_FIELD]: 'Open Field',
} as const;

/** Corridor/shaft navigable half-width (`22` tiles total span between solid walls). */
export const CORRIDOR_HALF_SPAN_TILES = 11 as const;
export const CORRIDOR_HALF_SPAN_Q10 = CORRIDOR_HALF_SPAN_TILES * Q10_SCALE;
export const STAGE_CHUNK_TILES = 16 as const;
export const STAGE_PILLAR_HALF_Q10 = 1280 as const;
/** Effectively infinite scrolling world extent (`+/- 4,096` tiles, Int32-safe everywhere). */
export const WORLD_HALF_EXTENT_TILES = 4096 as const;
export const WORLD_MIN_COORD_Q10 = -WORLD_HALF_EXTENT_TILES * Q10_SCALE;
export const WORLD_MAX_COORD_Q10 = WORLD_HALF_EXTENT_TILES * Q10_SCALE;
/** Enemies further than `34` tiles from the squad relocate ahead off-screen (keeps `64x64` grid & `Int16` restore offsets exact). */
export const ENEMY_RELOCATE_RADIUS_Q10 = 34 * Q10_SCALE;

export const SYSTEM_PLAYER_ID = 0 as const;
export const MIN_PLAYER_COUNT = 1 as const;
export const MAX_PLAYER_COUNT = 4 as const;

export const DEFAULT_MAX_ENEMIES = 2048 as const;
export const DEFAULT_MAX_PROJECTILES = 1024 as const;
export const DEFAULT_MAX_PICKUPS = 512 as const;
export const DEFAULT_STARTING_HP = 100 as const;
export const DEFAULT_STARTING_REBOOT_CHARGES = 2 as const;
export const MAX_REBOOT_CHARGES = 9 as const;

export const RULE_FLAG_NONE = 0 as const;
export const RULE_FLAG_KNOWN_MASK = 0 as const;

/** Hard Int32-safe ceiling (`<= 1_000_000_000`) for all endless-scaled stats. */
export const MAX_ENDLESS_STAT = 1_000_000_000 as const;

/** 5:00 starter run length at 30 Hz (`9,000` ticks). */
export const STARTER_RUN_TICKS = 9_000 as const;
/** Mid-run Mini-Boss spawn time at 30 Hz (`2:30` = `4,500` ticks, Surge 5). */
export const MINI_BOSS_SPAWN_TICKS = 4_500 as const;
/** Climax Kernel Warden spawn time at 30 Hz (`4:30` = `8,100` ticks, Surge 9). */
export const CLIMAX_BOSS_SPAWN_TICKS = 8_100 as const;
/** Repeating Endless Kernel Warden cadence (`3:00` = `5,400` ticks). */
export const ENDLESS_BOSS_INTERVAL_TICKS = 5_400 as const;
/** Surge cadence at 30 Hz (`30 s` = `900` ticks). */
export const SURGE_INTERVAL_TICKS = 900 as const;

/** Smart System Rollback ring parameters. */
export const RESTORE_ROLLING_INTERVAL_TICKS = 120 as const;
export const RESTORE_ROLLING_SLOT_COUNT = 3 as const;
export const RESTORE_PIN_SLOT_INDEX = 3 as const;
export const RESTORE_TOTAL_SLOT_COUNT = 4 as const;
export const RESTORE_TARGET_MIN_AGE_TICKS = 120 as const;
export const RESTORE_TARGET_MAX_AGE_TICKS = 240 as const;
/** 1.5 s post-rollback Reboot Shield invulnerability (`45` ticks at 30 Hz). */
export const REBOOT_SHIELD_TICKS = 45 as const;
export const REBOOT_EMP_RADIUS_Q10 = 10 * Q10_SCALE;
export const REBOOT_EMP_PUSH_Q10 = 6 * Q10_SCALE;

/** 1-byte `inputByte` bit layout (`bits 0..3` held movement, `bits 4..7` one-shot edges). */
export const INPUT_UP = 0x01 as const;
export const INPUT_DOWN = 0x02 as const;
export const INPUT_LEFT = 0x04 as const;
export const INPUT_RIGHT = 0x08 as const;
export const INPUT_MOVE_MASK = 0x0f as const;

export const ACTION_DASH = 0x10 as const;
export const ACTION_DRAFT_MASK = 0x60 as const;
export const ACTION_DRAFT_SHIFT = 5 as const;
export const ACTION_SYSTEM_REBOOT = 0x80 as const;
export const INPUT_EDGE_MASK = 0xf0 as const;

/** Canonical diagonal normalization constant in Q10 (`floor(1024 / sqrt(2)) = 724`). */
export const DIAG_NORM_Q10 = 724 as const;

export const CMD_INPUT_DELTA = 1 as const;
export const CMD_LAG_SHIELD = 2 as const;

/** Bounded deterministic Lag-Shield protection (`5 s` = `150` ticks at 30 Hz) & per-slot anti-abuse cooldown (`30 s` = `900` ticks). */
export const LAG_SHIELD_DURATION_TICKS = 150 as const;
export const LAG_SHIELD_COOLDOWN_TICKS = 900 as const;

export const MATCH_STATUS_ACTIVE = 0 as const;
export const MATCH_STATUS_VICTORY = 1 as const;
export const MATCH_STATUS_DEFEAT = 2 as const;

export type MatchStatus =
  | typeof MATCH_STATUS_ACTIVE
  | typeof MATCH_STATUS_VICTORY
  | typeof MATCH_STATUS_DEFEAT;

export const NULLSWARM_DIGEST_SLOT_LABELS = [
  'players',
  'enemies',
  'projectiles',
  'restore',
  'meta',
] as const;

export type NullSwarmDigestSlotLabel =
  (typeof NULLSWARM_DIGEST_SLOT_LABELS)[number];

/** Isolated `deriveSeed` domain tag (`'DRAF'`) for upgrade drafts. */
export const DOMAIN_DRAFT = 0x44524146 as const;
/** Isolated `deriveSeed` domain tag (`'STAG'`) for stage layout & chunk pillar generation. */
export const DOMAIN_STAGE = 0x53544147 as const;

/** Compact render frame entity types (packed into low 4 bits of `kindAndFlags`). */
export const RENDER_ENTITY_RUNNER = 0 as const;
export const RENDER_ENTITY_ENEMY_MITE = 1 as const;
export const RENDER_ENTITY_ENEMY = 1 as const;
export const RENDER_ENTITY_PROJECTILE_PULSE = 2 as const;
export const RENDER_ENTITY_PROJECTILE = 2 as const;
export const RENDER_ENTITY_PICKUP = 3 as const;
export const RENDER_ENTITY_ORBIT_BLADE = 4 as const;

export const RENDER_ENTITY_TYPE_MASK = 0x0f as const;
export const RENDER_ENTITY_SLOT_SHIFT = 4 as const;
export const RENDER_ENTITY_SLOT_MASK = 0x0f as const;

export const RENDER_FLAG_DASHING = 1 << 8;
export const RENDER_FLAG_REBOOT_SHIELD = 1 << 9;
export const RENDER_FLAG_INVULN = 1 << 10;
export const RENDER_FLAG_DEAD = 1 << 11;
export const RENDER_FLAG_SLOWED = 1 << 12;
export const RENDER_FLAG_TELEGRAPH = 1 << 13;
export const RENDER_FLAG_HIT_FLASH = 1 << 14;
export const RENDER_FLAG_ELITE = 1 << 15;
export const RENDER_FLAG_LAG_SHIELD = 1 << 16;

/** Compact FX event kinds (`FX_STRIDE_I32 = 6`). */
export const FX_KIND_HIT = 1 as const;
export const FX_KIND_KILL = 2 as const;
export const FX_KIND_DASH = 3 as const;
export const FX_KIND_REBOOT_EMP = 4 as const;
export const FX_KIND_ARC = 5 as const;
export const FX_KIND_BEAM = 6 as const;
export const FX_KIND_BOMB_BLAST = 7 as const;
export const FX_KIND_BOSS_TELEGRAPH = 8 as const;
export const FX_KIND_BOSS_SLAM = 9 as const;
export const FX_KIND_LEVEL_UP = 10 as const;
export const FX_KIND_RUNNER_HIT = 11 as const;
export const FX_KIND_PICKUP = 12 as const;
export const FX_KIND_PULSE_FIRE = 13 as const;
export const FX_KIND_BOSS_SPAWN = 14 as const;
export const FX_KIND_CRATE_OPEN = 15 as const;

export const FX_KIND_IDS = [
  FX_KIND_HIT,
  FX_KIND_KILL,
  FX_KIND_DASH,
  FX_KIND_REBOOT_EMP,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_BOSS_SLAM,
  FX_KIND_LEVEL_UP,
  FX_KIND_RUNNER_HIT,
  FX_KIND_PICKUP,
  FX_KIND_PULSE_FIRE,
  FX_KIND_BOSS_SPAWN,
  FX_KIND_CRATE_OPEN,
] as const;

export type FxKindId = (typeof FX_KIND_IDS)[number];

export const MAX_TICK_FX_EVENTS = 96 as const;
/** Headroom slots strictly reserved for critical FX so swarm floods never starve alerts. */
export const FX_CRITICAL_RESERVED_SLOTS = 16 as const;

export function isCriticalFxKind(kind: number): boolean {
  return (
    kind === FX_KIND_REBOOT_EMP ||
    kind === FX_KIND_BOSS_TELEGRAPH ||
    kind === FX_KIND_BOSS_SLAM ||
    kind === FX_KIND_BOSS_SPAWN ||
    kind === FX_KIND_LEVEL_UP ||
    kind === FX_KIND_RUNNER_HIT ||
    kind === FX_KIND_CRATE_OPEN
  );
}

/** Cyber Weapon IDs (6 data-driven cyber weapons). */
export const WEAPON_PULSE_SHARD = 0 as const;
export const WEAPON_ARC_CONDUIT = 1 as const;
export const WEAPON_ORBITING_BLADES = 2 as const;
export const WEAPON_NULL_BEAM = 3 as const;
export const WEAPON_LOGIC_BOMB = 4 as const;
export const WEAPON_NANO_SEEKER = 5 as const;
export const WEAPON_COUNT = 6 as const;
export const WEAPON_MAX_LEVEL = 6 as const;
export const MAX_ORBIT_BLADES = 6 as const;

export type WeaponId =
  | typeof WEAPON_PULSE_SHARD
  | typeof WEAPON_ARC_CONDUIT
  | typeof WEAPON_ORBITING_BLADES
  | typeof WEAPON_NULL_BEAM
  | typeof WEAPON_LOGIC_BOMB
  | typeof WEAPON_NANO_SEEKER;

/** Cyber Passive Mod IDs (4 stackable passives). */
export const PASSIVE_OVERCLOCK_SPEED = 0 as const;
export const PASSIVE_KERNEL_ARMOR = 1 as const;
export const PASSIVE_MAGNET_COIL = 2 as const;
export const PASSIVE_COOLDOWN_TRIM = 3 as const;
export const PASSIVE_COUNT = 4 as const;

export type PassiveId =
  | typeof PASSIVE_OVERCLOCK_SPEED
  | typeof PASSIVE_KERNEL_ARMOR
  | typeof PASSIVE_MAGNET_COIL
  | typeof PASSIVE_COOLDOWN_TRIM;

export const DRAFT_CARD_COUNT = WEAPON_COUNT + PASSIVE_COUNT;
export const DRAFT_CHOICES_PER_LEVEL = 3 as const;
export const DRAFT_HISTORY_CAPACITY = 128 as const;

/** Enemy Archetypes (4 archetypes + Kernel Warden boss). */
export const ENEMY_KIND_NULL_MITE = 0 as const;
export const ENEMY_KIND_FIREWALL_HULK = 1 as const;
export const ENEMY_KIND_GLITCH_DASHER = 2 as const;
export const ENEMY_KIND_LEECH_DRONE = 3 as const;
export const ENEMY_KIND_KERNEL_WARDEN = 4 as const;
export const ENEMY_KIND_COUNT = 5 as const;

/** Live enemy flags (not stored in SystemRestoreSlot to keep ring < 96 KB). */
export const ENEMY_FLAG_NONE = 0 as const;
export const ENEMY_FLAG_REVERTED = 1 << 0;
export const ENEMY_FLAG_ELITE = 1 << 1;

/** Enemy behavior states (`enemyState` byte). */
export const ENEMY_AI_CHASE = 0 as const;
export const ENEMY_AI_TELEGRAPH = 1 as const;
export const ENEMY_AI_LUNGE = 2 as const;

/** Projectile kinds (`projKind` byte). */
export const PROJ_KIND_PULSE_SHARD = 0 as const;
export const PROJ_KIND_LOGIC_BOMB = 1 as const;
export const PROJ_KIND_NANO_SEEKER = 2 as const;
export const PROJ_KIND_ENEMY_BOLT = 3 as const;
export const PROJ_KIND_COUNT = 4 as const;

/** Pickup kinds (`pickupKind` byte). */
export const PICKUP_KIND_DATA_SHARD = 0 as const;
export const PICKUP_KIND_REBOOT_CELL = 1 as const;
export const PICKUP_KIND_MED_PATCH = 2 as const;
export const PICKUP_KIND_SUPPLY_CRATE = 3 as const;
export const PICKUP_KIND_COUNT = 4 as const;

export interface RunnerTuning {
  readonly speedQ10PerTick: number;
  readonly accelLerpQ10: number;
  readonly decelLerpQ10: number;
  readonly velSnapStopQ10: number;
  readonly dashSpeedQ10PerTick: number;
  readonly dashDurationTicks: number;
  readonly dashCooldownTicks: number;
  readonly hitInvulnTicks: number;
  readonly collisionRadiusQ10: number;
  readonly baseMagnetRadiusQ10: number;
  readonly maxMagnetRadiusQ10: number;
  readonly pickupCollectRadiusQ10: number;
  readonly pickupPullMinSpeedQ10: number;
  readonly pickupPullMaxSpeedQ10: number;
}

export const RUNNER_TUNING = {
  speedQ10PerTick: 236,
  accelLerpQ10: 460,
  decelLerpQ10: 560,
  velSnapStopQ10: 14,
  dashSpeedQ10PerTick: 660,
  dashDurationTicks: 6,
  dashCooldownTicks: 45,
  hitInvulnTicks: 24,
  collisionRadiusQ10: 420,
  baseMagnetRadiusQ10: 6 * Q10_SCALE,
  maxMagnetRadiusQ10: 24 * Q10_SCALE,
  pickupCollectRadiusQ10: 880,
  pickupPullMinSpeedQ10: 360,
  pickupPullMaxSpeedQ10: 560,
} as const satisfies RunnerTuning;

export interface PulseShardTuning {
  readonly baseCooldownTicks: number;
  readonly minCooldownTicks: number;
  readonly baseDamage: number;
  readonly damagePerUpgrade: number;
  readonly rangeQ10: number;
  readonly speedQ10PerTick: number;
  readonly ttlTicks: number;
  readonly hitRadiusQ10: number;
}

export const PULSE_SHARD_TUNING = {
  baseCooldownTicks: 11,
  minCooldownTicks: 4,
  baseDamage: 30,
  damagePerUpgrade: 14,
  rangeQ10: 16 * Q10_SCALE,
  speedQ10PerTick: 780,
  ttlTicks: 32,
  hitRadiusQ10: 620,
  knockbackQ10: 680,
} as const;

export interface ArcConduitTuning {
  readonly baseCooldownTicks: number;
  readonly minCooldownTicks: number;
  readonly baseDamage: number;
  readonly damagePerLevel: number;
  readonly rangeQ10: number;
  readonly chainRadiusQ10: number;
  readonly baseChains: number;
  readonly maxChains: number;
  readonly baseSlowTicks: number;
  readonly slowTicksPerLevel: number;
  readonly slowSpeedFactorQ10: number;
}

export const ARC_CONDUIT_TUNING = {
  baseCooldownTicks: 34,
  minCooldownTicks: 12,
  baseDamage: 22,
  damagePerLevel: 9,
  rangeQ10: 13 * Q10_SCALE,
  chainRadiusQ10: 8 * Q10_SCALE,
  baseChains: 3,
  maxChains: 9,
  baseSlowTicks: 60,
  slowTicksPerLevel: 12,
  slowSpeedFactorQ10: 560, // ~55% speed while slowed
} as const satisfies ArcConduitTuning;

export interface OrbitingBladesTuning {
  readonly baseDamage: number;
  readonly damagePerLevel: number;
  readonly baseRadiusQ10: number;
  readonly radiusPerLevelQ10: number;
  readonly baseAngularStep: number;
  readonly hitRadiusQ10: number;
  readonly hitCooldownTicks: number;
}

export const ORBITING_BLADES_TUNING = {
  baseDamage: 18,
  damagePerLevel: 7,
  baseRadiusQ10: 3200,
  radiusPerLevelQ10: 192,
  baseAngularStep: 5,
  hitRadiusQ10: 720,
  hitCooldownTicks: 6,
} as const satisfies OrbitingBladesTuning;

export interface NullBeamTuning {
  readonly baseCooldownTicks: number;
  readonly minCooldownTicks: number;
  readonly baseDamage: number;
  readonly damagePerLevel: number;
  readonly rangeQ10: number;
  readonly lengthQ10: number;
  readonly baseHalfWidthQ10: number;
  readonly halfWidthPerLevelQ10: number;
}

export const NULL_BEAM_TUNING = {
  baseCooldownTicks: 54,
  minCooldownTicks: 22,
  baseDamage: 48,
  damagePerLevel: 18,
  rangeQ10: 18 * Q10_SCALE,
  lengthQ10: 20 * Q10_SCALE,
  baseHalfWidthQ10: 760,
  halfWidthPerLevelQ10: 64,
} as const satisfies NullBeamTuning;

export interface LogicBombTuning {
  readonly baseCooldownTicks: number;
  readonly minCooldownTicks: number;
  readonly baseDamage: number;
  readonly damagePerLevel: number;
  readonly rangeQ10: number;
  readonly lobSpeedQ10: number;
  readonly lobTicks: number;
  readonly fuseTicks: number;
  readonly triggerRadiusQ10: number;
  readonly baseBlastRadiusQ10: number;
  readonly blastRadiusPerLevelQ10: number;
}

export const LOGIC_BOMB_TUNING = {
  baseCooldownTicks: 66,
  minCooldownTicks: 26,
  baseDamage: 62,
  damagePerLevel: 24,
  rangeQ10: 14 * Q10_SCALE,
  lobSpeedQ10: 360,
  lobTicks: 10,
  fuseTicks: 42,
  triggerRadiusQ10: 1400,
  baseBlastRadiusQ10: 3600,
  blastRadiusPerLevelQ10: 320,
} as const satisfies LogicBombTuning;

export interface NanoSeekerTuning {
  readonly baseCooldownTicks: number;
  readonly minCooldownTicks: number;
  readonly baseDamage: number;
  readonly damagePerLevel: number;
  readonly acquireRangeQ10: number;
  readonly speedQ10PerTick: number;
  readonly steerLerpQ10: number;
  readonly ttlTicks: number;
  readonly hitRadiusQ10: number;
}

export const NANO_SEEKER_TUNING = {
  baseCooldownTicks: 30,
  minCooldownTicks: 12,
  baseDamage: 32,
  damagePerLevel: 12,
  acquireRangeQ10: 14 * Q10_SCALE,
  speedQ10PerTick: 480,
  steerLerpQ10: 280,
  ttlTicks: 90,
  hitRadiusQ10: 620,
} as const satisfies NanoSeekerTuning;

export interface WeaponMetadata {
  readonly id: WeaponId;
  readonly name: string;
  readonly shortName: string;
  readonly summary: string;
  readonly evolutionName: string;
  readonly evolutionPassiveId: PassiveId;
  readonly evolutionSummary: string;
}

export const WEAPON_METADATA = [
  {
    id: WEAPON_PULSE_SHARD,
    name: 'Pulse Shard',
    shortName: 'PULSE',
    summary: 'Rapid auto-aim bolts (+bolts at Lv2/Lv4/Lv6) with knockback',
    evolutionName: 'Hyper Railburst',
    evolutionPassiveId: PASSIVE_COOLDOWN_TRIM,
    evolutionSummary: '5-bolt heavy kinetic fan with massive knockback',
  },
  {
    id: WEAPON_ARC_CONDUIT,
    name: 'Arc Conduit',
    shortName: 'ARC',
    summary: 'Chain-lightning arcs that slow and shock dense packs',
    evolutionName: 'Storm Singularity',
    evolutionPassiveId: PASSIVE_MAGNET_COIL,
    evolutionSummary: '12-chain super lightning with extended shock slow',
  },
  {
    id: WEAPON_ORBITING_BLADES,
    name: 'Orbiting Blades',
    shortName: 'BLADE',
    summary: 'Spinning kinetic ring shoving swarms away from you',
    evolutionName: 'Sawblade Halo',
    evolutionPassiveId: PASSIVE_OVERCLOCK_SPEED,
    evolutionSummary: '6 high-speed heavy knockback saws on a wide ring',
  },
  {
    id: WEAPON_NULL_BEAM,
    name: 'Null Beam',
    shortName: 'BEAM',
    summary: 'Piercing corridor rail fired along your facing direction',
    evolutionName: 'Void Lance',
    evolutionPassiveId: PASSIVE_COOLDOWN_TRIM,
    evolutionSummary: 'Twin forward+rear mega-rail piercing the entire screen',
  },
  {
    id: WEAPON_LOGIC_BOMB,
    name: 'Logic Bomb',
    shortName: 'BOMB',
    summary: 'Proximity blast mine with shockwave knockback',
    evolutionName: 'Cluster Nova',
    evolutionPassiveId: PASSIVE_KERNEL_ARMOR,
    evolutionSummary: 'Twin volatile mega-mines with +50% blast radius',
  },
  {
    id: WEAPON_NANO_SEEKER,
    name: 'Nano Seeker',
    shortName: 'SEEK',
    summary: 'Homing micro-missiles locking nearest threats (+salvo)',
    evolutionName: 'Swarm Barrage',
    evolutionPassiveId: PASSIVE_OVERCLOCK_SPEED,
    evolutionSummary: 'Rapid 5-missile homing volley with swift re-lock',
  },
] as const satisfies readonly WeaponMetadata[];

export interface PassiveMetadata {
  readonly id: PassiveId;
  readonly name: string;
  readonly shortName: string;
  readonly summary: string;
}

export const PASSIVE_METADATA = [
  {
    id: PASSIVE_OVERCLOCK_SPEED,
    name: 'Overclock Servos',
    shortName: 'SPD',
    summary: '+10% runner speed and dash velocity',
  },
  {
    id: PASSIVE_KERNEL_ARMOR,
    name: 'Kernel Armor',
    shortName: 'HP',
    summary: '+25 Max HP and instant +25 repair',
  },
  {
    id: PASSIVE_MAGNET_COIL,
    name: 'Magnet Coil',
    shortName: 'MAG',
    summary: '+2 tile shard magnet range and +10% XP gain',
  },
  {
    id: PASSIVE_COOLDOWN_TRIM,
    name: 'Cooldown Trim',
    shortName: 'CDR',
    summary: '-8% weapon cycle cooldown across all weapons',
  },
] as const satisfies readonly PassiveMetadata[];

export const PASSIVE_TUNING = {
  speedPctPerLevel: 10,
  maxSpeedBonusPct: 100,
  armorHpPerLevel: 25,
  magnetRadiusPerLevelQ10: 2 * Q10_SCALE,
  xpBonusPctPerLevel: 10,
  cooldownTrimPctPerLevel: 8,
  maxCooldownTrimPct: 60,
} as const;

export interface EnemyArchetypeTuning {
  readonly kind: number;
  readonly name: string;
  readonly baseHp: number;
  readonly hpPerSurge: number;
  readonly baseDamage: number;
  readonly damagePerSurge: number;
  readonly speedQ10PerTick: number;
  readonly collisionRadiusQ10: number;
  readonly separationRadiusQ10: number;
  readonly separationWeightQ10: number;
  readonly separationMaxNeighbors: number;
  readonly xpValue: number;
  readonly unlockSurge: number;
  readonly spawnWeight: number;
  readonly empPushResistQ10: number;
}

export const ENEMY_TUNING_BY_KIND = [
  {
    kind: ENEMY_KIND_NULL_MITE,
    name: 'Null Mite',
    baseHp: 18,
    hpPerSurge: 6,
    baseDamage: 8,
    damagePerSurge: 2,
    speedQ10PerTick: 116,
    collisionRadiusQ10: 360,
    separationRadiusQ10: 960,
    separationWeightQ10: 384,
    separationMaxNeighbors: 4,
    xpValue: 12,
    unlockSurge: 0,
    spawnWeight: 55,
    empPushResistQ10: Q10_SCALE,
  },
  {
    kind: ENEMY_KIND_FIREWALL_HULK,
    name: 'Firewall Hulk',
    baseHp: 72,
    hpPerSurge: 22,
    baseDamage: 12,
    damagePerSurge: 2,
    speedQ10PerTick: 70,
    collisionRadiusQ10: 580,
    separationRadiusQ10: 1320,
    separationWeightQ10: 460,
    separationMaxNeighbors: 6,
    xpValue: 34,
    unlockSurge: 2,
    spawnWeight: 18,
    empPushResistQ10: 512,
  },
  {
    kind: ENEMY_KIND_GLITCH_DASHER,
    name: 'Glitch Dasher',
    baseHp: 30,
    hpPerSurge: 9,
    baseDamage: 10,
    damagePerSurge: 2,
    speedQ10PerTick: 128,
    collisionRadiusQ10: 380,
    separationRadiusQ10: 980,
    separationWeightQ10: 340,
    separationMaxNeighbors: 6,
    xpValue: 22,
    unlockSurge: 4,
    spawnWeight: 16,
    empPushResistQ10: 900,
  },
  {
    kind: ENEMY_KIND_LEECH_DRONE,
    name: 'Leech Drone',
    baseHp: 38,
    hpPerSurge: 11,
    baseDamage: 9,
    damagePerSurge: 2,
    speedQ10PerTick: 100,
    collisionRadiusQ10: 420,
    separationRadiusQ10: 1160,
    separationWeightQ10: 420,
    separationMaxNeighbors: 6,
    xpValue: 26,
    unlockSurge: 6,
    spawnWeight: 14,
    empPushResistQ10: 840,
  },
  {
    kind: ENEMY_KIND_KERNEL_WARDEN,
    name: 'Kernel Warden',
    baseHp: 900,
    hpPerSurge: 220,
    baseDamage: 20,
    damagePerSurge: 4,
    speedQ10PerTick: 90,
    collisionRadiusQ10: 960,
    separationRadiusQ10: 1800,
    separationWeightQ10: 256,
    separationMaxNeighbors: 4,
    xpValue: 180,
    unlockSurge: 9,
    spawnWeight: 0,
    empPushResistQ10: 256,
  },
] as const satisfies readonly EnemyArchetypeTuning[];

export const ENEMY_SPECIAL_TUNING = {
  dasherTriggerRangeQ10: 9 * Q10_SCALE,
  dasherWindupTicks: 20,
  dasherLungeTicks: 11,
  dasherLungeSpeedQ10: 360,
  dasherCooldownTicks: 84,
  leechPreferredMinQ10: 7 * Q10_SCALE,
  leechPreferredMaxQ10: 12 * Q10_SCALE,
  leechFireRangeQ10: 15 * Q10_SCALE,
  leechFireCooldownTicks: 72,
  leechBoltSpeedQ10: 360,
  leechBoltTtlTicks: 75,
  leechBoltHitRadiusQ10: 440,
  wardenSlamCooldownTicks: 135,
  wardenSlamWindupTicks: 45,
  wardenSlamRadiusQ10: 7 * Q10_SCALE,
  wardenSlamDamageMultPct: 160,
  wardenRadialBolts: 8,
  wardenBoltSpeedQ10: 320,
  wardenBoltTtlTicks: 90,
  wardenDeathShardCount: 8,
} as const;

export const SPAWN_TUNING = {
  initialSpawnIntervalTicks: 34,
  minSpawnIntervalTicks: 8,
  baseSpawnsPerCycle: 2,
  maxSpawnsPerCycle: 10,
  surgeBurstBaseCount: 8,
  surgeBurstPerWave: 3,
  surgeBurstCap: 36,
  spawnMinRadiusQ10: 14 * Q10_SCALE,
  spawnMaxRadiusQ10: 22 * Q10_SCALE,
  spawnOffscreenHalfW_Q10: 25 * Q10_SCALE,
  spawnOffscreenHalfH_Q10: 16 * Q10_SCALE,
  spawnBandWidthQ10: 5 * Q10_SCALE,
  pickupTtlTicks: 1_800,
  pickupHopTicks: 4,
  pickupHopSpeedQ10: 190,
  medPatchHealAmount: 30,
  hitFlashTicks: 4,
  weaponKnockbackQ10: 660,
} as const;

export const PROGRESSION_TUNING = {
  earlyXpThresholds: [50, 110, 190, 300] as const,
  midBaseXp: 300,
  midLinearStep: 130,
  midQuadraticStep: 42,
  coopExtraXpPerPlayerPct: 35,
} as const;

export interface NullSwarmConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly width: number;
  readonly height: number;
  readonly maxEnemies: number;
  readonly maxProjectiles: number;
  readonly maxPickups: number;
  readonly playerCount: number;
  readonly startingHp: number;
  readonly startingRebootCharges: number;
  readonly rulesFlags: number;
  readonly stageLayout: StageLayoutId;
}

export interface NullSwarmInputDeltaCommand extends BaseSimCommand {
  readonly kind: typeof CMD_INPUT_DELTA;
  /** Packed 1-byte `u8` player input delta (`bits 0..3` move, `bit 4` dash, `bits 5..6` draft, `bit 7` reboot/continue). */
  readonly inputByte: number;
}

export interface NullSwarmLagShieldCommand extends BaseSimCommand {
  readonly kind: typeof CMD_LAG_SHIELD;
  /** `true` activates bounded Lag-Shield (subject to per-slot cooldown); `false` clears it on peer recovery. */
  readonly active: boolean;
}

export type NullSwarmCommand =
  | NullSwarmInputDeltaCommand
  | NullSwarmLagShieldCommand;

export interface NullSwarmDraftOfferHud {
  readonly choiceIndex: 1 | 2 | 3;
  readonly cardId: number;
  readonly isWeapon: boolean;
  readonly name: string;
  readonly shortName: string;
  readonly currentLevel: number;
  readonly nextLevel: number;
  readonly overclock: boolean;
  readonly summary: string;
}

export interface NullSwarmBossHud {
  readonly name: string;
  readonly hp: number;
  readonly maxHp: number;
  readonly tier: number;
  readonly telegraphTicks: number;
  readonly telegraphTotalTicks: number;
}

export interface NullSwarmCrateRevealHud {
  readonly tick: number;
  readonly slot: number;
  readonly evolvedWeaponId: number;
  readonly upgradedCardId: number;
  readonly headline: string;
  readonly detail: string;
}

export interface NullSwarmRunnerHud {
  readonly slot: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly dashCooldownTicks: number;
  readonly rebootShieldTicks: number;
  readonly lagShieldTicks: number;
  readonly lagShieldCooldownTicks: number;
  readonly upgradeLevel: number;
  readonly pendingDrafts: number;
  readonly alive: boolean;
  readonly facingX: number;
  readonly facingY: number;
  readonly anchorX: number | null;
  readonly anchorY: number | null;
  readonly anchorHp: number | null;
  readonly evolvedWeaponMask: number;
  readonly weaponLevels: readonly number[];
  readonly passiveLevels: readonly number[];
  readonly draftOffers: readonly NullSwarmDraftOfferHud[];
}

export interface NullSwarmHudTelemetry {
  readonly tick: number;
  readonly waveClockTicks: number;
  readonly surgeWave: number;
  readonly matchStatus: MatchStatus;
  readonly endlessMode: boolean;
  readonly resolvedStageLayout: ResolvedStageLayoutId;
  readonly activeEnemies: number;
  readonly activeProjectiles: number;
  readonly activePickups: number;
  readonly totalKills: number;
  readonly bossDefeatedCount: number;
  readonly teamXp: number;
  readonly teamXpNext: number;
  readonly teamLevel: number;
  readonly rebootCharges: number;
  readonly totalReboots: number;
  readonly lastRebootTick: number;
  readonly hasRestorePoint: boolean;
  readonly latestRestoreTick: number;
  readonly restoreAnchorTick: number;
  readonly activeBoss: NullSwarmBossHud | null;
  readonly lastCrateReveal: NullSwarmCrateRevealHud | null;
  readonly runners: readonly NullSwarmRunnerHud[];
}

export interface NullSwarmWorldDelta {
  readonly seed: number;
  readonly stageLayout: ResolvedStageLayoutId;
  readonly corridorHalfSpanTiles: number;
  readonly arenaWidth: number;
  readonly arenaHeight: number;
  readonly playerCount: number;
  readonly rebootFlashTick: number;
}

export function isValidStageLayout(raw: number): raw is StageLayoutId {
  return (
    raw === STAGE_LAYOUT_RANDOM ||
    raw === STAGE_LAYOUT_CORRIDOR_H ||
    raw === STAGE_LAYOUT_CORRIDOR_V ||
    raw === STAGE_LAYOUT_OPEN_FIELD
  );
}

export function isValidMatchStatus(raw: number): raw is MatchStatus {
  return (
    raw === MATCH_STATUS_ACTIVE ||
    raw === MATCH_STATUS_VICTORY ||
    raw === MATCH_STATUS_DEFEAT
  );
}

/** Clamp any endless-scaled stat into `[0, MAX_ENDLESS_STAT]` (`<= 1,000,000,000`) to prevent Int32 overflow. */
export function clampEndlessStat(value: number, min = 0): number {
  if (!Number.isFinite(value)) {
    return min | 0;
  }
  const lo = clampInt(min, 0, MAX_ENDLESS_STAT);
  if (value <= lo) return lo;
  if (value >= MAX_ENDLESS_STAT) return MAX_ENDLESS_STAT;
  return Math.trunc(value) | 0;
}

/** Deterministic Int32-safe enemy max HP for `(kind, surgeTier)` with quadratic endless growth clamped to 1B. */
export function computeEnemyMaxHp(kind: number, surgeTier: number): number {
  const def = ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
  const tier = clampInt(surgeTier, 0, 100_000);
  const linear = def.baseHp + tier * def.hpPerSurge;
  const endlessScale = kind === ENEMY_KIND_KERNEL_WARDEN ? 48 : 6;
  const endlessBonus = tier > 10 ? (tier - 10) * (tier - 10) * endlessScale : 0;
  return clampEndlessStat(linear + endlessBonus, 1);
}

/** Deterministic Int32-safe enemy contact damage for `(kind, surgeTier)` clamped to 1B. */
export function computeEnemyDamage(kind: number, surgeTier: number): number {
  const def = ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
  const tier = clampInt(surgeTier, 0, 100_000);
  return clampEndlessStat(def.baseDamage + tier * def.damagePerSurge, 1);
}

/** Deterministic shared Team XP threshold (`~12-16` levels across a 5-min run, brisk opening 45s hook). */
export function computeXpForNextLevel(teamLevel: number, playerCount: number): number {
  const lvl = clampInt(teamLevel, 1, 100_000);
  const players = clampInt(playerCount, MIN_PLAYER_COUNT, MAX_PLAYER_COUNT);
  const early = PROGRESSION_TUNING.earlyXpThresholds;
  let base: number;
  if (lvl <= early.length) {
    base = early[lvl - 1] ?? PROGRESSION_TUNING.midBaseXp;
  } else {
    const over = lvl - early.length;
    base =
      PROGRESSION_TUNING.midBaseXp +
      over * PROGRESSION_TUNING.midLinearStep +
      over * over * PROGRESSION_TUNING.midQuadraticStep;
  }
  const scalePct = 100 + (players - 1) * PROGRESSION_TUNING.coopExtraXpPerPlayerPct;
  return clampEndlessStat(Math.trunc((base * scalePct) / 100), 10);
}

export function createDefaultNullSwarmConfig(
  overrides: Partial<NullSwarmConfig> = {},
): NullSwarmConfig {
  const cfg: NullSwarmConfig = Object.freeze({
    tickHz: overrides.tickHz ?? SIM_TICK_HZ,
    width: overrides.width ?? ARENA_WIDTH,
    height: overrides.height ?? ARENA_HEIGHT,
    maxEnemies: overrides.maxEnemies ?? DEFAULT_MAX_ENEMIES,
    maxProjectiles: overrides.maxProjectiles ?? DEFAULT_MAX_PROJECTILES,
    maxPickups: overrides.maxPickups ?? DEFAULT_MAX_PICKUPS,
    playerCount: overrides.playerCount ?? MIN_PLAYER_COUNT,
    startingHp: overrides.startingHp ?? DEFAULT_STARTING_HP,
    startingRebootCharges:
      overrides.startingRebootCharges ?? DEFAULT_STARTING_REBOOT_CHARGES,
    rulesFlags: overrides.rulesFlags ?? RULE_FLAG_NONE,
    stageLayout: overrides.stageLayout ?? STAGE_LAYOUT_CORRIDOR_H,
  });
  validateNullSwarmConfig(cfg);
  return cfg;
}

export function validateNullSwarmConfig(config: NullSwarmConfig): void {
  validateTickHz(config.tickHz);
  if (config.width !== ARENA_WIDTH || config.height !== ARENA_HEIGHT) {
    throw new RangeError(
      `NullSwarmConfig arena must be ${ARENA_WIDTH}x${ARENA_HEIGHT}, got ${config.width}x${config.height}`,
    );
  }
  if (
    !Number.isInteger(config.maxEnemies) ||
    config.maxEnemies < 1 ||
    config.maxEnemies > DEFAULT_MAX_ENEMIES
  ) {
    throw new RangeError(
      `NullSwarmConfig maxEnemies must be an integer in [1, ${DEFAULT_MAX_ENEMIES}], got ${config.maxEnemies}`,
    );
  }
  if (
    !Number.isInteger(config.maxProjectiles) ||
    config.maxProjectiles < 1 ||
    config.maxProjectiles > DEFAULT_MAX_PROJECTILES
  ) {
    throw new RangeError(
      `NullSwarmConfig maxProjectiles must be an integer in [1, ${DEFAULT_MAX_PROJECTILES}], got ${config.maxProjectiles}`,
    );
  }
  if (
    !Number.isInteger(config.maxPickups) ||
    config.maxPickups < 1 ||
    config.maxPickups > DEFAULT_MAX_PICKUPS
  ) {
    throw new RangeError(
      `NullSwarmConfig maxPickups must be an integer in [1, ${DEFAULT_MAX_PICKUPS}], got ${config.maxPickups}`,
    );
  }
  if (
    !Number.isInteger(config.playerCount) ||
    config.playerCount < MIN_PLAYER_COUNT ||
    config.playerCount > MAX_PLAYER_COUNT
  ) {
    throw new RangeError(
      `NullSwarmConfig playerCount must be an integer in [${MIN_PLAYER_COUNT}, ${MAX_PLAYER_COUNT}], got ${config.playerCount}`,
    );
  }
  if (
    !Number.isInteger(config.startingHp) ||
    config.startingHp < 1 ||
    config.startingHp > MAX_ENDLESS_STAT
  ) {
    throw new RangeError(
      `NullSwarmConfig startingHp out of range: ${config.startingHp}`,
    );
  }
  if (
    !Number.isInteger(config.startingRebootCharges) ||
    config.startingRebootCharges < 0 ||
    config.startingRebootCharges > MAX_REBOOT_CHARGES
  ) {
    throw new RangeError(
      `NullSwarmConfig startingRebootCharges out of range: ${config.startingRebootCharges}`,
    );
  }
  if (
    !Number.isInteger(config.rulesFlags) ||
    config.rulesFlags < 0 ||
    (config.rulesFlags & ~RULE_FLAG_KNOWN_MASK) !== 0
  ) {
    throw new RangeError(
      `NullSwarmConfig unknown rulesFlags: 0x${(config.rulesFlags >>> 0).toString(16)}`,
    );
  }
  if (!isValidStageLayout(config.stageLayout)) {
    throw new RangeError(
      `NullSwarmConfig invalid stageLayout: ${String(config.stageLayout)}`,
    );
  }
}

export function createInputDeltaCmd(
  tick: number,
  seq: number,
  playerId: number,
  inputByte: number,
): NullSwarmInputDeltaCommand {
  return {
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
    kind: CMD_INPUT_DELTA,
    inputByte: inputByte & 0xff,
  };
}

export function createLagShieldCmd(
  tick: number,
  seq: number,
  playerId: number,
  active: boolean,
): NullSwarmLagShieldCommand {
  return {
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
    kind: CMD_LAG_SHIELD,
    active,
  };
}

export function nullSwarmCommandsPayloadEqual(
  a: NullSwarmCommand,
  b: NullSwarmCommand,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === CMD_INPUT_DELTA && b.kind === CMD_INPUT_DELTA) {
    return (a.inputByte & 0xff) === (b.inputByte & 0xff);
  }
  if (a.kind === CMD_LAG_SHIELD && b.kind === CMD_LAG_SHIELD) {
    return a.active === b.active;
  }
  return false;
}

export function coalesceNullSwarmWorldDelta(
  prev: NullSwarmWorldDelta | null,
  next: NullSwarmWorldDelta | null,
): NullSwarmWorldDelta | null {
  if (next === null) return prev;
  return next;
}
