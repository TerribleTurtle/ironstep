import {
  BUILDING_CORE,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET,
  BUILDING_WALL,
} from '../sim/config.ts';
import type { BuildingId } from '../sim/config.ts';

export const TILE_PX = 16 as const;
export const OFF_SCREEN_COORD = -1_000_000 as const;

export const CAMERA_THEME = {
  backgroundHex: '#0b0f17',
  minZoom: 0.25,
  maxZoom: 4.0,
  defaultZoom: 0.7,
  fitZoomMargin: 0.92,
  fitZoomMax: 1.1,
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
  damageMidRatio: 0.7,
  damageCriticalRatio: 0.35,
  coreCriticalRatio: 0.35,
} as const;

export const UNIT_ATLAS_THEME = {
  canvasWidth: 64,
  canvasHeight: 32,
  slotSize: 32,
  unitScaleRatio: 0.78,
  swarmer: {
    centerX: 16,
    centerY: 16,
    outerRadius: 11,
    outerFill: '#3b0d14',
    diamondHalf: 8,
    diamondTip: 9,
    bodyFill: '#f97316',
    coreRadius: 3.8,
    coreFill: '#fef08a',
  },
  breaker: {
    centerX: 48,
    centerY: 16,
    outerRadius: 12,
    outerFill: '#450a0a',
    bodyRadius: 8.5,
    bodyFill: '#ef4444',
    coreRadius: 3.5,
    coreFill: '#fecaca',
  },
} as const;

export const TERRAIN_THEME = {
  openEvenFill: '#131b26',
  openOddFill: '#101620',
  borderStroke: '#263549',
  borderWidth: 2,
  cliff: {
    baseFill: '#252f3f',
    topHighlight: '#38465d',
    bottomShadow: '#0c1118',
    topHeightPx: 4,
    bottomHeightPx: 3,
  },
  ore: {
    baseFill: '#18202c',
    veinFill: '#b47b19',
    glintFill: '#f5c451',
    veinInsetPx: 3,
  },
  rough: {
    baseFill: '#18221e',
    patchFill: '#23312b',
  },
} as const;

export type BuildingShapeKind = 'none' | 'core' | 'wall' | 'pylon' | 'extractor' | 'turret';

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
    draining: {
      border: '#451a03',
      fill: '#b45309',
      accent: '#fbbf24',
      core: '#fef3c7',
    },
    unpowered: {
      border: '#0f172a',
      fill: '#334155',
      accent: '#475569',
      core: '#64748b',
    },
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
  [BUILDING_TURRET]: {
    shape: 'turret',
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
    draining: {
      border: '#451a03',
      fill: '#b45309',
      accent: '#fbbf24',
      core: '#fef3c7',
    },
    unpowered: {
      border: '#0f172a',
      fill: '#334155',
      accent: '#475569',
      core: '#64748b',
    },
  },
} as const satisfies Record<BuildingId, BuildingTheme>;

const BUILDING_THEME_BY_ID: readonly BuildingTheme[] = [
  BUILDING_THEMES[BUILDING_NONE],
  BUILDING_THEMES[BUILDING_CORE],
  BUILDING_THEMES[BUILDING_WALL],
  BUILDING_THEMES[BUILDING_PYLON],
  BUILDING_THEMES[BUILDING_EXTRACTOR],
  BUILDING_THEMES[BUILDING_TURRET],
];

export function getBuildingTheme(id: number): BuildingTheme {
  return BUILDING_THEME_BY_ID[id] ?? BUILDING_THEMES[BUILDING_NONE];
}

export const POWER_OVERLAY_THEME = {
  linkColor: 0x38bdf8,
  linkAlpha: 0.48,
  linkWidth: 1.5,
  nodeDotColor: 0xa5f3fc,
  nodeDotRadius: 2.2,
  nodeDotAlpha: 0.78,
  rangeRingColor: 0x38bdf8,
  rangeRingAlpha: 0.35,
  rangeRingWidth: 1.25,
  capacitorBgFill: '#0f172a',
  capacitorBarFill: '#fbbf24',
  unpoweredDimOverlay: 'rgba(9, 13, 22, 0.45)',
  unpoweredSlashColor: '#f43f5e',
} as const;

export const CURSOR_THEME = {
  placeValidColor: 0x38bdf8,
  placeInvalidColor: 0xf43f5e,
  removeValidColor: 0xf87171,
  removeInvalidColor: 0x64748b,
  strokeWidth: 1.5,
  strokeAlpha: 0.95,
} as const;
