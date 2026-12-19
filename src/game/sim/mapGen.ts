import {
  DIR8_DX,
  DIR8_DY,
  clampInt,
  isqrt,
  mulQ10,
} from '../../engine/sim/fixed.ts';
import { INTEGRATION_UNREACHABLE } from '../../engine/sim/flowField.ts';
import { Q10_SCALE } from '../../engine/sim/types.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_NONE,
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
      const ox = cx + sx * prng.nextRange(2, maxDist);
      const oy = cy + sy * prng.nextRange(2, maxDist);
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

function placeRichOrePockets(
  state: SwarmState,
  lanes: readonly CanyonLanePlan[],
  borderWidth: number,
  portalInset: number,
): void {
  const { width, height, tiles, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const halfMin = Math.min(cx, cy);
  const coreRelayRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
  const coreRelayRangeSq = coreRelayRange * coreRelayRange;
  const basinSpan = Math.max(coreRelayRange + 8, halfMin - portalInset);

  const minRichDist = Math.max(
    coreRelayRange + 4,
    Math.trunc((basinSpan * MAP_GEN_CONFIG.richOreMinSpanPct) / 100),
  );
  const maxRichDist = Math.max(
    minRichDist + 5,
    Math.trunc((basinSpan * MAP_GEN_CONFIG.richOreMaxSpanPct) / 100),
  );
  const minRichDistSq = minRichDist * minRichDist;
  const maxRichDistSq = maxRichDist * maxRichDist;
  const minCoord = borderWidth + 2;
  const maxCoordX = width - 3 - borderWidth;
  const maxCoordY = height - 3 - borderWidth;

  const pocketCount = prng.nextRange(
    MAP_GEN_CONFIG.richOrePocketMin,
    MAP_GEN_CONFIG.richOrePocketMax,
  );
  const laneOrder = [0, 1, 2, 3];
  for (let i = laneOrder.length - 1; i > 0; i--) {
    const j = prng.nextInt(i + 1);
    const tmp = laneOrder[i] ?? 0;
    laneOrder[i] = laneOrder[j] ?? 0;
    laneOrder[j] = tmp;
  }

  for (let p = 0; p < pocketCount; p++) {
    const laneIdx = laneOrder[p % lanes.length] ?? 0;
    const lane = lanes[laneIdx];
    if (lane === undefined) continue;

    // Anchor beside the lane's outer expansion bowl, alternating sides for extra pockets
    const sideBase = p < lanes.length ? (prng.chance(1, 2) ? 1 : -1) : ((p & 1) === 0 ? 1 : -1);
    let ox = lane.b1x;
    let oy = lane.b1y;
    let found = false;

    for (let attempt = 0; attempt < 32; attempt++) {
      const side = attempt < 16 ? sideBase : -sideBase;
      const latOffset =
        Math.trunc(lane.bowlW / 2) + prng.nextRange(0, 3);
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

      let valid = true;
      for (let dy = 0; dy <= MAP_GEN_CONFIG.richOreVeinSpan; dy++) {
        for (let dx = 0; dx <= MAP_GEN_CONFIG.richOreVeinSpan; dx++) {
          const tx = candX + dx;
          const ty = candY + dy;
          const dSq = (tx - cx) * (tx - cx) + (ty - cy) * (ty - cy);
          if (dSq <= coreRelayRangeSq || dSq < minRichDistSq || dSq > maxRichDistSq) {
            valid = false;
            break;
          }
          if (isNearAnyPortal(state, tx, ty, 3)) {
            valid = false;
            break;
          }
          if (getTileDef(tiles[ty * width + tx] ?? TILE_CLIFF).isOre) {
            valid = false;
            break;
          }
        }
        if (!valid) break;
      }

      if (valid) {
        ox = candX;
        oy = candY;
        found = true;
        break;
      }
    }

    if (!found) {
      // Deterministic fallback anchored right beside the outer bowl center outside Core relay range
      const vx = lane.b1x - cx;
      const vy = lane.b1y - cy;
      const vLen = isqrt(vx * vx + vy * vy) || 1;
      const targetDist = Math.max(coreRelayRange + 4, minRichDist);
      ox = clampInt(cx + Math.trunc((vx * targetDist) / vLen), minCoord, maxCoordX);
      oy = clampInt(cy + Math.trunc((vy * targetDist) / vLen), minCoord, maxCoordY);
    }

    // Carve an alcove around the rich pocket and connect it cleanly to the outer bowl
    carveTaperedSegment(state, lane.b1x, lane.b1y, ox, oy, 4, 4, borderWidth, true);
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

    // Tangent points from outer bowl P1 toward Core P3 through inner choke P2
    const tdx = cx - lane.b1x;
    const tdy = cy - lane.b1y;
    const tLen = isqrt(tdx * tdx + tdy * tdy) || 1;
    const acrossMax = Math.trunc(lane.chokeW / 2) + sweepExtra;
    const boxR = acrossMax + bandHalfLen + 1;

    for (let dy = -boxR; dy <= boxR; dy++) {
      const ty = lane.c2y + dy;
      for (let dx = -boxR; dx <= boxR; dx++) {
        const tx = lane.c2x + dx;
        if (!inMapBounds(state, tx, ty)) continue;
        const cell = ty * width + tx;
        if ((tiles[cell] ?? TILE_CLIFF) !== TILE_OPEN) continue;
        if (Math.abs(tx - cx) <= coreClear && Math.abs(ty - cy) <= coreClear) {
          continue;
        }
        if (isNearAnyPortal(state, tx, ty, 2)) {
          continue;
        }

        const along = Math.trunc((dx * tdx + dy * tdy) / tLen);
        const across = Math.trunc((-dx * tdy + dy * tdx) / tLen);
        if (Math.abs(along) <= bandHalfLen && Math.abs(across) <= acrossMax) {
          tiles[cell] = TILE_ROUGH;
        }
      }
    }
  }
}

function generateCanyonMap(state: SwarmState): void {
  const { width, height, tiles, prng } = state;
  const cx = state.coreTileX;
  const cy = state.coreTileY;
  const coreHalf = state.config.coreHalfExtent;
  const minDim = Math.min(width, height);
  const halfMin = Math.min(cx, cy);

  const borderWidth =
    minDim < 24
      ? 1
      : minDim >= MAP_GEN_CONFIG.canyonLargeBorderThreshold
        ? MAP_GEN_CONFIG.canyonBorderMax
        : MAP_GEN_CONFIG.canyonBorderMin;

  // 1. Fill full arena with cliff bedrock (automatic cliff border & quadrant ridges)
  tiles.fill(TILE_CLIFF);

  // 2. Carve central Core Plaza (radius = coreHalf + 6 on 80x80, scales gently on Large/Stress)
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

  // 3. Plan 4 asymmetric cardinal Spawn Portals & 2-tier winding canyon lanes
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

  const lanes: CanyonLanePlan[] = [];
  state.portalCount = MAP_GEN_CONFIG.canyonLaneCount;

  for (let k = 0; k < MAP_GEN_CONFIG.canyonLaneCount; k++) {
    const isVertical = k === 0 || k === 2;
    const sign = prng.chance(1, 2) ? 1 : -1;
    const lat = prng.nextRange(minLat, maxLat) * sign;

    let px: number;
    let py: number;
    if (k === 0) {
      px = clampInt(cx + lat, latMargin, width - 1 - latMargin);
      py = portalInset;
    } else if (k === 1) {
      px = width - 1 - portalInset;
      py = clampInt(cy + lat, latMargin, height - 1 - latMargin);
    } else if (k === 2) {
      px = clampInt(cx + lat, latMargin, width - 1 - latMargin);
      py = height - 1 - portalInset;
    } else {
      px = portalInset;
      py = clampInt(cy + lat, latMargin, height - 1 - latMargin);
    }

    state.portalCoords[k * 2] = px;
    state.portalCoords[k * 2 + 1] = py;
    state.portalFrontMask[k] = CARDINAL_FRONT_MASKS[k] ?? PORTAL_FRONT_MASK_NORTH;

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
    const bowlBend = prng.nextRange(-bendMax, bendMax);
    const chokeBend = prng.nextRange(-Math.trunc(bendMax / 2), Math.trunc(bendMax / 2));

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

    // Carve Portal amphitheater -> Outer Expansion Bowl -> Inner Choke -> Core Plaza
    carveDisk(state, px, py, portalRoomDiam, borderWidth);
    carveTaperedSegment(state, px, py, b1x, b1y, Math.max(chokeW + 2, bowlW - 1), bowlW, borderWidth);
    carveDisk(state, b1x, b1y, bowlW + 2, borderWidth);
    carveTaperedSegment(state, b1x, b1y, c2x, c2y, bowlW, chokeW, borderWidth);

    // Hold narrow inner choke width across a short defensive neck before flaring into Core Plaza
    const neckX = c2x + Math.trunc(((cx - c2x) * 35) / 100);
    const neckY = c2y + Math.trunc(((cy - c2y) * 35) / 100);
    carveTaperedSegment(state, c2x, c2y, neckX, neckY, chokeW, chokeW, borderWidth);
    carveTaperedSegment(state, neckX, neckY, cx, cy, chokeW, chokeW + 3, borderWidth);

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
    });
  }

  // 4. Paint cliff-to-cliff TILE_ROUGH slowing bands across every inner choke
  paintChokeRoughBands(state, lanes);

  // 5. Place guaranteed starter ore (2 x 1x2 = 4 tiles within Core relay reach) & outer Rich Ore pockets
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
