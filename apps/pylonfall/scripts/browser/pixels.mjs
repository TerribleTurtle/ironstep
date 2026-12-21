import {
  countPixelsInBoxCss,
  countPixelsNearCss,
  decodePng,
  findMatchingPoint,
  samplePixel,
} from '../../../../scripts/browser/pngPixels.mjs';

export { countPixelsInBoxCss, countPixelsNearCss, decodePng, samplePixel };

// Color predicates matching PixiSwarmRenderer theme.ts palette
export const isCoreCyan = ({ r, g, b }) => b >= 180 && g >= 130 && r <= 200 && b - r >= 25;
// Full-HP wall fill (#4d7aa6) & bevel (#7eb2e0); excludes bright sky-blue hover outline (#38bdf8, b>=220)
export const isWallBlue = ({ r, g, b }) =>
  b >= 115 && b <= 235 && g >= 85 && g <= 190 && r >= 55 && r <= 145 && b - r >= 22;
// Powered Relay Pylon indigo/cyan beacon (#6366f1 / #67e8f9)
export const isPylonIndigo = ({ r, g, b }) => b >= 195 && r >= 75 && r <= 235 && b - g >= 20;
// Powered Pulse Turret emerald (#10b981 / #6ee7b7) & pulse bolt FX (#34d399)
export const isPulseEmerald = ({ r, g, b }) => g >= 145 && r <= 130 && b >= 90 && g - r >= 45;
// Enemy archetypes sharing the single procedural atlas:
// Swarmer (#f97316 orange), Armored Breaker (#dc2626 crimson), Runner (#d946ef magenta)
export const isUnitEmber = ({ r, g, b }) => r >= 185 && g >= 70 && g <= 195 && b <= 75;
export const isUnitBreaker = ({ r, g, b }) => r >= 165 && g <= 65 && b <= 75 && r - g >= 105;
export const isUnitRunner = ({ r, g, b }) =>
  r >= 155 && b >= 165 && g <= 140 && r - g >= 45 && b - g >= 55;
export const isOpenTerrain = ({ r, g, b }) => r <= 36 && g <= 46 && b <= 58;
export const isRoughTerrain = ({ r, g, b }) =>
  r >= 20 && r <= 82 && g >= 35 && g <= 112 && b >= 25 && b <= 92 && g > b && g > r;
export const isBuildableFloor = (px) => isOpenTerrain(px) || isRoughTerrain(px);
// Spawn Portal pad & idle pulsing ultraviolet/indigo beacon (#4c1d95 / #7c3aed / #8b5cf6 / #a78bfa)
export const isPortalViolet = ({ r, g, b }) =>
  b >= 130 && r >= 70 && b - g >= 45 && r - g >= 18;
// Starter Ore Vein amber crystals (#d98a16 / #f5b731)
export const isStarterOreAmber = ({ r, g, b }) =>
  r >= 170 && g >= 110 && g <= 220 && b <= 95 && r - b >= 95;
// Live cyan dashed power-link preview (#34d2f7 / #38bdf8) between Core/Pylon and hovered building
export const isPowerPreviewCyan = ({ r, g, b }) =>
  b >= 150 && g >= 115 && r <= 135 && b - r >= 45;

export function findOpenTerrainPoint(png, cssW, cssH, candidates, predicate = isOpenTerrain) {
  return findMatchingPoint(png, cssW, cssH, candidates, predicate, {
    radiusCssPx: 8,
    minMatchRatio: 0.92,
  });
}
