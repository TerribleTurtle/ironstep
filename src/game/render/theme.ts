import {
  BUILDING_CORE,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  FX_KIND_ARC,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_GATLING,
  FX_KIND_KILL_POP,
  FX_KIND_LASER,
  FX_KIND_MORTAR,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  SIM_TUNING,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
} from '../sim/config.ts';
import type { BuildingId, FxKindId, TileId, UnitKindId } from '../sim/config.ts';

export const TILE_PX = 16 as const;
export const OFF_SCREEN_COORD = -1_000_000 as const;

export const CAMERA_THEME = {
  backgroundHex: '#0a0d12',
  minZoom: 0.16,
  maxZoom: 4.0,
  defaultZoom: 0.7,
  fitZoomMargin: 0.96,
  fitZoomMax: 2.2,
  minViewportWidth: 320,
  minViewportHeight: 240,
  panSpeedPxPerSec: 560,
  clampMarginPx: 128,
  diagonalNormFactor: 0.70710678,
  wheelSensitivityPinch: 0.012,
  wheelSensitivityMouse: 0.0014,
  wheelDeltaClamp: 240,
  maxDevicePixelRatio: 2,
} as const;

export const RENDER_TIMING = {
  /** Minimum ms between non-structural damage-only building canvas GPU uploads (5Hz max). */
  buildingDamageRedrawMinMs: 200,
  damageMidRatio: SIM_TUNING.damageMidRatioPct / 100,
  damageCriticalRatio: SIM_TUNING.damageCriticalRatioPct / 100,
  coreCriticalRatio: SIM_TUNING.coreCriticalRatioPct / 100,
} as const;

export interface UnitArchetypeTheme {
  readonly id: UnitKindId;
  readonly slotIndex: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly scaleRatio: number;
  readonly outerRadius: number;
  readonly outerFill: string;
  readonly bodyFill: string;
  readonly accentFill: string;
  readonly coreRadius: number;
  readonly coreFill: string;
}

export const UNIT_ATLAS_THEME = {
  canvasWidth: 96,
  canvasHeight: 32,
  slotSize: 32,
  swarmerDiamondHalf: 8,
  swarmerDiamondTip: 9,
  breakerHullRadius: 10,
  breakerPlateWidth: 5,
  breakerPlateHeight: 11,
  breakerPlateOffsetX: 5.5,
  runnerWingHalfX: 9,
  runnerNoseY: -10,
  runnerTailY: 8,
  runnerNotchY: 3,
} as const;

export const UNIT_ARCHETYPE_THEMES = {
  [UNIT_KIND_SWARMER]: {
    id: UNIT_KIND_SWARMER,
    slotIndex: 0,
    centerX: 16,
    centerY: 16,
    scaleRatio: 0.78,
    outerRadius: 11,
    outerFill: '#3b0d14',
    bodyFill: '#f97316',
    accentFill: '#fb923c',
    coreRadius: 3.8,
    coreFill: '#fef08a',
  },
  [UNIT_KIND_BREAKER]: {
    id: UNIT_KIND_BREAKER,
    slotIndex: 1,
    centerX: 48,
    centerY: 16,
    scaleRatio: 1.05,
    outerRadius: 13,
    outerFill: '#2e0812',
    bodyFill: '#dc2626',
    accentFill: '#cbd5e1',
    coreRadius: 3.6,
    coreFill: '#fecaca',
  },
  [UNIT_KIND_RUNNER]: {
    id: UNIT_KIND_RUNNER,
    slotIndex: 2,
    centerX: 80,
    centerY: 16,
    scaleRatio: 0.76,
    outerRadius: 11,
    outerFill: '#3b0726',
    bodyFill: '#f040b8',
    accentFill: '#f9a8d4',
    coreRadius: 3.2,
    coreFill: '#fdf2f8',
  },
} as const satisfies Record<UnitKindId, UnitArchetypeTheme>;

const UNIT_ARCHETYPE_THEME_BY_ID: readonly UnitArchetypeTheme[] = [
  UNIT_ARCHETYPE_THEMES[UNIT_KIND_SWARMER],
  UNIT_ARCHETYPE_THEMES[UNIT_KIND_BREAKER],
  UNIT_ARCHETYPE_THEMES[UNIT_KIND_RUNNER],
];

export function getUnitArchetypeTheme(kind: number): UnitArchetypeTheme {
  return UNIT_ARCHETYPE_THEME_BY_ID[kind] ?? UNIT_ARCHETYPE_THEMES[UNIT_KIND_SWARMER];
}

export type TileRenderKind =
  | 'open'
  | 'rough'
  | 'ore'
  | 'cliff'
  | 'ore_rich'
  | 'portal';

export interface TileTheme {
  readonly id: TileId;
  readonly renderKind: TileRenderKind;
  readonly baseFill: string;
  readonly altFill: string;
  readonly accentFill: string;
  readonly highlightFill: string;
}

export const TILE_THEMES = {
  [TILE_OPEN]: {
    id: TILE_OPEN,
    renderKind: 'open',
    baseFill: '#0e131b',
    altFill: '#111722',
    accentFill: '#141c28',
    highlightFill: '#182230',
  },
  [TILE_ROUGH]: {
    id: TILE_ROUGH,
    renderKind: 'rough',
    baseFill: '#1c2a22',
    altFill: '#283c31',
    accentFill: '#365041',
    highlightFill: '#4a6855',
  },
  [TILE_ORE]: {
    id: TILE_ORE,
    renderKind: 'ore',
    baseFill: '#1a202a',
    altFill: '#9a5b0c',
    accentFill: '#d98a16',
    highlightFill: '#f5b731',
  },
  [TILE_CLIFF]: {
    id: TILE_CLIFF,
    renderKind: 'cliff',
    baseFill: '#252f3f',
    altFill: '#202938',
    accentFill: '#475a78',
    highlightFill: '#0a0e16',
  },
  [TILE_ORE_RICH]: {
    id: TILE_ORE_RICH,
    renderKind: 'ore_rich',
    baseFill: '#0e2420',
    altFill: '#0f766e',
    accentFill: '#2dd4bf',
    highlightFill: '#fef08a',
  },
  [TILE_PORTAL]: {
    id: TILE_PORTAL,
    renderKind: 'portal',
    baseFill: '#160b29',
    altFill: '#4c1d95',
    accentFill: '#7c3aed',
    highlightFill: '#f43f5e',
  },
} as const satisfies Record<TileId, TileTheme>;

const TILE_THEME_BY_ID: readonly TileTheme[] = [
  TILE_THEMES[TILE_OPEN],
  TILE_THEMES[TILE_ROUGH],
  TILE_THEMES[TILE_ORE],
  TILE_THEMES[TILE_CLIFF],
  TILE_THEMES[TILE_ORE_RICH],
  TILE_THEMES[TILE_PORTAL],
];

export function getTileTheme(tileId: number): TileTheme {
  return TILE_THEME_BY_ID[tileId] ?? TILE_THEMES[TILE_CLIFF];
}

export const TERRAIN_FRAME_THEME = {
  borderStroke: '#2b384a',
  borderWidth: 1,
  cliffEdgeBevelPx: 3,
  cliffEdgeCrestPx: 1,
  cliffEdgeCrestFill: '#61799e',
  cliffEdgeShadowPx: 4,
  cliffEdgeOverhangFill: '#35445c',
  oreVeinInsetPx: 3,
  richOreInsetPx: 2,
  portalRimInsetPx: 2,
  portalCoreInsetPx: 5,
} as const;

export const BACKDROP_THEME = {
  bleedPx: 2048,
  farFill: 0x151c27,
  midBandMarginPx: 280,
  midFill: 0x1b2331,
  nearBandMarginPx: 96,
  nearFill: 0x202938,
  rimBandMarginPx: 24,
  rimFill: 0x252f3f,
  contourStrokeColor: 0x334155,
  contourStrokeAlpha: 0.14,
} as const;

export const CORE_BAR_THEME = {
  extraWidthPx: 14,
  heightPx: 8,
  gapAboveCorePx: 4,
  borderWidthPx: 1.2,
  trackFill: 0x0a0d12,
  trackAlpha: 0.95,
  trackBorder: 0x3b4c66,
  healthyFill: 0x34d2f7,
  warnFill: 0xf5b731,
  criticalFill: 0xf43f5e,
  warnRatio: 0.65,
  criticalRatio: SIM_TUNING.coreCriticalRatioPct / 100,
  tickColor: 0x0a0d12,
  tickAlpha: 0.72,
  anchorTickLengthPx: 4,
} as const;

export type BuildingShapeKind =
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

export interface BuildingPalette {
  readonly border: string;
  readonly fill: string;
  readonly accent: string;
  readonly core: string;
}

export interface BuildingTheme {
  readonly shape: BuildingShapeKind;
  readonly healthy: BuildingPalette;
  readonly damaged: BuildingPalette;
  readonly critical: BuildingPalette;
  readonly draining: BuildingPalette;
  readonly unpowered: BuildingPalette;
}

const EMPTY_PALETTE: BuildingPalette = {
  border: '#000000',
  fill: '#000000',
  accent: '#000000',
  core: '#000000',
} as const;

const SHARED_DRAINING_PALETTE: BuildingPalette = {
  border: '#451a03',
  fill: '#b45309',
  accent: '#fbbf24',
  core: '#fef3c7',
} as const;

const SHARED_UNPOWERED_PALETTE: BuildingPalette = {
  border: '#0f172a',
  fill: '#334155',
  accent: '#475569',
  core: '#64748b',
} as const;

export const BUILDING_THEMES = {
  [BUILDING_NONE]: {
    shape: 'none',
    healthy: EMPTY_PALETTE,
    damaged: EMPTY_PALETTE,
    critical: EMPTY_PALETTE,
    draining: EMPTY_PALETTE,
    unpowered: EMPTY_PALETTE,
  },
  [BUILDING_CORE]: {
    shape: 'core',
    healthy: {
      border: '#082f49',
      fill: '#0ea5e9',
      accent: '#7dd3fc',
      core: '#bae6fd',
    },
    damaged: {
      border: '#082f49',
      fill: '#0ea5e9',
      accent: '#7dd3fc',
      core: '#bae6fd',
    },
    critical: {
      border: '#4c0519',
      fill: '#f43f5e',
      accent: '#fda4af',
      core: '#fecdd3',
    },
    draining: {
      border: '#082f49',
      fill: '#0ea5e9',
      accent: '#7dd3fc',
      core: '#bae6fd',
    },
    unpowered: {
      border: '#1e293b',
      fill: '#475569',
      accent: '#94a3b8',
      core: '#cbd5e1',
    },
  },
  [BUILDING_WALL]: {
    shape: 'wall',
    healthy: {
      border: '#1f364d',
      fill: '#4d7aa6',
      accent: '#7eb2e0',
      core: '#7eb2e0',
    },
    damaged: {
      border: '#451a03',
      fill: '#c27011',
      accent: '#fbbf24',
      core: '#fbbf24',
    },
    critical: {
      border: '#450a0a',
      fill: '#b91c1c',
      accent: '#f87171',
      core: '#f87171',
    },
    draining: {
      border: '#1f364d',
      fill: '#4d7aa6',
      accent: '#7eb2e0',
      core: '#7eb2e0',
    },
    unpowered: {
      border: '#1f364d',
      fill: '#4d7aa6',
      accent: '#7eb2e0',
      core: '#7eb2e0',
    },
  },
  [BUILDING_PYLON]: {
    shape: 'pylon',
    healthy: {
      border: '#1e1b4b',
      fill: '#6366f1',
      accent: '#67e8f9',
      core: '#ecfeff',
    },
    damaged: {
      border: '#312e81',
      fill: '#818cf8',
      accent: '#fde047',
      core: '#fef9c3',
    },
    critical: {
      border: '#450a0a',
      fill: '#dc2626',
      accent: '#fca5a5',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
  [BUILDING_EXTRACTOR]: {
    shape: 'extractor',
    healthy: {
      border: '#451a03',
      fill: '#d97706',
      accent: '#facc15',
      core: '#fef08a',
    },
    damaged: {
      border: '#451a03',
      fill: '#b45309',
      accent: '#fb923c',
      core: '#fed7aa',
    },
    critical: {
      border: '#450a0a',
      fill: '#b91c1c',
      accent: '#f87171',
      core: '#fecaca',
    },
    draining: {
      border: '#451a03',
      fill: '#92400e',
      accent: '#f59e0b',
      core: '#fde68a',
    },
    unpowered: {
      border: '#1c1917',
      fill: '#3f3f46',
      accent: '#52525b',
      core: '#71717a',
    },
  },
  [BUILDING_TURRET_PULSE]: {
    shape: 'turret_pulse',
    healthy: {
      border: '#064e3b',
      fill: '#10b981',
      accent: '#6ee7b7',
      core: '#ecfdf5',
    },
    damaged: {
      border: '#065f46',
      fill: '#059669',
      accent: '#fde047',
      core: '#fef9c3',
    },
    critical: {
      border: '#450a0a',
      fill: '#dc2626',
      accent: '#f87171',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
  [BUILDING_TURRET_GATLING]: {
    shape: 'turret_gatling',
    healthy: {
      border: '#713f12',
      fill: '#eab308',
      accent: '#fef08a',
      core: '#fefce8',
    },
    damaged: {
      border: '#78350f',
      fill: '#d97706',
      accent: '#fde047',
      core: '#fef9c3',
    },
    critical: {
      border: '#450a0a',
      fill: '#dc2626',
      accent: '#f87171',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
  [BUILDING_TURRET_MORTAR]: {
    shape: 'turret_mortar',
    healthy: {
      border: '#431407',
      fill: '#ea580c',
      accent: '#fdba74',
      core: '#fff7ed',
    },
    damaged: {
      border: '#7c2d12',
      fill: '#c2410c',
      accent: '#fed7aa',
      core: '#ffedd5',
    },
    critical: {
      border: '#450a0a',
      fill: '#dc2626',
      accent: '#f87171',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
  [BUILDING_TURRET_LASER]: {
    shape: 'turret_laser',
    healthy: {
      border: '#4c0519',
      fill: '#e11d48',
      accent: '#fda4af',
      core: '#fff1f2',
    },
    damaged: {
      border: '#881337',
      fill: '#be123c',
      accent: '#fecdd3',
      core: '#ffe4e6',
    },
    critical: {
      border: '#450a0a',
      fill: '#991b1b',
      accent: '#fca5a5',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
  [BUILDING_TURRET_ARC]: {
    shape: 'turret_arc',
    healthy: {
      border: '#164e63',
      fill: '#06b6d4',
      accent: '#67e8f9',
      core: '#ecfeff',
    },
    damaged: {
      border: '#155e75',
      fill: '#0891b2',
      accent: '#a5f3fc',
      core: '#cffafe',
    },
    critical: {
      border: '#450a0a',
      fill: '#dc2626',
      accent: '#f87171',
      core: '#fee2e2',
    },
    draining: SHARED_DRAINING_PALETTE,
    unpowered: SHARED_UNPOWERED_PALETTE,
  },
} as const satisfies Record<BuildingId, BuildingTheme>;

const BUILDING_THEME_BY_ID: readonly BuildingTheme[] = [
  BUILDING_THEMES[BUILDING_NONE],
  BUILDING_THEMES[BUILDING_CORE],
  BUILDING_THEMES[BUILDING_WALL],
  BUILDING_THEMES[BUILDING_PYLON],
  BUILDING_THEMES[BUILDING_EXTRACTOR],
  BUILDING_THEMES[BUILDING_TURRET_PULSE],
  BUILDING_THEMES[BUILDING_TURRET_GATLING],
  BUILDING_THEMES[BUILDING_TURRET_MORTAR],
  BUILDING_THEMES[BUILDING_TURRET_LASER],
  BUILDING_THEMES[BUILDING_TURRET_ARC],
];

export function getBuildingTheme(id: number): BuildingTheme {
  return BUILDING_THEME_BY_ID[id] ?? BUILDING_THEMES[BUILDING_NONE];
}

export type FxRenderKind = 'bolt' | 'beam' | 'arc' | 'mortar' | 'ring' | 'burst';

export interface FxStyleTheme {
  readonly id: FxKindId;
  readonly renderKind: FxRenderKind;
  readonly primaryColor: number;
  readonly coreColor: number;
  readonly lineWidth: number;
  readonly coreWidth: number;
  readonly headRadius: number;
  readonly impactRadius: number;
  readonly durationMs: number;
  readonly alpha: number;
}

export const FX_THEMES = {
  [FX_KIND_PULSE]: {
    id: FX_KIND_PULSE,
    renderKind: 'bolt',
    primaryColor: 0x34d399,
    coreColor: 0xecfdf5,
    lineWidth: 2.2,
    coreWidth: 1.0,
    headRadius: 2.8,
    impactRadius: 4.5,
    durationMs: 220,
    alpha: 0.95,
  },
  [FX_KIND_GATLING]: {
    id: FX_KIND_GATLING,
    renderKind: 'bolt',
    primaryColor: 0xfacc15,
    coreColor: 0xfefce8,
    lineWidth: 1.5,
    coreWidth: 0.8,
    headRadius: 1.8,
    impactRadius: 2.8,
    durationMs: 140,
    alpha: 0.9,
  },
  [FX_KIND_MORTAR]: {
    id: FX_KIND_MORTAR,
    renderKind: 'mortar',
    primaryColor: 0xfb923c,
    coreColor: 0xfef08a,
    lineWidth: 2.4,
    coreWidth: 1.2,
    headRadius: 3.4,
    impactRadius: 18,
    durationMs: 420,
    alpha: 0.92,
  },
  [FX_KIND_LASER]: {
    id: FX_KIND_LASER,
    renderKind: 'beam',
    primaryColor: 0xf43f5e,
    coreColor: 0xfff1f2,
    lineWidth: 3.8,
    coreWidth: 1.5,
    headRadius: 3.2,
    impactRadius: 5.5,
    durationMs: 320,
    alpha: 0.96,
  },
  [FX_KIND_ARC]: {
    id: FX_KIND_ARC,
    renderKind: 'arc',
    primaryColor: 0x22d3ee,
    coreColor: 0xe0f2fe,
    lineWidth: 2.2,
    coreWidth: 1.0,
    headRadius: 2.4,
    impactRadius: 7.0,
    durationMs: 300,
    alpha: 0.95,
  },
  [FX_KIND_KILL_POP]: {
    id: FX_KIND_KILL_POP,
    renderKind: 'burst',
    primaryColor: 0xfb923c,
    coreColor: 0xfef08a,
    lineWidth: 1.8,
    coreWidth: 1.2,
    headRadius: 2.2,
    impactRadius: 11,
    durationMs: 240,
    alpha: 0.92,
  },
  [FX_KIND_BUILDING_HIT]: {
    id: FX_KIND_BUILDING_HIT,
    renderKind: 'burst',
    primaryColor: 0xfbbf24,
    coreColor: 0xfef3c7,
    lineWidth: 1.6,
    coreWidth: 1.0,
    headRadius: 2.0,
    impactRadius: 8.5,
    durationMs: 180,
    alpha: 0.88,
  },
  [FX_KIND_BUILDING_DESTROYED]: {
    id: FX_KIND_BUILDING_DESTROYED,
    renderKind: 'burst',
    primaryColor: 0xf97316,
    coreColor: 0xfef08a,
    lineWidth: 2.4,
    coreWidth: 1.4,
    headRadius: 3.0,
    impactRadius: 20,
    durationMs: 380,
    alpha: 0.95,
  },
  [FX_KIND_CORE_HIT]: {
    id: FX_KIND_CORE_HIT,
    renderKind: 'ring',
    primaryColor: 0xf43f5e,
    coreColor: 0xffe4e6,
    lineWidth: 3.2,
    coreWidth: 1.6,
    headRadius: 4.0,
    impactRadius: 36,
    durationMs: 460,
    alpha: 0.96,
  },
  [FX_KIND_PYLON_SEVERED]: {
    id: FX_KIND_PYLON_SEVERED,
    renderKind: 'burst',
    primaryColor: 0xf59e0b,
    coreColor: 0xfef3c7,
    lineWidth: 2.6,
    coreWidth: 1.4,
    headRadius: 3.2,
    impactRadius: 26,
    durationMs: 460,
    alpha: 0.96,
  },
  [FX_KIND_WAVE_BURST]: {
    id: FX_KIND_WAVE_BURST,
    renderKind: 'ring',
    primaryColor: 0xf43f5e,
    coreColor: 0xfde047,
    lineWidth: 2.8,
    coreWidth: 1.4,
    headRadius: 4.0,
    impactRadius: 44,
    durationMs: 560,
    alpha: 0.94,
  },
} as const satisfies Record<FxKindId, FxStyleTheme>;

const FX_THEME_BY_ID: readonly FxStyleTheme[] = [
  FX_THEMES[FX_KIND_PULSE],
  FX_THEMES[FX_KIND_GATLING],
  FX_THEMES[FX_KIND_MORTAR],
  FX_THEMES[FX_KIND_LASER],
  FX_THEMES[FX_KIND_ARC],
  FX_THEMES[FX_KIND_KILL_POP],
  FX_THEMES[FX_KIND_BUILDING_HIT],
  FX_THEMES[FX_KIND_BUILDING_DESTROYED],
  FX_THEMES[FX_KIND_CORE_HIT],
  FX_THEMES[FX_KIND_PYLON_SEVERED],
  FX_THEMES[FX_KIND_WAVE_BURST],
];

export const JUICE_THEME = {
  /** Persistent localStorage key for visual camera shake preference. */
  shakeStorageKey: 'pylonfall.visual.shakeEnabled',
  /** Linear trauma decay rate per second (1.0 -> 0.0 in ~0.6s). */
  traumaDecayPerSec: 1.65,
  /** Maximum visual container offset in CSS pixels at trauma = 1.0 (scales by trauma^2). */
  maxShakeOffsetPx: 11,
  shakeFreqXRadPerMs: 0.053,
  shakeFreqYRadPerMs: 0.067,
  shakeFreqX2RadPerMs: 0.113,
  shakeFreqY2RadPerMs: 0.097,
  mortarTrauma: 0.12,
  buildingDestroyedTrauma: 0.28,
  pylonSeveredTrauma: 0.30,
  coreHitTrauma: 0.42,
  coreVignetteDurationMs: 520,
  coreVignetteColor: 0xf43f5e,
  coreVignetteMaxAlpha: 0.38,
  coreVignetteBorderPx: 36,
  pylonAlertDurationMs: 2600,
} as const;

export function getFxTheme(kind: number): FxStyleTheme {
  return FX_THEME_BY_ID[kind] ?? FX_THEMES[FX_KIND_PULSE];
}

export const FX_RENDER_CONFIG = {
  maxActiveFx: 512,
  boltTailRatio: 0.35,
  mortarArcHeightRatio: 0.22,
  mortarMinArcPx: 8,
  mortarBlastSplitT: 0.55,
  arcJitterPx: 5.5,
  slowHaloColor: 0x38bdf8,
  slowHaloAlpha: 0.55,
  slowHaloRadiusPx: 6.5,
  slowHaloStrokeWidth: 1.2,
  maxSlowMarkers: 96,
} as const;

export const POWER_OVERLAY_THEME = {
  linkColor: 0x34d2f7,
  linkAlpha: 0.68,
  linkWidth: 1.75,
  nodeDotColor: 0xa5f3fc,
  nodeDotRadius: 2.4,
  nodeDotAlpha: 0.88,
  rangeRingColor: 0x34d2f7,
  rangeRingAlpha: 0.58,
  rangeRingWidth: 1.4,
  turretRangeRingColor: 0x34d399,
  turretRangeRingAlpha: 0.52,
  turretRangeRingWidth: 1.4,
  capacitorBgFill: '#0f172a',
  capacitorBarFill: '#fbbf24',
  unpoweredDimOverlay: 'rgba(9, 13, 22, 0.45)',
  unpoweredSlashColor: '#f43f5e',
} as const;

export interface PlayerSlotTheme {
  readonly slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  readonly label: string;
  readonly hex: string;
  readonly color: number;
}

export const PLAYER_SLOT_THEMES = [
  { slot: 1, label: 'Cyan', hex: '#34d2f7', color: 0x34d2f7 },
  { slot: 2, label: 'Amber', hex: '#f59e0b', color: 0xf59e0b },
  { slot: 3, label: 'Emerald', hex: '#34d399', color: 0x34d399 },
  { slot: 4, label: 'Violet', hex: '#c084fc', color: 0xc084fc },
  { slot: 5, label: 'Coral', hex: '#fb7185', color: 0xfb7185 },
  { slot: 6, label: 'Lime', hex: '#a3e635', color: 0xa3e635 },
  { slot: 7, label: 'Tangerine', hex: '#fb923c', color: 0xfb923c },
  { slot: 8, label: 'Magenta', hex: '#f472b6', color: 0xf472b6 },
] as const satisfies readonly PlayerSlotTheme[];

export function getPlayerSlotTheme(slot: number): PlayerSlotTheme {
  const safeIdx =
    (((Math.max(1, Math.trunc(slot)) - 1) % PLAYER_SLOT_THEMES.length) +
      PLAYER_SLOT_THEMES.length) %
    PLAYER_SLOT_THEMES.length;
  return PLAYER_SLOT_THEMES[safeIdx] ?? PLAYER_SLOT_THEMES[0];
}

export const CURSOR_THEME = {
  placeValidColor: 0x34d2f7,
  placeUnpoweredColor: 0xf59e0b,
  placeInvalidColor: 0xf43f5e,
  placeInspectOccupiedColor: 0x94a3b8,
  removeValidColor: 0xf87171,
  removeInvalidColor: 0x64748b,
  strokeWidth: 1.5,
  strokeAlpha: 0.95,
  ghostValidAlpha: 0.62,
  ghostUnpoweredAlpha: 0.56,
  ghostInvalidAlpha: 0.42,
  previewInboundColor: 0x34d2f7,
  previewInboundAlpha: 0.92,
  previewOutboundColor: 0x2dd4bf,
  previewOutboundAlpha: 0.94,
  previewLinkWidth: 1.9,
  previewDashPx: 5,
  previewGapPx: 4,
  previewNodeRadius: 3.0,
  previewWakeRingRadius: 10.5,
  unpoweredRingRadius: 12.5,
  unpoweredRingWidth: 2.0,
  unpoweredRingAlpha: 0.92,
  invalidCrossInsetPx: 3.5,
  rejectFlashDurationMs: 260,
  rejectFeedbackDurationMs: 1200,
  rejectFlashExpandPx: 3.5,
  rejectFlashColor: 0xfb7185,
  pendingPlaceColor: 0x34d2f7,
  pendingRemoveColor: 0xf87171,
  pendingGhostAlpha: 0.56,
  pendingStrokeWidth: 1.5,
  pendingStrokeAlpha: 0.92,
  pendingCornerPipPx: 4.0,
  teammateIdleHoldMs: 3200,
  teammateIdleFadeMs: 1200,
  teammateStrokeWidth: 1.5,
  teammateCornerArmPx: 4.5,
  teammateGhostAlpha: 0.34,
  placementFlashDurationMs: 1000,
  placementFlashMaxExpandPx: 4.0,
  keyboardReticleColor: 0xf8fafc,
} as const;

export const OPENING_PREVIEW_STYLE = {
  ringColor: 0xf5b731,
  ringMinRadiusPx: 25,
  ringMaxRadiusPx: 33,
  pulseSpeedRadPerMs: 0.0024,
  pathGuideColor: 0xf5b731,
  pathGuideAlpha: 0.24,
  pathGuideWidth: 1.4,
  chevronColor: 0xf5b731,
  chevronHighlightColor: 0xfef08a,
  chevronAlpha: 0.62,
  chevronSizePx: 5.5,
  chevronStrokeWidth: 1.8,
  chevronSpeedCyclesPerSec: 0.85,
  chevronCountPerPortal: 4,
} as const;

export const TELEGRAPH_THEME = {
  idleRingColor: 0x7c3aed,
  idleInnerColor: 0x8b5cf6,
  idleCoreColor: 0xa78bfa,
  idleOuterRadiusPx: 22,
  idleInnerRadiusPx: 14,
  idleOuterAlpha: 0.52,
  idleInnerAlpha: 0.68,
  idlePulseSpeedRadPerMs: 0.0028,
  idleRotateSpeedRadPerMs: 0.0009,
  activeRingColor: 0xf43f5e,
  activeAccentColor: 0xf97316,
  activeCoreColor: 0xfde047,
  activeOuterRadiusMinPx: 18,
  activeOuterRadiusMaxPx: 38,
  activePulsePeriodMs: 1100,
  activeRotateSpeedRadPerMs: 0.0026,
  starterOreRingColor: 0xf5b731,
  starterOreHighlightColor: 0xfef08a,
  starterOreMinRadiusPx: 9.5,
  starterOreMaxRadiusPx: 13.5,
  starterOrePulseSpeedRadPerMs: 0.0034,
  pathGuideColor: 0xf97316,
  pathGuideAlpha: 0.3,
  pathGuideWidth: 1.6,
  chevronColor: 0xf43f5e,
  chevronHighlightColor: 0xfde047,
  chevronAlpha: 0.92,
  chevronSizePx: 6.5,
  chevronStrokeWidth: 2.2,
  chevronSpeedCyclesPerSec: 1.6,
  chevronCountPerPortal: 5,
  edgeArrowFillColor: 0xf43f5e,
  edgeArrowStrokeColor: 0xfde047,
  edgeArrowCoreColor: 0xfff7ed,
  edgeArrowSizePx: 13,
  edgeArrowMarginX: 34,
  edgeArrowMarginTop: 88,
  edgeArrowMarginBottom: 96,
  edgeArrowHudPadding: 20,
} as const;

export function hexColorToNumber(hex: string): number {
  const cleaned = hex.startsWith('#') ? hex.slice(1) : hex;
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isFinite(parsed) ? parsed : 0xffffff;
}
