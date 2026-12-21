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
  FX_KIND_CRATE_OPEN,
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
/** Hero-scale camera zoom (~1.35x) so characters, hazards, and shots read crisply like Vampire Survivors. */
export const CAMERA_ZOOM = 1.35 as const;
/** Guarantee at least 16 visible tiles across the short viewport axis (e.g. 390px phone width/height). */
export const CAMERA_MIN_SHORT_AXIS_TILES = 16 as const;
export const CAMERA_MIN_ZOOM = 0.55 as const;
export const CAMERA_FOLLOW_RATE = 10 as const;
export const OFF_SCREEN_COORD = -999999 as const;
/** Cap HiDPI backing store to DPR-2 so @3x mobile GPUs stay fast and crisp. */
export const MAX_RENDER_DPR = 2 as const;

/**
 * Pure short-axis minimum tile-span camera zoom clamp:
 * keeps hero-scale `CAMERA_ZOOM` (1.35x) on desktop/tablet while zooming out smoothly
 * on narrow mobile portrait/landscape viewports so >= 16 tiles remain visible across 390px.
 */
export function computeResponsiveCameraZoom(
  screenWidthPx: number,
  screenHeightPx: number,
): number {
  if (
    !Number.isFinite(screenWidthPx) ||
    !Number.isFinite(screenHeightPx) ||
    screenWidthPx <= 0 ||
    screenHeightPx <= 0
  ) {
    return CAMERA_ZOOM;
  }
  const shortAxisPx = Math.min(screenWidthPx, screenHeightPx);
  const maxZoomForTileSpan = shortAxisPx / (CAMERA_MIN_SHORT_AXIS_TILES * TILE_PX);
  return Math.max(CAMERA_MIN_ZOOM, Math.min(CAMERA_ZOOM, maxZoomForTileSpan));
}

export interface NullSwarmThemePalette {
  readonly bgHex: number;
  readonly floorBaseHex: string;
  readonly floorPlateHex: string;
  readonly floorSeamHex: string;
  readonly floorRivetHex: string;
  readonly wallFillHex: number;
  readonly wallTrimHex: number;
  readonly wallHazardHex: number;
  readonly pillarFillHex: number;
  readonly pillarBorderHex: number;
  readonly runnerColors: readonly [number, number, number, number];
  readonly runnerDeadHex: number;
  readonly runnerDashHex: number;
  readonly rebootShieldHex: number;
  readonly anchorGhostHex: number;
  readonly enemyMiteHex: number;
  readonly enemyHulkHex: number;
  readonly enemyDasherHex: number;
  readonly enemyLeechHex: number;
  readonly enemyWardenHex: number;
  readonly enemyEliteAuraHex: number;
  readonly enemySlowedHex: number;
  readonly enemyTelegraphHex: number;
  readonly pulseShardHex: number;
  readonly logicBombHex: number;
  readonly nanoSeekerHex: number;
  readonly enemyBoltHex: number;
  readonly arcBoltHex: number;
  readonly nullBeamHex: number;
  readonly orbitBladeHex: number;
  readonly pickupShardHex: number;
  readonly pickupRebootHex: number;
  readonly pickupMedHex: number;
  readonly pickupCrateHex: number;
  readonly bossTelegraphHex: number;
  readonly empWaveHex: number;
  readonly levelUpHex: number;
  readonly hpBackHex: number;
  readonly hpFillHex: number;
  readonly hpLowHex: number;
}

export interface NullSwarmThemePack {
  readonly id: string;
  readonly name: string;
  readonly palette: NullSwarmThemePalette;
  readonly hudCssVars: Readonly<Record<string, string>>;
}

/** Default moody Deep-Space / Tech Vault theme (distinct from Pylon Fall's neon-blue circuit grid). */
export const DEEP_SPACE_VAULT_THEME: NullSwarmThemePack = {
  id: 'deep-space-vault',
  name: 'Deep Space Vault',
  palette: {
    bgHex: 0x090a0f,
    floorBaseHex: '#11131a',
    floorPlateHex: '#161923',
    floorSeamHex: '#0b0d13',
    floorRivetHex: '#272d3d',
    wallFillHex: 0x0c0e14,
    wallTrimHex: 0x3b4254,
    wallHazardHex: 0xd97706,
    pillarFillHex: 0x1c202c,
    pillarBorderHex: 0x475066,
    runnerColors: [0xf8fafc, 0xfbbf24, 0x38bdf8, 0x4ade80] as const,
    runnerDeadHex: 0x475569,
    runnerDashHex: 0xfef3c7,
    rebootShieldHex: 0x38bdf8,
    anchorGhostHex: 0x38bdf8,
    enemyMiteHex: 0xe11d48,
    enemyHulkHex: 0xea580c,
    enemyDasherHex: 0xc026d3,
    enemyLeechHex: 0x65a30d,
    enemyWardenHex: 0xdc2626,
    enemyEliteAuraHex: 0xf59e0b,
    enemySlowedHex: 0x38bdf8,
    enemyTelegraphHex: 0xfef08a,
    pulseShardHex: 0xfbbf24,
    logicBombHex: 0xf97316,
    nanoSeekerHex: 0xc084fc,
    enemyBoltHex: 0xff2a5f,
    arcBoltHex: 0x60a5fa,
    nullBeamHex: 0xfde047,
    orbitBladeHex: 0xf59e0b,
    pickupShardHex: 0x38bdf8,
    pickupRebootHex: 0x0ea5e9,
    pickupMedHex: 0x22c55e,
    pickupCrateHex: 0xfbbf24,
    bossTelegraphHex: 0xf43f5e,
    empWaveHex: 0x38bdf8,
    levelUpHex: 0xfbbf24,
    hpBackHex: 0x181b24,
    hpFillHex: 0x22c55e,
    hpLowHex: 0xef4444,
  },
  hudCssVars: {
    '--ns-bg': '#090a0f',
    '--ns-panel': 'rgba(15, 17, 25, 0.88)',
    '--ns-border': 'rgba(245, 158, 11, 0.34)',
    '--ns-accent': '#f59e0b',
    '--ns-cyan': '#38bdf8',
    '--ns-rose': '#f43f5e',
    '--ns-emerald': '#22c55e',
    '--ns-amber': '#fbbf24',
    '--ns-text': '#f1f5f9',
    '--ns-muted': '#94a3b8',
  },
} as const;

/** Alternate warm Industrial Foundry theme pack proving 1-line theme swappability. */
export const EMBER_FOUNDRY_THEME: NullSwarmThemePack = {
  id: 'ember-foundry',
  name: 'Ember Foundry',
  palette: {
    ...DEEP_SPACE_VAULT_THEME.palette,
    bgHex: 0x100b09,
    floorBaseHex: '#19120f',
    floorPlateHex: '#211814',
    floorSeamHex: '#100a08',
    floorRivetHex: '#3c2c24',
    wallFillHex: 0x120c09,
    wallTrimHex: 0x5c4234,
    wallHazardHex: 0xf97316,
    pillarFillHex: 0x2a1d17,
    pillarBorderHex: 0x6b4d3e,
  },
  hudCssVars: {
    ...DEEP_SPACE_VAULT_THEME.hudCssVars,
    '--ns-bg': '#100b09',
    '--ns-panel': 'rgba(25, 18, 15, 0.9)',
    '--ns-border': 'rgba(249, 115, 22, 0.4)',
    '--ns-accent': '#f97316',
  },
} as const;

export const BUILTIN_THEME_PACKS: readonly NullSwarmThemePack[] = [
  DEEP_SPACE_VAULT_THEME,
  EMBER_FOUNDRY_THEME,
] as const;

/** Backwards-compatible default palette export pointing to the active Deep Space Vault theme. */
export const NULLSWARM_THEME = DEEP_SPACE_VAULT_THEME.palette;

export function applyThemePackCssVars(
  pack: NullSwarmThemePack,
  targetEl: HTMLElement,
): void {
  for (const [key, val] of Object.entries(pack.hudCssVars)) {
    targetEl.style.setProperty(key, val);
  }
}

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
  pickupCrate: 12,
} as const;

export const ATLAS_SLOT_COUNT = 13 as const;

export const NEON_ATLAS_THEME = {
  slotSize: 32,
  canvasWidth: 32 * ATLAS_SLOT_COUNT,
  canvasHeight: 32,
  enemyParticleScale: 0.78,
  hulkParticleScale: 1.06,
  dasherParticleScale: 0.84,
  leechParticleScale: 0.88,
  projParticleScale: 0.82,
  enemyBoltParticleScale: 0.88,
  bombParticleScale: 0.82,
  pickupParticleScale: 0.54,
  crateParticleScale: 0.92,
  bladeParticleScale: 0.78,
} as const;

export const NON_BOSS_ENEMY_KINDS = [
  ENEMY_KIND_NULL_MITE,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_LEECH_DRONE,
] as const;

export const ENEMY_KILL_POP_COLORS = {
  [ENEMY_KIND_NULL_MITE]: 0xe11d48,
  [ENEMY_KIND_FIREWALL_HULK]: 0xea580c,
  [ENEMY_KIND_GLITCH_DASHER]: 0xc026d3,
  [ENEMY_KIND_LEECH_DRONE]: 0x65a30d,
  [ENEMY_KIND_KERNEL_WARDEN]: 0xdc2626,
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
    durationMs: 130,
    primaryColor: 0xfef08a,
    coreColor: 0xffffff,
    lineWidth: 2,
    radiusPx: 9,
    alpha: 0.86,
  },
  [FX_KIND_KILL]: {
    renderKind: 'pop',
    durationMs: 250,
    primaryColor: 0xe11d48,
    coreColor: 0xfef08a,
    lineWidth: 2.5,
    radiusPx: 18,
    alpha: 0.94,
  },
  [FX_KIND_DASH]: {
    renderKind: 'dash',
    durationMs: 220,
    primaryColor: 0xfbbf24,
    coreColor: 0xfef3c7,
    lineWidth: 2.5,
    radiusPx: 18,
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
    primaryColor: 0x60a5fa,
    coreColor: 0xeff6ff,
    lineWidth: 3.2,
    radiusPx: 10,
    alpha: 0.96,
  },
  [FX_KIND_BEAM]: {
    renderKind: 'beam',
    durationMs: 240,
    primaryColor: 0xfde047,
    coreColor: 0xffffff,
    lineWidth: 11,
    radiusPx: 14,
    alpha: 0.95,
  },
  [FX_KIND_BOMB_BLAST]: {
    renderKind: 'blast',
    durationMs: 360,
    primaryColor: 0xf97316,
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
    durationMs: 160,
    primaryColor: 0x38bdf8,
    coreColor: 0xe0f2fe,
    lineWidth: 2,
    radiusPx: 12,
    alpha: 0.8,
  },
  [FX_KIND_PULSE_FIRE]: {
    renderKind: 'muzzle',
    durationMs: 90,
    primaryColor: 0xfbbf24,
    coreColor: 0xffffff,
    lineWidth: 2,
    radiusPx: 7,
    alpha: 0.72,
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
  [FX_KIND_CRATE_OPEN]: {
    renderKind: 'level',
    durationMs: 640,
    primaryColor: 0xf59e0b,
    coreColor: 0xfef3c7,
    lineWidth: 4.5,
    radiusPx: 88,
    alpha: 0.98,
  },
} as const satisfies Record<FxKindId, FxThemeDef>;

export const FX_RENDER_CONFIG = {
  maxActiveFx: 256,
  maxDamageNumbers: 48,
  damageNumberDurationMs: 520,
  damageNumberRisePx: 24,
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

/** Big-moment-only screen shake (routine weapons never shake the camera). */
export const JUICE_THEME = {
  maxShakeOffsetPx: 9,
  traumaDecayPerSec: 2.0,
  shakeFreqXRadPerMs: 0.043,
  shakeFreqX2RadPerMs: 0.071,
  shakeFreqYRadPerMs: 0.053,
  shakeFreqY2RadPerMs: 0.089,
  runnerHitTrauma: 0.36,
  bossSlamTrauma: 0.44,
  rebootEmpTrauma: 0.4,
  bombBlastTrauma: 0,
  beamTrauma: 0,
  bossSpawnTrauma: 0,
  dangerVignetteDurationMs: 360,
  dangerVignetteMaxAlpha: 0.42,
  dangerVignetteBorderPx: 26,
  dangerVignetteColor: 0xf43f5e,
  rebootScanlineDurationMs: 580,
  rebootScanlineColor: 0x38bdf8,
  rebootScanlineBandCount: 7,
  rebootScanlineMaxAlpha: 0.26,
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
    case FX_KIND_CRATE_OPEN:
      return FX_THEMES[FX_KIND_CRATE_OPEN];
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
