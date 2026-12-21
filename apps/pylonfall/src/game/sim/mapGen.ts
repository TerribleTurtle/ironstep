import {
  DIR8_DX,
  DIR8_DY,
  clampInt,
  isqrt,
  mulQ10,
} from '@terribleturtles/ironstep/sim';
import { INTEGRATION_UNREACHABLE } from '@terribleturtles/ironstep/spatial';
import { Prng } from '@terribleturtles/ironstep/sim';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_NONE,
  BUILDING_PYLON,
  MAP_GEN_CONFIG,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  PORTAL_FRONT_MASK_EAST,
  PORTAL_FRONT_MASK_NORTH,
  PORTAL_FRONT_MASK_SOUTH,
  PORTAL_FRONT_MASK_WEST,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  getTileDef,
} from './config.ts';
import type { MapLayoutId } from './config.ts';
import { inMapBounds, rebuildTopology } from './state.ts';
import type { SwarmState } from './state.ts';

export const CANYON_ARCHETYPE_CROSS = 0 as const;
export const CANYON_ARCHETYPE_DIAGONAL_X = 1 as const;
export const CANYON_ARCHETYPE_FORKED_TWIN = 2 as const;
export const CANYON_ARCHETYPE_RING_ATOLL = 3 as const;

export type CanyonArchetypeId =
  | typeof CANYON_ARCHETYPE_CROSS
  | typeof CANYON_ARCHETYPE_DIAGONAL_X
  | typeof CANYON_ARCHETYPE_FORKED_TWIN
  | typeof CANYON_ARCHETYPE_RING_ATOLL;

/** Deterministically map a match seed to one of the 4 Sculpted Canyon archetypes (matching PRNG draw 0). */
export function selectCanyonArchetype(seed: number): CanyonArchetypeId {
  const prng = new Prng(seed >>> 0);
  const pick = prng.nextInt(MAP_GEN_CONFIG.canyonArchetypeCount);
  if (pick === CANYON_ARCHETYPE_DIAGONAL_X) return CANYON_ARCHETYPE_DIAGONAL_X;
  if (pick === CANYON_ARCHETYPE_FORKED_TWIN) return CANYON_ARCHETYPE_FORKED_TWIN;
  if (pick === CANYON_ARCHETYPE_RING_ATOLL) return CANYON_ARCHETYPE_RING_ATOLL;
  return CANYON_ARCHETYPE_CROSS;
}

interface CanyonRoughBandAnchor {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly tdx: number;
  readonly tdy: number;
}

interface CanyonLanePlan {
  readonly frontMask: number;
  readonly isVertical: boolean;
  readonly px: number;
  readonly py: number;
  readonly b1x: number;
  readonly b1y: number;
  readonly c2x: number;
  readonly c2y: number;
  readonly chokeW: number;
  readonly bowlW: number;
  readonly roughAnchors: readonly CanyonRoughBandAnchor[];
}

const CARDINAL_FRONT_MASKS: readonly number[] = [
  PORTAL_FRONT_MASK_NORTH,
  PORTAL_FRONT_MASK_EAST,
  PORTAL_FRONT_MASK_SOUTH,
  PORTAL_FRONT_MASK_WEST,
];

function resetWorldLayers(state: SwarmState): void {
  state.buildings.fill(BUILDING_NONE);
  state.buildingHp.fill(0);
  state.buildingMaxHp.fill(0);
  state.buildingCapacitor.fill(0);
  state.buildingCooldown.fill(0);
  state.fxCount = 0;
  state.portalCount = 0;
}

function stampCoreFootprint(state: SwarmState): void {
  const { width, tiles, buildings, buildingHp, buildingMaxHp } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreHalf = state.config.coreHalfExtent;
  const coreMaxHp = state.coreMaxHp > 0xffff ? 0xffff : state.coreMaxHp;

  for (let dy = -coreHalf; dy <= coreHalf; dy++) {
    for (let dx = -coreHalf; dx <= coreHalf; dx++) {
      const tx = cx + dx;
      const ty = cy + dy;
      if (!inMapBounds(state, tx, ty)) continue;
      const cell = ty * width + tx;
      tiles[cell] = TILE_OPEN;
      buildings[cell] = BUILDING_CORE;
      buildingHp[cell] = coreMaxHp;
      buildingMaxHp[cell] = coreMaxHp;
    }
  }
}

function carveDisk(
  state: SwarmState,
  centerX: number,
  centerY: number,
  diameter: number,
  borderWidth: number,
  onlyReplaceCliff = false,
): void {
  const { width, height, tiles } = state;
  const minX = borderWidth;
  const maxX = width - 1 - borderWidth;
  const minY = borderWidth;
  const maxY = height - 1 - borderWidth;

  // Use doubled integer coordinates so both even (4, 6) and odd (5, 7) widths carve symmetrically
  const d = Math.max(1, diameter | 0);
  const halfStart = -Math.trunc((d - 1) / 2);
  const halfEnd = Math.trunc(d / 2);
  const center2X = halfStart + halfEnd;
  const maxRadSq4 = d * d;

  for (let dy = halfStart; dy <= halfEnd; dy++) {
    const ty = centerY + dy;
    if (ty < minY || ty > maxY) continue;
    const ry2 = dy * 2 - center2X;
    const rowOff = ty * width;
    for (let dx = halfStart; dx <= halfEnd; dx++) {
      const tx = centerX + dx;
      if (tx < minX || tx > maxX) continue;
      const rx2 = dx * 2 - center2X;
      if (rx2 * rx2 + ry2 * ry2 <= maxRadSq4) {
        const cell = rowOff + tx;
        if (!onlyReplaceCliff || (tiles[cell] ?? TILE_CLIFF) === TILE_CLIFF) {
          tiles[cell] = TILE_OPEN;
        }
      }
    }
  }
}

function carveTaperedSegment(
  state: SwarmState,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w0: number,
  w1: number,
  borderWidth: number,
  onlyReplaceCliff = false,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.max(Math.abs(dx), Math.abs(dy)) * 2);
  for (let s = 0; s <= steps; s++) {
    const tx = x0 + Math.trunc((dx * s) / steps);
    const ty = y0 + Math.trunc((dy * s) / steps);
    const w = w0 + Math.trunc(((w1 - w0) * s) / steps);
    carveDisk(state, tx, ty, w, borderWidth, onlyReplaceCliff);
  }
}

function stampPortalPads(state: SwarmState): void {
  const { width, tiles, portalCount, portalCoords } = state;
  const padHalf = MAP_GEN_CONFIG.canyonPortalPadHalf;
  for (let p = 0; p < portalCount; p++) {
    const px = portalCoords[p * 2] ?? 0;
    const py = portalCoords[p * 2 + 1] ?? 0;
    for (let dy = -padHalf; dy <= padHalf; dy++) {
      for (let dx = -padHalf; dx <= padHalf; dx++) {
        const tx = px + dx;
        const ty = py + dy;
        if (inMapBounds(state, tx, ty)) {
          tiles[ty * width + tx] = TILE_PORTAL;
        }
      }
    }
  }
}

function isNearAnyPortal(
  state: SwarmState,
  tx: number,
  ty: number,
  minDist: number,
): boolean {
  const { portalCount, portalCoords } = state;
  for (let p = 0; p < portalCount; p++) {
    const px = portalCoords[p * 2] ?? 0;
    const py = portalCoords[p * 2 + 1] ?? 0;
    if (Math.abs(tx - px) <= minDist && Math.abs(ty - py) <= minDist) {
      return true;
    }
  }
  return false;
}

function hasAdjacentOre(state: SwarmState, tx: number, ty: number): boolean {
  const { width, tiles } = state;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = tx + dx;
      const ny = ty + dy;
      if (!inMapBounds(state, nx, ny)) continue;
      if (getTileDef(tiles[ny * width + nx] ?? TILE_CLIFF).isOre) {
        return true;
      }
    }
  }
  return false;
}

function placeStarterOreVeins(state: SwarmState, borderWidth: number): void {
  const { width, height, tiles, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreRelayRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
  const minDist = MAP_GEN_CONFIG.starterOreMinDist;
  const maxDist = Math.min(MAP_GEN_CONFIG.starterOreMaxDist, coreRelayRange);
  const minDistSq = minDist * minDist;
  const maxDistSq = maxDist * maxDist;
  const minCoord = borderWidth + 1;
  const maxCoordX = width - 2 - borderWidth;
  const maxCoordY = height - 2 - borderWidth;

  // Choose 2 opposite/well-separated sectors deterministically for the 2 starter 1x2 veins
  const startSector = prng.nextInt(4);
  const sectorStep = prng.chance(1, 2) ? 2 : 1;

  for (let v = 0; v < MAP_GEN_CONFIG.starterOreVeinCount; v++) {
    const sector = (startSector + v * sectorStep) & 3;
    let placed = false;

    for (let attempt = 0; attempt < 64; attempt++) {
      const sx = sector === 0 || sector === 3 ? -1 : 1;
      const sy = sector === 0 || sector === 1 ? -1 : 1;
      const ox = cx + sx * prng.nextRange(1, maxDist);
      const oy = cy + sy * prng.nextRange(1, maxDist);
      const horiz = prng.chance(1, 2);
      const bx = ox + (horiz ? 1 : 0);
      const by = oy + (horiz ? 0 : 1);

      if (
        ox < minCoord ||
        ox > maxCoordX ||
        oy < minCoord ||
        oy > maxCoordY ||
        bx < minCoord ||
        bx > maxCoordX ||
        by < minCoord ||
        by > maxCoordY
      ) {
        continue;
      }

      const d0Sq = (ox - cx) * (ox - cx) + (oy - cy) * (oy - cy);
      const d1Sq = (bx - cx) * (bx - cx) + (by - cy) * (by - cy);
      if (
        d0Sq < minDistSq ||
        d0Sq > maxDistSq ||
        d1Sq < minDistSq ||
        d1Sq > maxDistSq
      ) {
        continue;
      }

      const c0 = oy * width + ox;
      const c1 = by * width + bx;
      if ((tiles[c0] ?? TILE_CLIFF) !== TILE_OPEN || (tiles[c1] ?? TILE_CLIFF) !== TILE_OPEN) {
        continue;
      }
      if (isNearAnyPortal(state, ox, oy, 3) || isNearAnyPortal(state, bx, by, 3)) {
        continue;
      }
      if (hasAdjacentOre(state, ox, oy) || hasAdjacentOre(state, bx, by)) {
        continue;
      }

      tiles[c0] = TILE_ORE;
      tiles[c1] = TILE_ORE;
      placed = true;
      break;
    }

    if (!placed) {
      // Deterministic fallback at starterOreFallbackDist along a distinct cardinal axis
      const fallbackDist = Math.min(MAP_GEN_CONFIG.starterOreFallbackDist, maxDist);
      const dir = (startSector + v * 2) & 3;
      const ax = clampInt(cx + (DIR8_DX[dir] ?? 0) * fallbackDist, minCoord, maxCoordX - 1);
      const ay = clampInt(cy + (DIR8_DY[dir] ?? 0) * fallbackDist, minCoord, maxCoordY - 1);
      const horiz = dir === 0 || dir === 2;
      const bx = horiz ? ax + 1 : ax;
      const by = horiz ? ay : ay + 1;

      carveDisk(state, ax, ay, 3, borderWidth);
      carveDisk(state, bx, by, 3, borderWidth);
      tiles[ay * width + ax] = TILE_ORE;
      tiles[by * width + bx] = TILE_ORE;
    }
  }
}

function stampRichOrePocket(
  state: SwarmState,
  anchorX: number,
  anchorY: number,
  ox: number,
  oy: number,
  borderWidth: number,
  coreRelayRangeSq: number,
): void {
  const { width, tiles } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;

  carveTaperedSegment(state, anchorX, anchorY, ox, oy, 4, 4, borderWidth, true);
  carveDisk(state, ox, oy, 4, borderWidth, true);

  for (let dy = 0; dy <= MAP_GEN_CONFIG.richOreVeinSpan; dy++) {
    for (let dx = 0; dx <= MAP_GEN_CONFIG.richOreVeinSpan; dx++) {
      const tx = ox + dx;
      const ty = oy + dy;
      const dSq = (tx - cx) * (tx - cx) + (ty - cy) * (ty - cy);
      if (
        inMapBounds(state, tx, ty) &&
        dSq > coreRelayRangeSq &&
        !isNearAnyPortal(state, tx, ty, 2)
      ) {
        tiles[ty * width + tx] = TILE_ORE_RICH;
      }
    }
  }
}

function isValidRichPocketOrigin(
  state: SwarmState,
  candX: number,
  candY: number,
  minDistSq: number,
  maxDistSq: number,
  coreRelayRangeSq: number,
  avoidRough: boolean,
): boolean {
  const { width, tiles } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  for (let dy = 0; dy <= MAP_GEN_CONFIG.richOreVeinSpan; dy++) {
    for (let dx = 0; dx <= MAP_GEN_CONFIG.richOreVeinSpan; dx++) {
      const tx = candX + dx;
      const ty = candY + dy;
      if (!inMapBounds(state, tx, ty)) return false;
      const dSq = (tx - cx) * (tx - cx) + (ty - cy) * (ty - cy);
      if (dSq <= coreRelayRangeSq || dSq < minDistSq || dSq > maxDistSq) {
        return false;
      }
      if (isNearAnyPortal(state, tx, ty, 3)) {
        return false;
      }
      const tile = tiles[ty * width + tx] ?? TILE_CLIFF;
      if (getTileDef(tile).isOre) {
        return false;
      }
      if (avoidRough && tile === TILE_ROUGH) {
        return false;
      }
    }
  }
  return true;
}

function placeRichOrePockets(
  state: SwarmState,
  lanes: readonly CanyonLanePlan[],
  borderWidth: number,
  portalInset: number,
): void {
  const { width, height, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const halfMin = Math.min(cx, cy);
  const coreRelayRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
  const pylonRelayRange = BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles;
  const coreRelayRangeSq = coreRelayRange * coreRelayRange;
  const basinSpan = Math.max(coreRelayRange + 8, halfMin - portalInset);
  const minCoord = borderWidth + 2;
  const maxCoordX = width - 3 - borderWidth;
  const maxCoordY = height - 3 - borderWidth;

  const pocketCount = prng.nextRange(
    MAP_GEN_CONFIG.richOrePocketMin,
    MAP_GEN_CONFIG.richOrePocketMax,
  );
  const innerPocketCount = Math.min(MAP_GEN_CONFIG.richOreInnerPocketCount, pocketCount);

  const laneOrder = [0, 1, 2, 3];
  for (let i = laneOrder.length - 1; i > 0; i--) {
    const j = prng.nextInt(i + 1);
    const tmp = laneOrder[i] ?? 0;
    laneOrder[i] = laneOrder[j] ?? 0;
    laneOrder[j] = tmp;
  }

  // 1. Anchor 2 defended Rich Ore pockets on the Core side of inner chokes (outside Core relay range, 1 Pylon hop)
  for (let p = 0; p < innerPocketCount; p++) {
    const laneIdx = laneOrder[p % lanes.length] ?? 0;
    const lane = lanes[laneIdx];
    if (lane === undefined) continue;

    const vx = lane.c2x - cx;
    const vy = lane.c2y - cy;
    const chokeDist = isqrt(vx * vx + vy * vy) || 1;
    const minInnerDist = coreRelayRange + 2;
    const maxInnerDist = Math.max(
      minInnerDist + 2,
      Math.min(chokeDist - 2, coreRelayRange + pylonRelayRange),
    );
    const minInnerDistSq = minInnerDist * minInnerDist;
    const maxInnerDistSq = maxInnerDist * maxInnerDist;

    // Perpendicular unit vector scaled by chokeDist: (-vy, vx)
    const neckX = cx + Math.trunc((vx * 65) / 100);
    const neckY = cy + Math.trunc((vy * 65) / 100);
    const sideBase = prng.chance(1, 2) ? 1 : -1;
    let ox = neckX;
    let oy = neckY;
    let found = false;

    for (let attempt = 0; attempt < 40; attempt++) {
      const side = attempt < 20 ? sideBase : -sideBase;
      const radialDist = prng.nextRange(minInnerDist + 1, Math.max(minInnerDist + 1, maxInnerDist - 1));
      const latOffset = prng.nextRange(2, Math.max(3, Math.trunc(lane.chokeW / 2) + 3));
      const baseX = cx + Math.trunc((vx * radialDist) / chokeDist);
      const baseY = cy + Math.trunc((vy * radialDist) / chokeDist);
      const perpX = Math.trunc((-vy * side * latOffset) / chokeDist);
      const perpY = Math.trunc((vx * side * latOffset) / chokeDist);
      const candX = clampInt(baseX + perpX, minCoord, maxCoordX);
      const candY = clampInt(baseY + perpY, minCoord, maxCoordY);

      if (
        isValidRichPocketOrigin(
          state,
          candX,
          candY,
          minInnerDistSq,
          maxInnerDistSq,
          coreRelayRangeSq,
          true,
        )
      ) {
        ox = candX;
        oy = candY;
        found = true;
        break;
      }
    }

    if (!found) {
      const targetDist = clampInt(
        Math.trunc((minInnerDist + maxInnerDist) / 2),
        coreRelayRange + 2,
        Math.max(coreRelayRange + 2, maxInnerDist - 1),
      );
      ox = clampInt(cx + Math.trunc((vx * targetDist) / chokeDist), minCoord, maxCoordX);
      oy = clampInt(cy + Math.trunc((vy * targetDist) / chokeDist), minCoord, maxCoordY);
    }

    stampRichOrePocket(state, neckX, neckY, ox, oy, borderWidth, coreRelayRangeSq);
  }

  // 2. Anchor 1-2 high-risk Rich Ore pockets beside outer expansion bowls (past inner chokes)
  const minOuterDist = Math.max(
    coreRelayRange + 6,
    Math.trunc((basinSpan * MAP_GEN_CONFIG.richOreMinSpanPct) / 100),
  );
  const maxPylonHops = basinSpan <= 40 ? 2 : 3;
  const maxOuterDist = Math.max(
    minOuterDist + 5,
    Math.min(
      Math.trunc((basinSpan * MAP_GEN_CONFIG.richOreMaxSpanPct) / 100),
      coreRelayRange + pylonRelayRange * maxPylonHops - 2,
    ),
  );
  const minOuterDistSq = minOuterDist * minOuterDist;
  const maxOuterDistSq = maxOuterDist * maxOuterDist;

  for (let p = innerPocketCount; p < pocketCount; p++) {
    const laneIdx = laneOrder[p % lanes.length] ?? 0;
    const lane = lanes[laneIdx];
    if (lane === undefined) continue;

    const sideBase = (p & 1) === 0 ? 1 : -1;
    let ox = lane.b1x;
    let oy = lane.b1y;
    let found = false;

    for (let attempt = 0; attempt < 36; attempt++) {
      const side = attempt < 18 ? sideBase : -sideBase;
      const latOffset = Math.trunc(lane.bowlW / 2) + prng.nextRange(0, 3);
      const alongJitter = prng.nextRange(-3, 3);
      const candX = clampInt(
        lane.b1x + (lane.isVertical ? side * latOffset : alongJitter),
        minCoord,
        maxCoordX,
      );
      const candY = clampInt(
        lane.b1y + (lane.isVertical ? alongJitter : side * latOffset),
        minCoord,
        maxCoordY,
      );

      if (
        isValidRichPocketOrigin(
          state,
          candX,
          candY,
          minOuterDistSq,
          maxOuterDistSq,
          coreRelayRangeSq,
          true,
        )
      ) {
        ox = candX;
        oy = candY;
        found = true;
        break;
      }
    }

    if (!found) {
      const vx = lane.b1x - cx;
      const vy = lane.b1y - cy;
      const vLen = isqrt(vx * vx + vy * vy) || 1;
      const targetDist = clampInt(
        Math.trunc((minOuterDist + maxOuterDist) / 2),
        coreRelayRange + 6,
        maxOuterDist - 1,
      );
      ox = clampInt(cx + Math.trunc((vx * targetDist) / vLen), minCoord, maxCoordX);
      oy = clampInt(cy + Math.trunc((vy * targetDist) / vLen), minCoord, maxCoordY);
    }

    stampRichOrePocket(state, lane.b1x, lane.b1y, ox, oy, borderWidth, coreRelayRangeSq);
  }
}

function paintChokeRoughBands(
  state: SwarmState,
  lanes: readonly CanyonLanePlan[],
): void {
  const { width, tiles } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreClear = state.config.coreHalfExtent + 3;
  const bandHalfLen = MAP_GEN_CONFIG.canyonRoughBandHalfLen;
  const sweepExtra = MAP_GEN_CONFIG.canyonRoughSweepExtra;

  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i];
    if (lane === undefined) continue;

    for (let a = 0; a < lane.roughAnchors.length; a++) {
      const anchor = lane.roughAnchors[a];
      if (anchor === undefined) continue;

      const tLen = isqrt(anchor.tdx * anchor.tdx + anchor.tdy * anchor.tdy) || 1;
      const acrossMax = Math.trunc(anchor.width / 2) + sweepExtra;
      const boxR = acrossMax + bandHalfLen + 1;

      for (let dy = -boxR; dy <= boxR; dy++) {
        const ty = anchor.y + dy;
        for (let dx = -boxR; dx <= boxR; dx++) {
          const tx = anchor.x + dx;
          if (!inMapBounds(state, tx, ty)) continue;
          const cell = ty * width + tx;
          if ((tiles[cell] ?? TILE_CLIFF) !== TILE_OPEN) continue;
          if (Math.abs(tx - cx) <= coreClear && Math.abs(ty - cy) <= coreClear) {
            continue;
          }
          if (isNearAnyPortal(state, tx, ty, 2)) {
            continue;
          }

          const along = Math.trunc((dx * anchor.tdx + dy * anchor.tdy) / tLen);
          const across = Math.trunc((-dx * anchor.tdy + dy * anchor.tdx) / tLen);
          if (Math.abs(along) <= bandHalfLen && Math.abs(across) <= acrossMax) {
            tiles[cell] = TILE_ROUGH;
          }
        }
      }
    }
  }
}

function placeCardinalPortal(
  state: SwarmState,
  laneIdx: number,
  latOffset: number,
  portalInset: number,
  latMargin: number,
): { readonly px: number; readonly py: number } {
  const { width, height, coreTileX: cx, coreTileY: cy } = state;
  let px: number;
  let py: number;
  if (laneIdx === 0) {
    px = clampInt(cx + latOffset, latMargin, width - 1 - latMargin);
    py = portalInset;
  } else if (laneIdx === 1) {
    px = width - 1 - portalInset;
    py = clampInt(cy + latOffset, latMargin, height - 1 - latMargin);
  } else if (laneIdx === 2) {
    px = clampInt(cx + latOffset, latMargin, width - 1 - latMargin);
    py = height - 1 - portalInset;
  } else {
    px = portalInset;
    py = clampInt(cy + latOffset, latMargin, height - 1 - latMargin);
  }
  state.portalCoords[laneIdx * 2] = px;
  state.portalCoords[laneIdx * 2 + 1] = py;
  state.portalFrontMask[laneIdx] = CARDINAL_FRONT_MASKS[laneIdx] ?? PORTAL_FRONT_MASK_NORTH;
  return { px, py };
}

function generateCanyonMap(state: SwarmState): void {
  const { width, height, tiles, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreHalf = state.config.coreHalfExtent;
  const minDim = Math.min(width, height);
  const halfMin = Math.min(cx, cy);

  // Draw 0: deterministically select one of the 4 Sculpted Canyon archetypes
  const archetypePick = prng.nextInt(MAP_GEN_CONFIG.canyonArchetypeCount);

  const borderWidth =
    minDim < 24
      ? 1
      : minDim >= MAP_GEN_CONFIG.canyonLargeBorderThreshold
        ? MAP_GEN_CONFIG.canyonBorderMax
        : MAP_GEN_CONFIG.canyonBorderMin;

  // 1. Fill full arena with cliff bedrock (automatic cliff border & quadrant ridges)
  tiles.fill(TILE_CLIFF);

  // 2. Carve central Core Plaza (scales smoothly on 80x80 / 128x128 / 192x192)
  const plazaExtra = Math.trunc(
    Math.max(0, minDim - MAP_GEN_CONFIG.canyonBaseDimension) /
      MAP_GEN_CONFIG.canyonPlazaScaleDivisor,
  );
  const plazaPadding = clampInt(
    MAP_GEN_CONFIG.canyonPlazaBasePadding + plazaExtra,
    MAP_GEN_CONFIG.canyonPlazaBasePadding,
    MAP_GEN_CONFIG.canyonPlazaMaxPadding,
  );
  const plazaRadius = Math.max(
    coreHalf + 2,
    Math.min(coreHalf + plazaPadding, halfMin - borderWidth - 2),
  );
  carveDisk(state, cx, cy, plazaRadius * 2 + 1, borderWidth);

  // 3. Plan 4 cardinal Spawn Portals & archetype-specific canyon lanes
  const extraLargeInset = Math.trunc(
    (Math.max(0, minDim - MAP_GEN_CONFIG.canyonBaseDimension) *
      MAP_GEN_CONFIG.canyonLargeInsetScaleNum) /
      MAP_GEN_CONFIG.canyonLargeInsetScaleDen,
  );
  const portalInset = Math.max(
    borderWidth + 1,
    Math.min(
      borderWidth + MAP_GEN_CONFIG.canyonPortalInsetPadding + extraLargeInset,
      halfMin - coreHalf - 3,
    ),
  );
  const basinSpan = Math.max(coreHalf + 6, halfMin - portalInset);
  const maxLat = clampInt(
    Math.trunc(
      (halfMin * MAP_GEN_CONFIG.canyonLatOffsetNum) / MAP_GEN_CONFIG.canyonLatOffsetDen,
    ),
    MAP_GEN_CONFIG.canyonLatOffsetMin,
    MAP_GEN_CONFIG.canyonLatOffsetMax,
  );
  const minLat = clampInt(
    Math.trunc(halfMin / MAP_GEN_CONFIG.canyonLatMinRatioDen),
    MAP_GEN_CONFIG.canyonLatMinFloor,
    Math.min(maxLat, MAP_GEN_CONFIG.canyonLatMinCeil),
  );
  const latMargin = borderWidth + 4;

  const widthScaleQ10 = clampInt(
    Math.trunc((minDim * Q10_SCALE) / MAP_GEN_CONFIG.canyonBaseDimension),
    768,
    1792,
  );
  const chokeScaleQ10 = Math.min(widthScaleQ10, MAP_GEN_CONFIG.canyonMaxChokeScaleQ10);

  // Guarantee asymmetric choke widths across the 4 lanes (mix of narrow 4-5 & wider 6-7)
  const baseChokeWidths = [
    prng.nextRange(MAP_GEN_CONFIG.canyonChokeWidthMinBase, 5),
    prng.nextRange(MAP_GEN_CONFIG.canyonChokeWidthMinBase, 5),
    prng.nextRange(6, MAP_GEN_CONFIG.canyonChokeWidthMaxBase),
    prng.nextRange(6, MAP_GEN_CONFIG.canyonChokeWidthMaxBase),
  ];
  for (let i = baseChokeWidths.length - 1; i > 0; i--) {
    const j = prng.nextInt(i + 1);
    const tmp = baseChokeWidths[i] ?? 5;
    baseChokeWidths[i] = baseChokeWidths[j] ?? 5;
    baseChokeWidths[j] = tmp;
  }

  const bendMax = clampInt(Math.trunc(halfMin / 8), 2, 10);
  const portalRoomDiam = Math.max(
    5,
    mulQ10(MAP_GEN_CONFIG.canyonPortalRoomRadius * 2 + 1, widthScaleQ10),
  );

  // Rotational chirality for Diagonal X-Canyon so all 4 portals occupy distinct corners
  const diagSign = prng.chance(1, 2) ? 1 : -1;
  const diagLatCap = Math.max(
    minLat,
    Math.min(
      Math.trunc((basinSpan * 42) / 100),
      Math.min(26, Math.max(minLat, halfMin - latMargin - 2)),
    ),
  );
  const diagLatFloor = Math.min(
    diagLatCap,
    Math.max(minLat + 2, Math.trunc((basinSpan * 30) / 100)),
  );

  const lanes: CanyonLanePlan[] = [];
  state.portalCount = MAP_GEN_CONFIG.canyonLaneCount;

  for (let k = 0; k < MAP_GEN_CONFIG.canyonLaneCount; k++) {
    const isVertical = k === 0 || k === 2;
    let lat: number;
    if (archetypePick === CANYON_ARCHETYPE_DIAGONAL_X) {
      // N (+x), E (+y), S (-x), W (-y) when diagSign=1 (reversed when -1)
      const cornerSign = (k === 0 || k === 1 ? 1 : -1) * diagSign;
      lat = prng.nextRange(diagLatFloor, diagLatCap) * cornerSign;
    } else if (archetypePick === CANYON_ARCHETYPE_FORKED_TWIN) {
      const mildMax = Math.max(1, Math.trunc(maxLat / 2));
      lat = prng.nextRange(-mildMax, mildMax);
    } else if (archetypePick === CANYON_ARCHETYPE_RING_ATOLL) {
      const ringLatMax = Math.max(minLat, Math.trunc((maxLat * 2) / 3));
      const sign = prng.chance(1, 2) ? 1 : -1;
      lat = prng.nextRange(minLat, ringLatMax) * sign;
    } else {
      const sign = prng.chance(1, 2) ? 1 : -1;
      lat = prng.nextRange(minLat, maxLat) * sign;
    }

    const { px, py } = placeCardinalPortal(state, k, lat, portalInset, latMargin);

    const baseChokeW = baseChokeWidths[k] ?? 5;
    const chokeW = Math.max(
      MAP_GEN_CONFIG.canyonChokeWidthMinBase,
      mulQ10(baseChokeW, chokeScaleQ10),
    );
    const baseBowlW = prng.nextRange(
      MAP_GEN_CONFIG.canyonBowlWidthMinBase,
      MAP_GEN_CONFIG.canyonBowlWidthMaxBase,
    );
    const bowlW = Math.max(chokeW + 3, mulQ10(baseBowlW, widthScaleQ10));

    const vx = cx - px;
    const vy = cy - py;
    const bendScale =
      archetypePick === CANYON_ARCHETYPE_DIAGONAL_X ||
      archetypePick === CANYON_ARCHETYPE_RING_ATOLL
        ? Math.max(1, Math.trunc(bendMax / 2))
        : bendMax;
    const bowlBend = prng.nextRange(-bendScale, bendScale);
    const chokeBend = prng.nextRange(-Math.trunc(bendScale / 2), Math.trunc(bendScale / 2));

    const b1x = clampInt(
      px +
        Math.trunc(
          (vx * MAP_GEN_CONFIG.canyonBowlProgressNum) / MAP_GEN_CONFIG.canyonBowlProgressDen,
        ) +
        (isVertical ? bowlBend : 0),
      latMargin,
      width - 1 - latMargin,
    );
    const b1y = clampInt(
      py +
        Math.trunc(
          (vy * MAP_GEN_CONFIG.canyonBowlProgressNum) / MAP_GEN_CONFIG.canyonBowlProgressDen,
        ) +
        (isVertical ? 0 : bowlBend),
      latMargin,
      height - 1 - latMargin,
    );

    const c2x = clampInt(
      px +
        Math.trunc(
          (vx * MAP_GEN_CONFIG.canyonChokeProgressNum) / MAP_GEN_CONFIG.canyonChokeProgressDen,
        ) +
        (isVertical ? chokeBend : 0),
      latMargin,
      width - 1 - latMargin,
    );
    const c2y = clampInt(
      py +
        Math.trunc(
          (vy * MAP_GEN_CONFIG.canyonChokeProgressNum) / MAP_GEN_CONFIG.canyonChokeProgressDen,
        ) +
        (isVertical ? 0 : chokeBend),
      latMargin,
      height - 1 - latMargin,
    );

    // Carve Portal amphitheater -> Outer Expansion Bowl
    carveDisk(state, px, py, portalRoomDiam, borderWidth);
    carveTaperedSegment(
      state,
      px,
      py,
      b1x,
      b1y,
      Math.max(chokeW + 2, bowlW - 1),
      bowlW,
      borderWidth,
    );
    carveDisk(state, b1x, b1y, bowlW + 2, borderWidth);

    const roughAnchors: CanyonRoughBandAnchor[] = [];

    if (archetypePick === CANYON_ARCHETYPE_FORKED_TWIN && basinSpan >= 20) {
      // Split outer bowl into two parallel twin-choke branches around a central cliff island
      const forkW = Math.max(3, chokeW - 1);
      const forkOffset = clampInt(
        forkW + 2,
        4,
        Math.max(4, Math.trunc(basinSpan / 4)),
      );
      const perpDx = isVertical ? forkOffset : 0;
      const perpDy = isVertical ? 0 : forkOffset;

      for (const side of [-1, 1] as const) {
        const fx = clampInt(c2x + side * perpDx, latMargin, width - 1 - latMargin);
        const fy = clampInt(c2y + side * perpDy, latMargin, height - 1 - latMargin);
        const neckX = fx + Math.trunc(((cx - fx) * 35) / 100);
        const neckY = fy + Math.trunc(((cy - fy) * 35) / 100);

        carveTaperedSegment(state, b1x, b1y, fx, fy, Math.max(forkW + 2, bowlW - 2), forkW, borderWidth);
        carveTaperedSegment(state, fx, fy, neckX, neckY, forkW, forkW, borderWidth);
        carveTaperedSegment(state, neckX, neckY, cx, cy, forkW, forkW + 2, borderWidth);

        roughAnchors.push({
          x: fx,
          y: fy,
          width: forkW,
          tdx: cx - b1x,
          tdy: cy - b1y,
        });
      }
    } else {
      // Standard single sculpted inner choke -> short defensive neck -> Core Plaza flare
      carveTaperedSegment(state, b1x, b1y, c2x, c2y, bowlW, chokeW, borderWidth);
      const neckX = c2x + Math.trunc(((cx - c2x) * 35) / 100);
      const neckY = c2y + Math.trunc(((cy - c2y) * 35) / 100);
      carveTaperedSegment(state, c2x, c2y, neckX, neckY, chokeW, chokeW, borderWidth);
      carveTaperedSegment(state, neckX, neckY, cx, cy, chokeW, chokeW + 3, borderWidth);

      roughAnchors.push({
        x: c2x,
        y: c2y,
        width: chokeW,
        tdx: cx - b1x,
        tdy: cy - b1y,
      });
    }

    // Subtle organic cliff alcove off the outer bowl for natural rock silhouettes
    const alcoveSide = prng.chance(1, 2) ? 1 : -1;
    const alcoveDist = Math.trunc(bowlW / 2);
    const ax = clampInt(
      b1x + (isVertical ? alcoveSide * alcoveDist : prng.nextRange(-2, 2)),
      latMargin,
      width - 1 - latMargin,
    );
    const ay = clampInt(
      b1y + (isVertical ? prng.nextRange(-2, 2) : alcoveSide * alcoveDist),
      latMargin,
      height - 1 - latMargin,
    );
    carveDisk(state, ax, ay, Math.max(3, Math.trunc(bowlW / 2)), borderWidth);

    lanes.push({
      frontMask: state.portalFrontMask[k] ?? PORTAL_FRONT_MASK_NORTH,
      isVertical,
      px,
      py,
      b1x,
      b1y,
      c2x,
      c2y,
      chokeW,
      bowlW,
      roughAnchors,
    });
  }

  // 3b. Archetype-specific inter-lane terrain connectors
  if (archetypePick === CANYON_ARCHETYPE_CROSS && basinSpan >= 20) {
    // 1-2 lateral cross-connectors linking adjacent outer bowls through quadrant ridges
    const connectorCount = prng.nextRange(1, 2);
    const startPair = prng.nextInt(MAP_GEN_CONFIG.canyonLaneCount);
    for (let c = 0; c < connectorCount; c++) {
      const idxA = (startPair + c * 2) & 3;
      const idxB = (idxA + 1) & 3;
      const laneA = lanes[idxA];
      const laneB = lanes[idxB];
      if (laneA === undefined || laneB === undefined) continue;

      const midRawX = Math.trunc((laneA.b1x + laneB.b1x) / 2);
      const midRawY = Math.trunc((laneA.b1y + laneB.b1y) / 2);
      // Bow midpoint outward away from Core so the cross-connector stays in the outer ridge
      const bowX = clampInt(
        cx + Math.trunc(((midRawX - cx) * 125) / 100),
        latMargin,
        width - 1 - latMargin,
      );
      const bowY = clampInt(
        cy + Math.trunc(((midRawY - cy) * 125) / 100),
        latMargin,
        height - 1 - latMargin,
      );
      const connW = Math.max(3, Math.trunc((laneA.chokeW + laneB.chokeW) / 2) - 1);
      carveTaperedSegment(state, laneA.b1x, laneA.b1y, bowX, bowY, connW, connW, borderWidth);
      carveTaperedSegment(state, bowX, bowY, laneB.b1x, laneB.b1y, connW, connW, borderWidth);
    }
  } else if (archetypePick === CANYON_ARCHETYPE_RING_ATOLL && basinSpan >= 20) {
    // Continuous outer ring-road highway linking all 4 outer bowls around inner cliff islands
    const ringRadius = clampInt(
      Math.trunc((basinSpan * 68) / 100),
      plazaRadius + 6,
      Math.max(plazaRadius + 6, halfMin - latMargin),
    );
    const diagR = Math.trunc((ringRadius * 74) / 100);
    const ringW = Math.max(5, mulQ10(6, widthScaleQ10));
    const ringCorners: readonly (readonly [number, number])[] = [
      [clampInt(cx + diagR, latMargin, width - 1 - latMargin), clampInt(cy - diagR, latMargin, height - 1 - latMargin)],
      [clampInt(cx + diagR, latMargin, width - 1 - latMargin), clampInt(cy + diagR, latMargin, height - 1 - latMargin)],
      [clampInt(cx - diagR, latMargin, width - 1 - latMargin), clampInt(cy + diagR, latMargin, height - 1 - latMargin)],
      [clampInt(cx - diagR, latMargin, width - 1 - latMargin), clampInt(cy - diagR, latMargin, height - 1 - latMargin)],
    ];
    for (let k = 0; k < MAP_GEN_CONFIG.canyonLaneCount; k++) {
      const laneA = lanes[k];
      const laneB = lanes[(k + 1) & 3];
      const corner = ringCorners[k];
      if (laneA === undefined || laneB === undefined || corner === undefined) continue;
      const [rx, ry] = corner;
      carveTaperedSegment(state, laneA.b1x, laneA.b1y, rx, ry, ringW, ringW, borderWidth);
      carveDisk(state, rx, ry, ringW + 2, borderWidth);
      carveTaperedSegment(state, rx, ry, laneB.b1x, laneB.b1y, ringW, ringW, borderWidth);
    }
  }

  // 4. Paint cliff-to-cliff TILE_ROUGH slowing bands across every inner choke
  paintChokeRoughBands(state, lanes);

  // 5. Place guaranteed starter ore (2 x 1x2 = 4 tiles within Core relay reach) & anchored Rich Ore pockets
  placeStarterOreVeins(state, borderWidth);
  placeRichOrePockets(state, lanes, borderWidth, portalInset);

  // 6. Stamp 3x3 TILE_PORTAL pads and central BUILDING_CORE
  stampPortalPads(state);
  stampCoreFootprint(state);

  // 7. Deterministic BFS reachability check + fallback corridor carving
  rebuildTopology(state);
  let carvedFallback = false;
  for (let p = 0; p < state.portalCount; p++) {
    const px = state.portalCoords[p * 2] ?? 0;
    const py = state.portalCoords[p * 2 + 1] ?? 0;
    const cell = py * width + px;
    if ((state.flowField.integrationField[cell] ?? INTEGRATION_UNREACHABLE) === INTEGRATION_UNREACHABLE) {
      carveTaperedSegment(
        state,
        px,
        py,
        cx,
        cy,
        MAP_GEN_CONFIG.canyonFallbackCorridorWidth,
        MAP_GEN_CONFIG.canyonFallbackCorridorWidth,
        borderWidth,
      );
      carvedFallback = true;
    }
  }
  if (carvedFallback) {
    stampPortalPads(state);
    stampCoreFootprint(state);
    rebuildTopology(state);
  }
}

function generateOpenMap(state: SwarmState): void {
  const { width, height, mapSize, tiles, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreHalf = state.config.coreHalfExtent;
  const coreSafeRadius = coreHalf + MAP_GEN_CONFIG.coreSafeRadiusPadding;
  const edgeMargin = MAP_GEN_CONFIG.edgeMargin;

  tiles.fill(TILE_OPEN);

  // 1. Rough terrain clusters (cost = 2, ~70% speed)
  const roughClusters = clampInt(
    Math.trunc(mapSize / MAP_GEN_CONFIG.roughTileDivisor),
    MAP_GEN_CONFIG.roughClusterMin,
    MAP_GEN_CONFIG.roughClusterMax,
  );
  for (let c = 0; c < roughClusters; c++) {
    const centerX = prng.nextRange(edgeMargin, width - 1 - edgeMargin);
    const centerY = prng.nextRange(edgeMargin, height - 1 - edgeMargin);
    const radius = prng.nextRange(
      MAP_GEN_CONFIG.roughRadiusMin,
      MAP_GEN_CONFIG.roughRadiusMax,
    );
    const radiusSq = radius * radius;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radiusSq) continue;
        const tx = centerX + dx;
        const ty = centerY + dy;
        if (!inMapBounds(state, tx, ty)) continue;
        if (
          Math.abs(tx - cx) <= coreHalf + MAP_GEN_CONFIG.roughCoreBuffer &&
          Math.abs(ty - cy) <= coreHalf + MAP_GEN_CONFIG.roughCoreBuffer
        ) {
          continue;
        }
        if (
          prng.chance(
            MAP_GEN_CONFIG.roughFillChanceNum,
            MAP_GEN_CONFIG.roughFillChanceDen,
          )
        ) {
          tiles[ty * width + tx] = TILE_ROUGH;
        }
      }
    }
  }

  // 2. Natural cliff outcrops (cost = 255), kept away from core safe zone & perimeter spawn ring
  const cliffClusters = clampInt(
    Math.trunc(mapSize / MAP_GEN_CONFIG.cliffTileDivisor),
    MAP_GEN_CONFIG.cliffClusterMin,
    MAP_GEN_CONFIG.cliffClusterMax,
  );
  const cliffMin = edgeMargin + MAP_GEN_CONFIG.cliffEdgePadding;
  for (let c = 0; c < cliffClusters; c++) {
    const centerX = prng.nextRange(cliffMin, width - 1 - cliffMin);
    const centerY = prng.nextRange(cliffMin, height - 1 - cliffMin);
    if (
      Math.abs(centerX - cx) <= coreSafeRadius &&
      Math.abs(centerY - cy) <= coreSafeRadius
    ) {
      continue;
    }

    const steps = prng.nextRange(
      MAP_GEN_CONFIG.cliffWalkMinSteps,
      MAP_GEN_CONFIG.cliffWalkMaxSteps,
    );
    let rx = centerX;
    let ry = centerY;
    for (let s = 0; s < steps; s++) {
      if (
        rx >= edgeMargin &&
        rx < width - edgeMargin &&
        ry >= edgeMargin &&
        ry < height - edgeMargin &&
        (Math.abs(rx - cx) > coreSafeRadius || Math.abs(ry - cy) > coreSafeRadius)
      ) {
        tiles[ry * width + rx] = TILE_CLIFF;
      }
      const dir = prng.nextInt(MAP_GEN_CONFIG.cliffCardinalDirs);
      rx += DIR8_DX[dir] ?? 0;
      ry += DIR8_DY[dir] ?? 0;
    }
  }

  // 3. Seeded ore veins (for Ore Extractors)
  const oreVeins = clampInt(
    Math.trunc(mapSize / MAP_GEN_CONFIG.oreTileDivisor),
    MAP_GEN_CONFIG.oreVeinMin,
    MAP_GEN_CONFIG.oreVeinMax,
  );
  const oreMin = edgeMargin + MAP_GEN_CONFIG.oreEdgePadding;
  for (let v = 0; v < oreVeins; v++) {
    const ox = prng.nextRange(oreMin, width - 1 - oreMin);
    const oy = prng.nextRange(oreMin, height - 1 - oreMin);
    const distFromCore = Math.max(Math.abs(ox - cx), Math.abs(oy - cy));
    if (distFromCore <= coreHalf + MAP_GEN_CONFIG.oreCoreMinDistPadding) continue;

    for (let dy = 0; dy <= MAP_GEN_CONFIG.oreVeinSpan; dy++) {
      for (let dx = 0; dx <= MAP_GEN_CONFIG.oreVeinSpan; dx++) {
        const tx = ox + dx;
        const ty = oy + dy;
        if (!inMapBounds(state, tx, ty)) continue;
        const cell = ty * width + tx;
        if (!getTileDef(tiles[cell] ?? TILE_CLIFF).blocksMovement) {
          tiles[cell] = TILE_ORE;
        }
      }
    }
  }

  // 4. Stamp central Core footprint and rebuild flow fields & power network
  stampCoreFootprint(state);
  rebuildTopology(state);
}

const MAP_GENERATORS = {
  [MAP_LAYOUT_CANYON]: generateCanyonMap,
  [MAP_LAYOUT_OPEN]: generateOpenMap,
} as const satisfies Record<MapLayoutId, (state: SwarmState) => void>;

/**
 * Deterministically generate terrain, ore veins, spawn portals, and Core footprint
 * dispatched by `state.config.mapLayoutId`.
 */
export function generateDeterministicMap(state: SwarmState): void {
  resetWorldLayers(state);
  const generator = MAP_GENERATORS[state.config.mapLayoutId];
  generator(state);
  state.terrainVersion = (state.terrainVersion + 1) >>> 0 || 1;
  state.hasStructuralWorldChange = true;
}
