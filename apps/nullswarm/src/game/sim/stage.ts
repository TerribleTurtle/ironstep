import {
  Q10_SCALE,
  Q10_SHIFT,
  absInt,
  clampInt,
  deriveSeed,
  isqrt,
  scaleVecQ10,
} from '@terribleturtles/ironstep/sim';
import type { Prng } from '@terribleturtles/ironstep/sim';
import {
  CORRIDOR_HALF_SPAN_Q10,
  DOMAIN_STAGE,
  SPAWN_TUNING,
  STAGE_CHUNK_TILES,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  STAGE_PILLAR_HALF_Q10,
  WORLD_MAX_COORD_Q10,
  WORLD_MIN_COORD_Q10,
} from './config.ts';
import type { ResolvedStageLayoutId, StageLayoutId } from './config.ts';

const CHUNK_SHIFT = 4 as const; // 16 tiles per chunk
const ORIGIN_SAFE_RADIUS_Q10 = 7 * Q10_SCALE;

/** Resolve `STAGE_LAYOUT_RANDOM` deterministically from `seed` into one of the 3 playable layouts. */
export function resolveStageLayout(
  seed: number,
  configured: StageLayoutId,
): ResolvedStageLayoutId {
  if (configured !== STAGE_LAYOUT_RANDOM) {
    return configured;
  }
  const derived = deriveSeed(seed >>> 0, DOMAIN_STAGE, 0, 0);
  const pick = derived % 3;
  if (pick === 0) return STAGE_LAYOUT_CORRIDOR_H;
  if (pick === 1) return STAGE_LAYOUT_CORRIDOR_V;
  return STAGE_LAYOUT_OPEN_FIELD;
}

const PILLAR_CACHE_SIZE = 32 as const;
const PILLAR_CACHE_MASK = PILLAR_CACHE_SIZE - 1;
const PILLAR_CACHE_SEED = new Int32Array(PILLAR_CACHE_SIZE);
const PILLAR_CACHE_LAYOUT = new Uint8Array(PILLAR_CACHE_SIZE); // 0 = empty, 1..3 = valid layout
const PILLAR_CACHE_CX = new Int32Array(PILLAR_CACHE_SIZE);
const PILLAR_CACHE_CY = new Int32Array(PILLAR_CACHE_SIZE);
const PILLAR_CACHE_HAS = new Uint8Array(PILLAR_CACHE_SIZE);
const PILLAR_CACHE_RECT = new Int32Array(PILLAR_CACHE_SIZE * 4);

/**
 * Deterministically compute the solid pillar AABB `[minX, minY, maxX, maxY]` (in Q10)
 * for chunk `(chunkX, chunkY)`, or return `false` if this chunk has no solid pillar.
 * Guarantees wide navigable lanes in corridors and a pillar-free clearing around `(0, 0)`.
 */
export function getStageChunkPillar(
  seed: number,
  layout: ResolvedStageLayoutId,
  chunkX: number,
  chunkY: number,
  outRect: Int32Array,
  outOffset = 0,
): boolean {
  const cx = chunkX | 0;
  const cy = chunkY | 0;

  // Corridors only place pillars along the navigable band (chunkY === 0 for H, chunkX === 0 for V)
  if (layout === STAGE_LAYOUT_CORRIDOR_H && cy !== 0) {
    return false;
  }
  if (layout === STAGE_LAYOUT_CORRIDOR_V && cx !== 0) {
    return false;
  }

  const seedI32 = seed | 0;
  const cacheSlot = ((cx * 7 + cy * 13 + layout * 3) & PILLAR_CACHE_MASK) >>> 0;
  if (
    PILLAR_CACHE_LAYOUT[cacheSlot] === layout &&
    PILLAR_CACHE_SEED[cacheSlot] === seedI32 &&
    PILLAR_CACHE_CX[cacheSlot] === cx &&
    PILLAR_CACHE_CY[cacheSlot] === cy
  ) {
    if (PILLAR_CACHE_HAS[cacheSlot] === 0) {
      return false;
    }
    const base = cacheSlot << 2;
    outRect[outOffset] = PILLAR_CACHE_RECT[base] ?? 0;
    outRect[outOffset + 1] = PILLAR_CACHE_RECT[base + 1] ?? 0;
    outRect[outOffset + 2] = PILLAR_CACHE_RECT[base + 2] ?? 0;
    outRect[outOffset + 3] = PILLAR_CACHE_RECT[base + 3] ?? 0;
    return true;
  }

  const h = deriveSeed(seed >>> 0, DOMAIN_STAGE, cx & 0xffff, cy & 0xffff);

  let hasPillar = true;
  let centerX = 0;
  let centerY = 0;
  const half = STAGE_PILLAR_HALF_Q10;

  if (layout === STAGE_LAYOUT_CORRIDOR_H) {
    // Skip central spawn segment so runners always start with wide-open breathing room
    if (cx === 0 || cx === -1 || (h & 0xff) < 90) {
      hasPillar = false;
    } else {
      const localTileX = 4 + ((h >>> 8) % 9); // tiles 4..12 inside 16-tile segment
      const lanePick = (h >>> 16) % 3; // top alcove, center divider, or bottom alcove (always >= 6 tiles clear)
      const tileY = lanePick === 0 ? -6 : lanePick === 1 ? 0 : 6;
      centerX = ((cx * STAGE_CHUNK_TILES + localTileX) << Q10_SHIFT) | 0;
      centerY = (tileY << Q10_SHIFT) | 0;
    }
  } else if (layout === STAGE_LAYOUT_CORRIDOR_V) {
    if (cy === 0 || cy === -1 || (h & 0xff) < 90) {
      hasPillar = false;
    } else {
      const localTileY = 4 + ((h >>> 8) % 9);
      const lanePick = (h >>> 16) % 3;
      const tileX = lanePick === 0 ? -6 : lanePick === 1 ? 0 : 6;
      centerX = (tileX << Q10_SHIFT) | 0;
      centerY = ((cy * STAGE_CHUNK_TILES + localTileY) << Q10_SHIFT) | 0;
    }
  } else {
    // Open Field: ~60% of 16x16 chunks get a cover pillar, never overlapping the origin spawn clearing
    if ((h & 0xff) < 102) {
      hasPillar = false;
    } else {
      const localTileX = 3 + ((h >>> 8) % 10);
      const localTileY = 3 + ((h >>> 16) % 10);
      centerX = ((cx * STAGE_CHUNK_TILES + localTileX) << Q10_SHIFT) | 0;
      centerY = ((cy * STAGE_CHUNK_TILES + localTileY) << Q10_SHIFT) | 0;
    }
  }

  // Strictly guarantee spawn clearing around (0, 0)
  if (
    hasPillar &&
    absInt(centerX) < ORIGIN_SAFE_RADIUS_Q10 + half &&
    absInt(centerY) < ORIGIN_SAFE_RADIUS_Q10 + half
  ) {
    hasPillar = false;
  }

  PILLAR_CACHE_SEED[cacheSlot] = seedI32;
  PILLAR_CACHE_LAYOUT[cacheSlot] = layout;
  PILLAR_CACHE_CX[cacheSlot] = cx;
  PILLAR_CACHE_CY[cacheSlot] = cy;

  if (!hasPillar) {
    PILLAR_CACHE_HAS[cacheSlot] = 0;
    return false;
  }

  const minX = (centerX - half) | 0;
  const minY = (centerY - half) | 0;
  const maxX = (centerX + half) | 0;
  const maxY = (centerY + half) | 0;
  const base = cacheSlot << 2;
  PILLAR_CACHE_HAS[cacheSlot] = 1;
  PILLAR_CACHE_RECT[base] = minX;
  PILLAR_CACHE_RECT[base + 1] = minY;
  PILLAR_CACHE_RECT[base + 2] = maxX;
  PILLAR_CACHE_RECT[base + 3] = maxY;

  outRect[outOffset] = minX;
  outRect[outOffset + 1] = minY;
  outRect[outOffset + 2] = maxX;
  outRect[outOffset + 3] = maxY;
  return true;
}

const PILLAR_RECT_SCRATCH = new Int32Array(4);
const PUSH_VEC_SCRATCH = new Int32Array(2);

/** Clamp world coordinate to stage outer/corridor walls without pillar resolution. */
export function clampStageWalls(
  layout: ResolvedStageLayoutId,
  x: number,
  y: number,
  marginQ10: number,
  outPos: Int32Array,
  outOffset = 0,
): void {
  const worldMin = (WORLD_MIN_COORD_Q10 + marginQ10) | 0;
  const worldMax = (WORLD_MAX_COORD_Q10 - marginQ10) | 0;
  const wallLim = Math.max(Q10_SCALE, (CORRIDOR_HALF_SPAN_Q10 - marginQ10) | 0);

  let cx = clampInt(x, worldMin, worldMax);
  let cy = clampInt(y, worldMin, worldMax);

  if (layout === STAGE_LAYOUT_CORRIDOR_H) {
    cy = clampInt(cy, -wallLim, wallLim);
  } else if (layout === STAGE_LAYOUT_CORRIDOR_V) {
    cx = clampInt(cx, -wallLim, wallLim);
  }

  outPos[outOffset] = cx;
  outPos[outOffset + 1] = cy;
}

function slideOutOfCachedPillar(
  layout: ResolvedStageLayoutId,
  px: number,
  py: number,
  radiusQ10: number,
  outPos: Int32Array,
  outOffset: number,
): void {
  const minX = PILLAR_RECT_SCRATCH[0] ?? 0;
  const minY = PILLAR_RECT_SCRATCH[1] ?? 0;
  const maxX = PILLAR_RECT_SCRATCH[2] ?? 0;
  const maxY = PILLAR_RECT_SCRATCH[3] ?? 0;
  if (
    px + radiusQ10 > minX &&
    px - radiusQ10 < maxX &&
    py + radiusQ10 > minY &&
    py - radiusQ10 < maxY
  ) {
    const closestX = px < minX ? minX : px > maxX ? maxX : px;
    const closestY = py < minY ? minY : py > maxY ? maxY : py;
    const diffX = (px - closestX) | 0;
    const diffY = (py - closestY) | 0;
    const dSq = diffX * diffX + diffY * diffY;
    if (dSq < radiusQ10 * radiusQ10) {
      let nx = px;
      let ny = py;
      if (dSq === 0) {
        const penLeft = absInt(px - minX);
        const penRight = absInt(maxX - px);
        const penTop = absInt(py - minY);
        const penBottom = absInt(maxY - py);
        const minHoriz = penLeft < penRight ? penLeft : penRight;
        const minVert = penTop < penBottom ? penTop : penBottom;
        if (minHoriz <= minVert) {
          nx = penLeft <= penRight ? (minX - radiusQ10) | 0 : (maxX + radiusQ10) | 0;
        } else {
          ny = penTop <= penBottom ? (minY - radiusQ10) | 0 : (maxY + radiusQ10) | 0;
        }
      } else {
        const dist = isqrt(dSq);
        const push = (radiusQ10 - dist + 1) | 0;
        scaleVecQ10(diffX, diffY, push, PUSH_VEC_SCRATCH, 0);
        nx = (px + (PUSH_VEC_SCRATCH[0] ?? 0)) | 0;
        ny = (py + (PUSH_VEC_SCRATCH[1] ?? 0)) | 0;
      }
      clampStageWalls(layout, nx, ny, radiusQ10, outPos, outOffset);
      return;
    }
  }
  outPos[outOffset] = px;
  outPos[outOffset + 1] = py;
}

/**
 * Clamp `(x, y)` to corridor/shaft walls and smoothly slide a circle of `radiusQ10`
 * out of any overlapping seeded chunk pillar in O(1) deterministic integer Q10 math.
 */
export function clampAndSlideStagePos(
  seed: number,
  layout: ResolvedStageLayoutId,
  x: number,
  y: number,
  radiusQ10: number,
  outPos: Int32Array,
  outOffset = 0,
): void {
  const worldMin = (WORLD_MIN_COORD_Q10 + radiusQ10) | 0;
  const worldMax = (WORLD_MAX_COORD_Q10 - radiusQ10) | 0;
  let px = x < worldMin ? worldMin : x > worldMax ? worldMax : (x | 0);
  let py = y < worldMin ? worldMin : y > worldMax ? worldMax : (y | 0);

  if (layout === STAGE_LAYOUT_CORRIDOR_H) {
    const wallLim = CORRIDOR_HALF_SPAN_Q10 - radiusQ10;
    const lim = wallLim > Q10_SCALE ? wallLim : Q10_SCALE;
    if (py < -lim) py = -lim;
    else if (py > lim) py = lim;
    const baseChunkX = (px >> Q10_SHIFT) >> CHUNK_SHIFT;
    if (
      baseChunkX !== 0 &&
      baseChunkX !== -1 &&
      getStageChunkPillar(seed, layout, baseChunkX, 0, PILLAR_RECT_SCRATCH, 0)
    ) {
      slideOutOfCachedPillar(layout, px, py, radiusQ10, outPos, outOffset);
      return;
    }
  } else if (layout === STAGE_LAYOUT_CORRIDOR_V) {
    const wallLim = CORRIDOR_HALF_SPAN_Q10 - radiusQ10;
    const lim = wallLim > Q10_SCALE ? wallLim : Q10_SCALE;
    if (px < -lim) px = -lim;
    else if (px > lim) px = lim;
    const baseChunkY = (py >> Q10_SHIFT) >> CHUNK_SHIFT;
    if (
      baseChunkY !== 0 &&
      baseChunkY !== -1 &&
      getStageChunkPillar(seed, layout, 0, baseChunkY, PILLAR_RECT_SCRATCH, 0)
    ) {
      slideOutOfCachedPillar(layout, px, py, radiusQ10, outPos, outOffset);
      return;
    }
  } else {
    const baseChunkX = (px >> Q10_SHIFT) >> CHUNK_SHIFT;
    const baseChunkY = (py >> Q10_SHIFT) >> CHUNK_SHIFT;
    if (getStageChunkPillar(seed, layout, baseChunkX, baseChunkY, PILLAR_RECT_SCRATCH, 0)) {
      slideOutOfCachedPillar(layout, px, py, radiusQ10, outPos, outOffset);
      return;
    }
  }

  outPos[outOffset] = px;
  outPos[outOffset + 1] = py;
}

/** Fast stage bounds + pillar hit check for linear projectiles. */
export function isInsideStageBounds(
  seed: number,
  layout: ResolvedStageLayoutId,
  x: number,
  y: number,
  marginQ10 = 256,
): boolean {
  if (
    x < WORLD_MIN_COORD_Q10 + marginQ10 ||
    x > WORLD_MAX_COORD_Q10 - marginQ10 ||
    y < WORLD_MIN_COORD_Q10 + marginQ10 ||
    y > WORLD_MAX_COORD_Q10 - marginQ10
  ) {
    return false;
  }
  const wallLim = (CORRIDOR_HALF_SPAN_Q10 - marginQ10) | 0;
  if (layout === STAGE_LAYOUT_CORRIDOR_H && absInt(y) > wallLim) {
    return false;
  }
  if (layout === STAGE_LAYOUT_CORRIDOR_V && absInt(x) > wallLim) {
    return false;
  }
  const cx = (x >> Q10_SHIFT) >> CHUNK_SHIFT;
  const cy = (y >> Q10_SHIFT) >> CHUNK_SHIFT;
  if (layout === STAGE_LAYOUT_CORRIDOR_H && (cx === 0 || cx === -1)) {
    return true;
  }
  if (layout === STAGE_LAYOUT_CORRIDOR_V && (cy === 0 || cy === -1)) {
    return true;
  }
  const pCx = layout === STAGE_LAYOUT_CORRIDOR_V ? 0 : cx;
  const pCy = layout === STAGE_LAYOUT_CORRIDOR_H ? 0 : cy;
  if (getStageChunkPillar(seed, layout, pCx, pCy, PILLAR_RECT_SCRATCH, 0)) {
    if (
      x >= (PILLAR_RECT_SCRATCH[0] ?? 0) &&
      x <= (PILLAR_RECT_SCRATCH[2] ?? 0) &&
      y >= (PILLAR_RECT_SCRATCH[1] ?? 0) &&
      y <= (PILLAR_RECT_SCRATCH[3] ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compute a guaranteed off-screen spawn position around `(centroidX, centroidY)` tailored
 * to the active stage layout (entering strictly from beyond the visible desktop viewport).
 */
export function computeOffscreenSpawnPos(
  prng: Prng,
  seed: number,
  layout: ResolvedStageLayoutId,
  centroidX: number,
  centroidY: number,
  outPos: Int32Array,
  outOffset = 0,
): void {
  const halfW = SPAWN_TUNING.spawnOffscreenHalfW_Q10;
  const halfH = SPAWN_TUNING.spawnOffscreenHalfH_Q10;
  const band = SPAWN_TUNING.spawnBandWidthQ10;
  const wallInner = (CORRIDOR_HALF_SPAN_Q10 - Q10_SCALE) | 0;

  let sx: number;
  let sy: number;

  if (layout === STAGE_LAYOUT_CORRIDOR_H) {
    const sign = prng.nextInt(2) === 0 ? -1 : 1;
    const dist = halfW + prng.nextInt(band);
    sx = (centroidX + sign * dist) | 0;
    sy = prng.nextRange(-wallInner, wallInner);
  } else if (layout === STAGE_LAYOUT_CORRIDOR_V) {
    const sign = prng.nextInt(2) === 0 ? -1 : 1;
    const dist = halfH + prng.nextInt(band);
    sx = prng.nextRange(-wallInner, wallInner);
    sy = (centroidY + sign * dist) | 0;
  } else {
    // Open Field: pick one of 4 viewport edges outside the 25x16 tile half-viewport box
    const side = prng.nextInt(4);
    const pad = prng.nextInt(band);
    if (side === 0) {
      // Left edge
      sx = (centroidX - halfW - pad) | 0;
      sy = (centroidY + prng.nextRange(-(halfH + band), halfH + band)) | 0;
    } else if (side === 1) {
      // Right edge
      sx = (centroidX + halfW + pad) | 0;
      sy = (centroidY + prng.nextRange(-(halfH + band), halfH + band)) | 0;
    } else if (side === 2) {
      // Top edge
      sx = (centroidX + prng.nextRange(-(halfW + band), halfW + band)) | 0;
      sy = (centroidY - halfH - pad) | 0;
    } else {
      // Bottom edge
      sx = (centroidX + prng.nextRange(-(halfW + band), halfW + band)) | 0;
      sy = (centroidY + halfH + pad) | 0;
    }
  }

  clampAndSlideStagePos(seed, layout, sx, sy, 640, outPos, outOffset);
}
