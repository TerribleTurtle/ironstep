import type { Graphics } from 'pixi.js';
import {
  BUILDING_NONE,
  MATCH_STATUS_ACTIVE,
  PORTAL_FRONT_MASK_EAST,
  PORTAL_FRONT_MASK_NORTH,
  PORTAL_FRONT_MASK_SOUTH,
  PORTAL_FRONT_MASK_WEST,
  SPAWN_FRONT_PORTAL_MASKS,
  TELEGRAPH_CONFIG,
  WAVE_SPAWN_BURSTS,
} from '../sim/config.ts';
import type { MatchStatus } from '../sim/config.ts';
import { isWaveBurstTelegraphed } from '../sim/hudFormat.ts';
import { computeWorldContainerTransform } from './camera.ts';
import type { CameraState, HudSafeInsets } from './camera.ts';
import { drawDashedLine } from './proceduralBakers.ts';
import { OPENING_PREVIEW_STYLE, TELEGRAPH_THEME, TILE_PX } from './theme.ts';

export interface OffscreenEdgeArrow {
  readonly x: number;
  readonly y: number;
  readonly angleRad: number;
}

export interface TelegraphOverlayInput {
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly portalCoords: Int32Array;
  readonly portalFrontMask: Uint8Array;
  readonly portalPaths: Int32Array | null;
  readonly starterOreCoords: Int32Array;
  readonly latestBuildings: Uint8Array | null;
  readonly latestWave: number;
  readonly latestTick: number;
  readonly latestNextBurstIndex: number;
  readonly latestMatchStatus: MatchStatus;
  readonly prefersReducedMotion: boolean;
  readonly nowMs: number;
}

export interface EdgeArrowsOverlayInput {
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly portalCoords: Int32Array;
  readonly portalFrontMask: Uint8Array;
  readonly latestTick: number;
  readonly latestNextBurstIndex: number;
  readonly latestMatchStatus: MatchStatus;
  readonly camera: CameraState;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly hudSafeInsets: HudSafeInsets;
  readonly prefersReducedMotion: boolean;
  readonly nowMs: number;
}

/**
 * Resolve the active portal bitmask (N=1, E=2, S=4, W=8) currently inside the
 * 15-second pre-burst telegraph lead window, or 0 if no portal is telegraphed.
 */
export function resolveTelegraphedPortalMask(
  nextBurstIndex: number,
  currentTick: number,
  matchStatus: MatchStatus,
): number {
  if (matchStatus !== MATCH_STATUS_ACTIVE || nextBurstIndex < 0) {
    return 0;
  }
  const burst = WAVE_SPAWN_BURSTS[nextBurstIndex];
  if (burst === undefined || !isWaveBurstTelegraphed(burst, currentTick)) {
    return 0;
  }
  return SPAWN_FRONT_PORTAL_MASKS[burst.front];
}

/**
 * Render-only opening-lane preview mask for Burst 0 (North Portal) from 0:00 until
 * the full 15-second crimson telegraph + audio horn window takes over at tick 300.
 * Never alters `isWaveBurstTelegraphed()` or `resolveTelegraphedPortalMask()`.
 */
export function resolveOpeningPreviewPortalMask(
  nextBurstIndex: number,
  currentTick: number,
  matchStatus: MatchStatus,
): number {
  if (matchStatus !== MATCH_STATUS_ACTIVE || nextBurstIndex !== 0) {
    return 0;
  }
  const burst = WAVE_SPAWN_BURSTS[0];
  if (
    burst === undefined ||
    currentTick < 0 ||
    currentTick >= burst.triggerTick ||
    isWaveBurstTelegraphed(burst, currentTick)
  ) {
    return 0;
  }
  return SPAWN_FRONT_PORTAL_MASKS[burst.front];
}

/**
 * Pure screen-space edge indicator projection for off-screen telegraphed portals.
 * Returns `null` when the portal lies inside the visible HUD-safe stage bounds; otherwise
 * returns the inset viewport-edge anchor `(x, y)` and outward heading `angleRad`.
 */
export function computeOffscreenEdgeArrow(
  worldX: number,
  worldY: number,
  camera: CameraState,
  screenWidth: number,
  screenHeight: number,
  marginX: number = TELEGRAPH_THEME.edgeArrowMarginX,
  marginTop: number = TELEGRAPH_THEME.edgeArrowMarginTop,
  marginBottom: number = TELEGRAPH_THEME.edgeArrowMarginBottom,
  safeInsets?: HudSafeInsets,
): OffscreenEdgeArrow | null {
  if (screenWidth <= 0 || screenHeight <= 0) {
    return null;
  }
  const transform = computeWorldContainerTransform(camera, screenWidth, screenHeight);
  const sx = worldX * transform.scale + transform.x;
  const sy = worldY * transform.scale + transform.y;

  const safeLeft = safeInsets !== undefined ? Math.max(0, safeInsets.left) : 0;
  const safeRight = safeInsets !== undefined ? Math.max(0, safeInsets.right) : 0;
  const safeTop = safeInsets !== undefined ? Math.max(0, safeInsets.top) : 0;
  const safeBottom = safeInsets !== undefined ? Math.max(0, safeInsets.bottom) : 0;

  // On-screen portals inside the HUD-safe rect show their pulsing rift beacon directly
  if (
    sx >= safeLeft &&
    sx <= screenWidth - safeRight &&
    sy >= safeTop &&
    sy <= screenHeight - safeBottom
  ) {
    return null;
  }

  const cx = (safeLeft + (screenWidth - safeRight)) * 0.5;
  const cy = (safeTop + (screenHeight - safeBottom)) * 0.5;
  const dx = sx - cx;
  const dy = sy - cy;
  if (dx === 0 && dy === 0) {
    return null;
  }

  const hudPad = TELEGRAPH_THEME.edgeArrowHudPadding;
  const effMarginLeft =
    safeInsets !== undefined ? Math.max(marginX, safeLeft + hudPad) : marginX;
  const effMarginRight =
    safeInsets !== undefined ? Math.max(marginX, safeRight + hudPad) : marginX;
  const effMarginTop =
    safeInsets !== undefined ? Math.max(8, safeTop + hudPad) : Math.max(8, marginTop);
  const effMarginBottom =
    safeInsets !== undefined ? Math.max(8, safeBottom + hudPad) : Math.max(8, marginBottom);

  const minX = Math.min(cx - 4, Math.max(8, effMarginLeft));
  const maxX = Math.max(cx + 4, screenWidth - Math.max(8, effMarginRight));
  const minY = Math.min(cy - 4, effMarginTop);
  const maxY = Math.max(cy + 4, screenHeight - effMarginBottom);

  let t = Number.POSITIVE_INFINITY;
  if (dx > 0) {
    t = Math.min(t, (maxX - cx) / dx);
  } else if (dx < 0) {
    t = Math.min(t, (minX - cx) / dx);
  }
  if (dy > 0) {
    t = Math.min(t, (maxY - cy) / dy);
  } else if (dy < 0) {
    t = Math.min(t, (minY - cy) / dy);
  }

  if (!Number.isFinite(t) || t <= 0) {
    return null;
  }

  return {
    x: Math.max(minX, Math.min(maxX, cx + dx * t)),
    y: Math.max(minY, Math.min(maxY, cy + dy * t)),
    angleRad: Math.atan2(dy, dx),
  };
}

export function resolvePortalFrontMask(
  portalFrontMask: Uint8Array,
  portalIdx: number,
  px: number,
  py: number,
  mapWidth: number,
  mapHeight: number,
): number {
  if (portalIdx < portalFrontMask.length) {
    return portalFrontMask[portalIdx] ?? 0;
  }
  // Fallback heuristic if a synthetic delta omitted portalFrontMask
  const cx = mapWidth * 0.5;
  const cy = mapHeight * 0.5;
  const dx = px - cx;
  const dy = py - cy;
  if (Math.abs(dy) >= Math.abs(dx)) {
    return dy < 0 ? PORTAL_FRONT_MASK_NORTH : PORTAL_FRONT_MASK_SOUTH;
  }
  return dx > 0 ? PORTAL_FRONT_MASK_EAST : PORTAL_FRONT_MASK_WEST;
}

function drawPortalThreatPath(
  g: Graphics,
  paths: Int32Array,
  baseOff: number,
  maxWaypoints: number,
  animMs: number,
  isPreview: boolean,
): void {
  // Gather valid waypoint count for this portal
  let count = 0;
  for (let w = 0; w < maxWaypoints; w++) {
    const tx = paths[baseOff + w * 2] ?? -1;
    const ty = paths[baseOff + w * 2 + 1] ?? -1;
    if (tx < 0 || ty < 0) break;
    count++;
  }
  if (count < 2) return;

  const style = isPreview ? OPENING_PREVIEW_STYLE : TELEGRAPH_THEME;

  // Subtle dashed threat guide along the canyon lane
  for (let w = 0; w + 1 < count; w++) {
    const x0 = ((paths[baseOff + w * 2] ?? 0) + 0.5) * TILE_PX;
    const y0 = ((paths[baseOff + w * 2 + 1] ?? 0) + 0.5) * TILE_PX;
    const x1 = ((paths[baseOff + (w + 1) * 2] ?? 0) + 0.5) * TILE_PX;
    const y1 = ((paths[baseOff + (w + 1) * 2 + 1] ?? 0) + 0.5) * TILE_PX;
    drawDashedLine(g, x0, y0, x1, y1, 6, 5);
  }
  g.stroke({
    width: style.pathGuideWidth,
    color: style.pathGuideColor,
    alpha: style.pathGuideAlpha,
  });

  // Marching directional chevrons along path segments
  const segCount = count - 1;
  const phase =
    ((animMs * 0.001 * style.chevronSpeedCyclesPerSec) % 1 + 1) % 1;
  const chevrons = style.chevronCountPerPortal;
  const chevSize = style.chevronSizePx;

  for (let c = 0; c < chevrons; c++) {
    const u = ((c + phase) / chevrons) * segCount;
    const segIdx = Math.min(segCount - 1, Math.floor(u));
    const frac = u - segIdx;

    const x0 = ((paths[baseOff + segIdx * 2] ?? 0) + 0.5) * TILE_PX;
    const y0 = ((paths[baseOff + segIdx * 2 + 1] ?? 0) + 0.5) * TILE_PX;
    const x1 = ((paths[baseOff + (segIdx + 1) * 2] ?? 0) + 0.5) * TILE_PX;
    const y1 = ((paths[baseOff + (segIdx + 1) * 2 + 1] ?? 0) + 0.5) * TILE_PX;

    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const fx = dx / len;
    const fy = dy / len;
    const nx = -fy;
    const ny = fx;

    const cx = x0 + dx * frac;
    const cy = y0 + dy * frac;
    const tipX = cx + fx * chevSize;
    const tipY = cy + fy * chevSize;
    const wingLX = cx - fx * (chevSize * 0.55) + nx * (chevSize * 0.82);
    const wingLY = cy - fy * (chevSize * 0.55) + ny * (chevSize * 0.82);
    const wingRX = cx - fx * (chevSize * 0.55) - nx * (chevSize * 0.82);
    const wingRY = cy - fy * (chevSize * 0.55) - ny * (chevSize * 0.82);

    const fadeEdge = Math.sin(((c + phase) / chevrons) * Math.PI);
    const alpha = (0.35 + 0.65 * fadeEdge) * style.chevronAlpha;

    g.moveTo(wingLX, wingLY);
    g.lineTo(tipX, tipY);
    g.lineTo(wingRX, wingRY);
    g.stroke({
      width: style.chevronStrokeWidth,
      color: style.chevronColor,
      alpha,
    });

    g.moveTo(wingLX + fx * 1.4, wingLY + fy * 1.4);
    g.lineTo(tipX, tipY);
    g.lineTo(wingRX + fx * 1.4, wingRY + fy * 1.4);
    g.stroke({
      width: 1.0,
      color: style.chevronHighlightColor,
      alpha: alpha * 0.9,
    });
  }
}

export function renderTelegraphOverlay(
  g: Graphics,
  input: TelegraphOverlayInput,
  hasGeometry: boolean,
): boolean {
  const coords = input.portalCoords;
  const portalCount = coords.length >> 1;
  const oreCoords = input.starterOreCoords;
  const showStarterOreRings =
    input.latestWave <= 1 &&
    input.latestMatchStatus === MATCH_STATUS_ACTIVE &&
    oreCoords.length >= 2;
  if (portalCount <= 0 && !showStarterOreRings) {
    if (hasGeometry) {
      g.clear();
    }
    return false;
  }

  g.clear();

  const activeFrontMask = resolveTelegraphedPortalMask(
    input.latestNextBurstIndex,
    input.latestTick,
    input.latestMatchStatus,
  );
  const openingPreviewMask = resolveOpeningPreviewPortalMask(
    input.latestNextBurstIndex,
    input.latestTick,
    input.latestMatchStatus,
  );
  const animMs = input.prefersReducedMotion ? 0 : input.nowMs;
  const waypointsPerPortal = TELEGRAPH_CONFIG.portalPathWaypoints;
  const paths = input.portalPaths;

  // Subtle Wave 1 harvest rings on unharvested starter Ore Veins near Core
  if (showStarterOreRings) {
    const oreCount = oreCoords.length >> 1;
    const pulse = input.prefersReducedMotion
      ? 0.5
      : 0.5 + 0.5 * Math.sin(animMs * TELEGRAPH_THEME.starterOrePulseSpeedRadPerMs);
    const ringR =
      TELEGRAPH_THEME.starterOreMinRadiusPx +
      (TELEGRAPH_THEME.starterOreMaxRadiusPx - TELEGRAPH_THEME.starterOreMinRadiusPx) *
        pulse;
    const buildings = input.latestBuildings;
    for (let i = 0; i < oreCount; i++) {
      const ox = oreCoords[i * 2] ?? -1;
      const oy = oreCoords[i * 2 + 1] ?? -1;
      if (ox < 0 || oy < 0 || ox >= input.mapWidth || oy >= input.mapHeight) {
        continue;
      }
      const cell = oy * input.mapWidth + ox;
      if ((buildings?.[cell] ?? BUILDING_NONE) !== BUILDING_NONE) {
        continue;
      }
      const wx = (ox + 0.5) * TILE_PX;
      const wy = (oy + 0.5) * TILE_PX;
      g.circle(wx, wy, ringR);
      g.stroke({
        width: 1.4,
        color: TELEGRAPH_THEME.starterOreRingColor,
        alpha: 0.34 + pulse * 0.28,
      });
      g.circle(wx, wy, TELEGRAPH_THEME.starterOreMinRadiusPx - 1.5);
      g.stroke({
        width: 1.0,
        color: TELEGRAPH_THEME.starterOreHighlightColor,
        alpha: 0.24 + pulse * 0.22,
      });
    }
  }

  for (let p = 0; p < portalCount; p++) {
    const px = coords[p * 2] ?? -1;
    const py = coords[p * 2 + 1] ?? -1;
    if (px < 0 || py < 0 || px >= input.mapWidth || py >= input.mapHeight) {
      continue;
    }
    const wx = (px + 0.5) * TILE_PX;
    const wy = (py + 0.5) * TILE_PX;
    const portalMask = resolvePortalFrontMask(
      input.portalFrontMask,
      p,
      px,
      py,
      input.mapWidth,
      input.mapHeight,
    );
    const isTelegraphed =
      activeFrontMask !== 0 && (portalMask & activeFrontMask) !== 0;
    const isOpeningPreview =
      !isTelegraphed &&
      openingPreviewMask !== 0 &&
      (portalMask & openingPreviewMask) !== 0;

    if (isTelegraphed) {
      // Active pre-burst crimson/ember expanding shockwave + rotating rift spokes
      const cycle =
        (animMs % TELEGRAPH_THEME.activePulsePeriodMs) /
        TELEGRAPH_THEME.activePulsePeriodMs;
      const expandR =
        TELEGRAPH_THEME.activeOuterRadiusMinPx +
        (TELEGRAPH_THEME.activeOuterRadiusMaxPx -
          TELEGRAPH_THEME.activeOuterRadiusMinPx) *
          cycle;
      const expandAlpha = (1 - cycle) * 0.72 + 0.14;

      g.circle(wx, wy, expandR);
      g.stroke({
        width: 2.2,
        color: TELEGRAPH_THEME.activeRingColor,
        alpha: expandAlpha,
      });

      g.circle(wx, wy, TELEGRAPH_THEME.idleOuterRadiusPx);
      g.fill({ color: TELEGRAPH_THEME.activeRingColor, alpha: 0.16 });
      g.stroke({
        width: 2.0,
        color: TELEGRAPH_THEME.activeAccentColor,
        alpha: 0.88,
      });

      // Rotating 4-spoke threat cross inside portal rift
      const rot = animMs * TELEGRAPH_THEME.activeRotateSpeedRadPerMs + p * 0.7;
      for (let s = 0; s < 4; s++) {
        const a = rot + s * (Math.PI * 0.5);
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        g.moveTo(wx + ca * 7, wy + sa * 7);
        g.lineTo(wx + ca * 17, wy + sa * 17);
      }
      g.stroke({
        width: 2.0,
        color: TELEGRAPH_THEME.activeCoreColor,
        alpha: 0.9,
      });

      g.circle(wx, wy, 6);
      g.fill({ color: TELEGRAPH_THEME.activeCoreColor, alpha: 0.82 });

      // Animated flow-path threat chevrons marching from portal into the canyon lane
      if (paths !== null && paths.length >= (p + 1) * waypointsPerPortal * 2) {
        drawPortalThreatPath(
          g,
          paths,
          p * waypointsPerPortal * 2,
          waypointsPerPortal,
          animMs,
          false,
        );
      }
    } else {
      // Persistent idle violet rift beacon
      const pulse = input.prefersReducedMotion
        ? 0.5
        : 0.5 + 0.5 * Math.sin(animMs * TELEGRAPH_THEME.idlePulseSpeedRadPerMs + p * 1.4);
      const outerR = TELEGRAPH_THEME.idleOuterRadiusPx + pulse * 3.5;

      g.circle(wx, wy, outerR);
      g.fill({ color: TELEGRAPH_THEME.idleRingColor, alpha: 0.08 + pulse * 0.06 });
      g.stroke({
        width: 1.5,
        color: TELEGRAPH_THEME.idleRingColor,
        alpha: TELEGRAPH_THEME.idleOuterAlpha + pulse * 0.18,
      });

      // Slowly rotating violet diamond glyph
      const rot = animMs * TELEGRAPH_THEME.idleRotateSpeedRadPerMs + p * 0.8;
      const innerR = TELEGRAPH_THEME.idleInnerRadiusPx;
      for (let s = 0; s < 4; s++) {
        const a0 = rot + s * (Math.PI * 0.5);
        const a1 = a0 + Math.PI * 0.5;
        g.moveTo(wx + Math.cos(a0) * innerR, wy + Math.sin(a0) * innerR);
        g.lineTo(wx + Math.cos(a1) * innerR, wy + Math.sin(a1) * innerR);
      }
      g.stroke({
        width: 1.4,
        color: TELEGRAPH_THEME.idleInnerColor,
        alpha: TELEGRAPH_THEME.idleInnerAlpha,
      });

      g.circle(wx, wy, 4.5);
      g.fill({ color: TELEGRAPH_THEME.idleCoreColor, alpha: 0.65 + pulse * 0.2 });

      // Render-only North Portal opening-lane preview from 0:00 (amber outer halo + lane guide)
      if (isOpeningPreview) {
        const previewPulse = input.prefersReducedMotion
          ? 0.5
          : 0.5 + 0.5 * Math.sin(animMs * OPENING_PREVIEW_STYLE.pulseSpeedRadPerMs);
        const previewR =
          OPENING_PREVIEW_STYLE.ringMinRadiusPx +
          (OPENING_PREVIEW_STYLE.ringMaxRadiusPx -
            OPENING_PREVIEW_STYLE.ringMinRadiusPx) *
            previewPulse;
        g.circle(wx, wy, previewR);
        g.stroke({
          width: 1.8,
          color: OPENING_PREVIEW_STYLE.ringColor,
          alpha: 0.36 + previewPulse * 0.32,
        });
        if (paths !== null && paths.length >= (p + 1) * waypointsPerPortal * 2) {
          drawPortalThreatPath(
            g,
            paths,
            p * waypointsPerPortal * 2,
            waypointsPerPortal,
            animMs,
            true,
          );
        }
      }
    }
  }

  return true;
}

export function renderEdgeArrowsOverlay(
  g: Graphics,
  input: EdgeArrowsOverlayInput,
  hasGeometry: boolean,
): boolean {
  const activeFrontMask = resolveTelegraphedPortalMask(
    input.latestNextBurstIndex,
    input.latestTick,
    input.latestMatchStatus,
  );
  const coords = input.portalCoords;
  const portalCount = coords.length >> 1;

  if (activeFrontMask === 0 || portalCount <= 0) {
    if (hasGeometry) {
      g.clear();
    }
    return false;
  }

  g.clear();
  const pulse = input.prefersReducedMotion
    ? 1
    : 0.72 + 0.28 * Math.sin(input.nowMs * 0.009);
  const size = TELEGRAPH_THEME.edgeArrowSizePx;
  let drewAny = false;

  for (let p = 0; p < portalCount; p++) {
    const px = coords[p * 2] ?? -1;
    const py = coords[p * 2 + 1] ?? -1;
    if (px < 0 || py < 0) continue;
    const portalMask = resolvePortalFrontMask(
      input.portalFrontMask,
      p,
      px,
      py,
      input.mapWidth,
      input.mapHeight,
    );
    if ((portalMask & activeFrontMask) === 0) continue;

    const arrow = computeOffscreenEdgeArrow(
      (px + 0.5) * TILE_PX,
      (py + 0.5) * TILE_PX,
      input.camera,
      input.screenWidth,
      input.screenHeight,
      TELEGRAPH_THEME.edgeArrowMarginX,
      TELEGRAPH_THEME.edgeArrowMarginTop,
      TELEGRAPH_THEME.edgeArrowMarginBottom,
      input.hudSafeInsets,
    );
    if (arrow === null) continue;

    const ca = Math.cos(arrow.angleRad);
    const sa = Math.sin(arrow.angleRad);
    const nx = -sa;
    const ny = ca;

    const tipX = arrow.x + ca * size;
    const tipY = arrow.y + sa * size;
    const baseLX = arrow.x - ca * (size * 0.7) + nx * (size * 0.78);
    const baseLY = arrow.y - sa * (size * 0.7) + ny * (size * 0.78);
    const baseRX = arrow.x - ca * (size * 0.7) - nx * (size * 0.78);
    const baseRY = arrow.y - sa * (size * 0.7) - ny * (size * 0.78);

    g.poly([tipX, tipY, baseLX, baseLY, baseRX, baseRY], true);
    g.fill({ color: TELEGRAPH_THEME.edgeArrowFillColor, alpha: 0.9 * pulse });
    g.stroke({
      width: 1.8,
      color: TELEGRAPH_THEME.edgeArrowStrokeColor,
      alpha: 0.95 * pulse,
    });

    g.circle(arrow.x, arrow.y, 2.5);
    g.fill({ color: TELEGRAPH_THEME.edgeArrowCoreColor, alpha: 0.95 * pulse });
    drewAny = true;
  }

  return drewAny;
}
