import {
  Q10_SCALE,
  Q10_SHIFT,
  clampInt,
  tickHzToMs,
  validateTickHz,
} from '@terribleturtles/ironstep/sim';
import type { BaseSimCommand, BaseSimConfig } from '@terribleturtles/ironstep/sim';

export const SIM_VERSION = '0.1.0' as const;
export const SIM_TICK_HZ = 30 as const;
export const SIM_TICK_MS = tickHzToMs(SIM_TICK_HZ);

export const ARENA_WIDTH = 64 as const;
export const ARENA_HEIGHT = 64 as const;
/** Maximum Q10 coordinate inside the 64x64 arena (fits losslessly in Uint16: 0..65535). */
export const ARENA_MAX_COORD_Q10 = (ARENA_WIDTH << Q10_SHIFT) - 1;
export const ARENA_MARGIN_Q10 = Q10_SCALE;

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

/** Compact render frame entity types (packed into low byte of `kindAndFlags`). */
export const RENDER_ENTITY_RUNNER = 0 as const;
export const RENDER_ENTITY_ENEMY_MITE = 1 as const;
export const RENDER_ENTITY_PROJECTILE_PULSE = 2 as const;

export const RENDER_ENTITY_TYPE_MASK = 0x0f as const;
export const RENDER_ENTITY_SLOT_SHIFT = 4 as const;
export const RENDER_ENTITY_SLOT_MASK = 0x0f as const;

export const RENDER_FLAG_DASHING = 1 << 8;
export const RENDER_FLAG_REBOOT_SHIELD = 1 << 9;
export const RENDER_FLAG_INVULN = 1 << 10;
export const RENDER_FLAG_DEAD = 1 << 11;

/** Compact FX event kinds (`FX_STRIDE_I32 = 6`). */
export const FX_KIND_HIT = 1 as const;
export const FX_KIND_KILL = 2 as const;
export const FX_KIND_DASH = 3 as const;
export const FX_KIND_REBOOT_EMP = 4 as const;
export const MAX_TICK_FX_EVENTS = 64 as const;

export const ENEMY_KIND_NULL_MITE = 0 as const;
export const ENEMY_KIND_COUNT = 1 as const;

export const DRAFT_HISTORY_CAPACITY = 64 as const;

export interface RunnerTuning {
  readonly speedQ10PerTick: number;
  readonly dashSpeedQ10PerTick: number;
  readonly dashDurationTicks: number;
  readonly dashCooldownTicks: number;
  readonly hitInvulnTicks: number;
  readonly collisionRadiusQ10: number;
}

export const RUNNER_TUNING = {
  speedQ10PerTick: 224,
  dashSpeedQ10PerTick: 640,
  dashDurationTicks: 6,
  dashCooldownTicks: 45,
  hitInvulnTicks: 15,
  collisionRadiusQ10: 420,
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
  baseCooldownTicks: 12,
  minCooldownTicks: 4,
  baseDamage: 24,
  damagePerUpgrade: 8,
  rangeQ10: 15 * Q10_SCALE,
  speedQ10PerTick: 720,
  ttlTicks: 30,
  hitRadiusQ10: 560,
} as const satisfies PulseShardTuning;

export interface EnemyArchetypeTuning {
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
}

export const ENEMY_TUNING_BY_KIND = [
  {
    baseHp: 24,
    hpPerSurge: 10,
    baseDamage: 12,
    damagePerSurge: 3,
    speedQ10PerTick: 124,
    collisionRadiusQ10: 360,
    separationRadiusQ10: 960,
    separationWeightQ10: 384,
    separationMaxNeighbors: 6,
    xpValue: 10,
  },
] as const satisfies readonly EnemyArchetypeTuning[];

export const SPAWN_TUNING = {
  initialSpawnIntervalTicks: 24,
  minSpawnIntervalTicks: 4,
  baseSpawnsPerCycle: 2,
  maxSpawnsPerCycle: 16,
  surgeBurstBaseCount: 10,
  surgeBurstPerWave: 4,
  surgeBurstCap: 64,
  spawnMinRadiusQ10: 14 * Q10_SCALE,
  spawnMaxRadiusQ10: 22 * Q10_SCALE,
} as const;

export const PROGRESSION_TUNING = {
  baseXpPerLevel: 40,
  xpStepPerLevel: 25,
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
}

export interface NullSwarmCommand extends BaseSimCommand {
  readonly kind: typeof CMD_INPUT_DELTA;
  /** Packed 1-byte `u8` player input delta (`bits 0..3` move, `bit 4` dash, `bits 5..6` draft, `bit 7` reboot/continue). */
  readonly inputByte: number;
}

export interface NullSwarmRunnerHud {
  readonly slot: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly dashCooldownTicks: number;
  readonly rebootShieldTicks: number;
  readonly upgradeLevel: number;
  readonly pendingDrafts: number;
  readonly alive: boolean;
}

export interface NullSwarmHudTelemetry {
  readonly tick: number;
  readonly waveClockTicks: number;
  readonly surgeWave: number;
  readonly matchStatus: MatchStatus;
  readonly endlessMode: boolean;
  readonly activeEnemies: number;
  readonly activeProjectiles: number;
  readonly totalKills: number;
  readonly teamXp: number;
  readonly teamXpNext: number;
  readonly teamLevel: number;
  readonly rebootCharges: number;
  readonly totalReboots: number;
  readonly lastRebootTick: number;
  readonly hasRestorePoint: boolean;
  readonly latestRestoreTick: number;
  readonly runners: readonly NullSwarmRunnerHud[];
}

export interface NullSwarmWorldDelta {
  readonly arenaWidth: number;
  readonly arenaHeight: number;
  readonly playerCount: number;
  readonly rebootFlashTick: number;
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
  const endlessBonus = tier > 10 ? (tier - 10) * (tier - 10) * 6 : 0;
  return clampEndlessStat(linear + endlessBonus, 1);
}

/** Deterministic Int32-safe enemy contact damage for `(kind, surgeTier)` clamped to 1B. */
export function computeEnemyDamage(kind: number, surgeTier: number): number {
  const def = ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
  const tier = clampInt(surgeTier, 0, 100_000);
  return clampEndlessStat(def.baseDamage + tier * def.damagePerSurge, 1);
}

/** Deterministic shared Team XP threshold for advancing from `teamLevel` to `teamLevel + 1`. */
export function computeXpForNextLevel(teamLevel: number, playerCount: number): number {
  const lvl = clampInt(teamLevel, 1, 100_000);
  const players = clampInt(playerCount, MIN_PLAYER_COUNT, MAX_PLAYER_COUNT);
  const base =
    PROGRESSION_TUNING.baseXpPerLevel +
    (lvl - 1) * PROGRESSION_TUNING.xpStepPerLevel;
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
}

export function createInputDeltaCmd(
  tick: number,
  seq: number,
  playerId: number,
  inputByte: number,
): NullSwarmCommand {
  return {
    tick: tick >>> 0,
    seq: seq >>> 0,
    playerId: playerId >>> 0,
    kind: CMD_INPUT_DELTA,
    inputByte: inputByte & 0xff,
  };
}

export function coalesceNullSwarmWorldDelta(
  prev: NullSwarmWorldDelta | null,
  next: NullSwarmWorldDelta | null,
): NullSwarmWorldDelta | null {
  if (next === null) return prev;
  return next;
}
