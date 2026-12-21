import {
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_SPAWN,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_DASH,
  FX_KIND_HIT,
  FX_KIND_KILL,
  FX_KIND_LEVEL_UP,
  FX_KIND_PICKUP,
  FX_KIND_PULSE_FIRE,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
} from '../sim/config.ts';
import type { FxKindId } from '../sim/config.ts';

export const TILE_PX = 28 as const;
export const OFF_SCREEN_COORD = -9999 as const;
/** Cap HiDPI backing store to DPR-2 so @3x mobile GPUs stay fast and crisp. */
export const MAX_RENDER_DPR = 2 as const;

export const NULLSWARM_THEME = {
  bgHex: 0x07090f,
  arenaFillHex: 0x0a0f1c,
  gridMinorHex: 0x13223b,
  gridMajorHex: 0x1e3a5f,
  gridNodeHex: 0x22d3ee,
  arenaBorderHex: 0x22d3ee,
  arenaOuterGlowHex: 0x0891b2,
  runnerColors: [0x22d3ee, 0xa855f7, 0x34d399, 0xfbbf24] as const,
  runnerDeadHex: 0x475569,
  runnerDashHex: 0xe0f2fe,
  rebootShieldHex: 0x38bdf8,
  enemyMiteHex: 0xf43f5e,
  enemyHulkHex: 0xf97316,
  enemyDasherHex: 0xe879f9,
  enemyLeechHex: 0x84cc16,
  enemyWardenHex: 0xef4444,
  enemySlowedHex: 0x38bdf8,
  enemyTelegraphHex: 0xfef08a,
  enemyMiteCoreHex: 0xfda4af,
  pulseShardHex: 0x67e8f9,
  logicBombHex: 0xfbbf24,
  nanoSeekerHex: 0xc084fc,
  enemyBoltHex: 0xfb7185,
  arcBoltHex: 0x38bdf8,
  nullBeamHex: 0x22d3ee,
  orbitBladeHex: 0x34d399,
  pickupShardHex: 0x2dd4bf,
  pickupRebootHex: 0x38bdf8,
  pickupMedHex: 0x4ade80,
  bossTelegraphHex: 0xf43f5e,
  empWaveHex: 0x38bdf8,
  levelUpHex: 0xfbbf24,
  hpBackHex: 0x1e293b,
  hpFillHex: 0x22c55e,
  hpLowHex: 0xef4444,
} as const;

export const ATLAS_SLOT = {
  enemyMite: 0,
  enemyHulk: 1,
  enemyDasher: 2,
  enemyLeech: 3,
  projPulse: 4,
  projBomb: 5,
  projSeeker: 6,
  projEnemyBolt: 7,
  pickupShard: 8,
  pickupReboot: 9,
  pickupMed: 10,
  orbitBlade: 11,
} as const;

export const ATLAS_SLOT_COUNT = 12 as const;

export const NEON_ATLAS_THEME = {
  slotSize: 32,
  canvasWidth: 32 * ATLAS_SLOT_COUNT,
  canvasHeight: 32,
  enemyParticleScale: 0.72,
  hulkParticleScale: 0.94,
  dasherParticleScale: 0.78,
  leechParticleScale: 0.82,
  projParticleScale: 0.56,
  bombParticleScale: 0.72,
  pickupParticleScale: 0.52,
  bladeParticleScale: 0.62,
} as const;

export const NON_BOSS_ENEMY_KINDS = [
  ENEMY_KIND_NULL_MITE,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_LEECH_DRONE,
] as const;

export const ENEMY_KILL_POP_COLORS = {
  [ENEMY_KIND_NULL_MITE]: 0xf43f5e,
  [ENEMY_KIND_FIREWALL_HULK]: 0xf97316,
  [ENEMY_KIND_GLITCH_DASHER]: 0xe879f9,
  [ENEMY_KIND_LEECH_DRONE]: 0x84cc16,
  [ENEMY_KIND_KERNEL_WARDEN]: 0xef4444,
} as const;

export type FxRenderKind =
  | 'spark'
  | 'pop'
  | 'dash'
  | 'emp'
  | 'arc'
  | 'beam'
  | 'blast'
  | 'telegraph'
  | 'slam'
  | 'level'
  | 'runner_hit'
  | 'pickup'
  | 'muzzle'
  | 'boss_spawn';

export interface FxThemeDef {
  readonly renderKind: FxRenderKind;
  readonly durationMs: number;
  readonly primaryColor: number;
  readonly coreColor: number;
  readonly lineWidth: number;
  readonly radiusPx: number;
  readonly alpha: number;
}

export const FX_THEMES = {
  [FX_KIND_HIT]: {
    renderKind: 'spark',
    durationMs: 140,
    primaryColor: 0x67e8f9,
    coreColor: 0xffffff,
    lineWidth: 2,
    radiusPx: 10,
    alpha: 0.88,
  },
  [FX_KIND_KILL]: {
    renderKind: 'pop',
    durationMs: 260,
    primaryColor: 0xf43f5e,
    coreColor: 0xfef08a,
    lineWidth: 2.5,
    radiusPx: 18,
    alpha: 0.95,
  },
  [FX_KIND_DASH]: {
    renderKind: 'dash',
    durationMs: 220,
    primaryColor: 0x38bdf8,
    coreColor: 0xe0f2fe,
    lineWidth: 2.5,
    radiusPx: 20,
    alpha: 0.9,
  },
  [FX_KIND_REBOOT_EMP]: {
    renderKind: 'emp',
    durationMs: 640,
    primaryColor: 0x38bdf8,
    coreColor: 0xe0f2fe,
    lineWidth: 4.5,
    radiusPx: 280,
    alpha: 0.98,
  },
  [FX_KIND_ARC]: {
    renderKind: 'arc',
    durationMs: 180,
    primaryColor: 0x38bdf8,
    coreColor: 0xe0f2fe,
    lineWidth: 3,
    radiusPx: 10,
    alpha: 0.95,
  },
  [FX_KIND_BEAM]: {
    renderKind: 'beam',
    durationMs: 240,
    primaryColor: 0x22d3ee,
    coreColor: 0xf8fafc,
    lineWidth: 10,
    radiusPx: 14,
    alpha: 0.95,
  },
  [FX_KIND_BOMB_BLAST]: {
    renderKind: 'blast',
    durationMs: 360,
    primaryColor: 0xfbbf24,
    coreColor: 0xfef3c7,
    lineWidth: 3.5,
    radiusPx: 96,
    alpha: 0.95,
  },
  [FX_KIND_BOSS_TELEGRAPH]: {
    renderKind: 'telegraph',
    durationMs: 90,
    primaryColor: 0xf43f5e,
    coreColor: 0xfef08a,
    lineWidth: 2.5,
    radiusPx: 196,
    alpha: 0.85,
  },
  [FX_KIND_BOSS_SLAM]: {
    renderKind: 'slam',
    durationMs: 420,
    primaryColor: 0xf43f5e,
    coreColor: 0xfef08a,
    lineWidth: 4.5,
    radiusPx: 196,
    alpha: 0.98,
  },
  [FX_KIND_LEVEL_UP]: {
    renderKind: 'level',
    durationMs: 480,
    primaryColor: 0xfbbf24,
    coreColor: 0xfef9c3,
    lineWidth: 3.5,
    radiusPx: 54,
    alpha: 0.96,
  },
  [FX_KIND_RUNNER_HIT]: {
    renderKind: 'runner_hit',
    durationMs: 280,
    primaryColor: 0xf43f5e,
    coreColor: 0xffffff,
    lineWidth: 3,
    radiusPx: 26,
    alpha: 0.95,
  },
  [FX_KIND_PICKUP]: {
    renderKind: 'pickup',
    durationMs: 180,
    primaryColor: 0x2dd4bf,
    coreColor: 0x99f6e4,
    lineWidth: 2,
    radiusPx: 14,
    alpha: 0.85,
  },
  [FX_KIND_PULSE_FIRE]: {
    renderKind: 'muzzle',
    durationMs: 100,
    primaryColor: 0x67e8f9,
    coreColor: 0xffffff,
    lineWidth: 2,
    radiusPx: 8,
    alpha: 0.78,
  },
  [FX_KIND_BOSS_SPAWN]: {
    renderKind: 'boss_spawn',
    durationMs: 680,
    primaryColor: 0xef4444,
    coreColor: 0xfef08a,
    lineWidth: 4,
    radiusPx: 120,
    alpha: 0.96,
  },
} as const satisfies Record<FxKindId, FxThemeDef>;

export const FX_RENDER_CONFIG = {
  maxActiveFx: 256,
  arcJitterPx: 8,
  slowHaloRadiusPx: 13,
  slowHaloStrokeWidth: 1.8,
  slowHaloColor: 0x38bdf8,
  slowHaloAlpha: 0.72,
  telegraphHaloRadiusPx: 15,
  telegraphHaloStrokeWidth: 2,
  telegraphHaloColor: 0xfef08a,
  telegraphHaloAlpha: 0.85,
} as const;

export const JUICE_THEME = {
  maxShakeOffsetPx: 10,
  traumaDecayPerSec: 1.85,
  shakeFreqXRadPerMs: 0.043,
  shakeFreqX2RadPerMs: 0.071,
  shakeFreqYRadPerMs: 0.053,
  shakeFreqY2RadPerMs: 0.089,
  runnerHitTrauma: 0.34,
  bossSlamTrauma: 0.42,
  rebootEmpTrauma: 0.38,
  bombBlastTrauma: 0.14,
  beamTrauma: 0.08,
  bossSpawnTrauma: 0.24,
  dangerVignetteDurationMs: 360,
  dangerVignetteMaxAlpha: 0.42,
  dangerVignetteBorderPx: 26,
  dangerVignetteColor: 0xf43f5e,
  rebootScanlineDurationMs: 650,
  rebootScanlineColor: 0x38bdf8,
  rebootScanlineBandCount: 7,
  rebootScanlineMaxAlpha: 0.28,
  shakeStorageKey: 'nullswarm.render.shake',
} as const;

export function getFxTheme(kind: number): FxThemeDef {
  switch (kind) {
    case FX_KIND_HIT:
      return FX_THEMES[FX_KIND_HIT];
    case FX_KIND_KILL:
      return FX_THEMES[FX_KIND_KILL];
    case FX_KIND_DASH:
      return FX_THEMES[FX_KIND_DASH];
    case FX_KIND_REBOOT_EMP:
      return FX_THEMES[FX_KIND_REBOOT_EMP];
    case FX_KIND_ARC:
      return FX_THEMES[FX_KIND_ARC];
    case FX_KIND_BEAM:
      return FX_THEMES[FX_KIND_BEAM];
    case FX_KIND_BOMB_BLAST:
      return FX_THEMES[FX_KIND_BOMB_BLAST];
    case FX_KIND_BOSS_TELEGRAPH:
      return FX_THEMES[FX_KIND_BOSS_TELEGRAPH];
    case FX_KIND_BOSS_SLAM:
      return FX_THEMES[FX_KIND_BOSS_SLAM];
    case FX_KIND_LEVEL_UP:
      return FX_THEMES[FX_KIND_LEVEL_UP];
    case FX_KIND_RUNNER_HIT:
      return FX_THEMES[FX_KIND_RUNNER_HIT];
    case FX_KIND_PICKUP:
      return FX_THEMES[FX_KIND_PICKUP];
    case FX_KIND_PULSE_FIRE:
      return FX_THEMES[FX_KIND_PULSE_FIRE];
    case FX_KIND_BOSS_SPAWN:
      return FX_THEMES[FX_KIND_BOSS_SPAWN];
    default:
      return FX_THEMES[FX_KIND_HIT];
  }
}

export function getKillPopColor(enemyKind: number): number {
  switch (enemyKind) {
    case ENEMY_KIND_FIREWALL_HULK:
      return ENEMY_KILL_POP_COLORS[ENEMY_KIND_FIREWALL_HULK];
    case ENEMY_KIND_GLITCH_DASHER:
      return ENEMY_KILL_POP_COLORS[ENEMY_KIND_GLITCH_DASHER];
    case ENEMY_KIND_LEECH_DRONE:
      return ENEMY_KILL_POP_COLORS[ENEMY_KIND_LEECH_DRONE];
    case ENEMY_KIND_KERNEL_WARDEN:
      return ENEMY_KILL_POP_COLORS[ENEMY_KIND_KERNEL_WARDEN];
    default:
      return ENEMY_KILL_POP_COLORS[ENEMY_KIND_NULL_MITE];
  }
}
