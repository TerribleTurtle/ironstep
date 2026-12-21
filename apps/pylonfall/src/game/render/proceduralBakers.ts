import { Graphics, Rectangle, Texture, TextureSource } from 'pixi.js';
import {
  BUILDING_NONE,
  POWER_STATE_DRAINING,
  POWER_STATE_UNPOWERED,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  UNIT_KIND_BREAKER,
  UNIT_KIND_IDS,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  getBuildingDef,
} from '../sim/config.ts';
import type { PlaceableBuildingId } from '../sim/config.ts';
import {
  BACKDROP_THEME,
  CORE_BAR_THEME,
  POWER_OVERLAY_THEME,
  RENDER_TIMING,
  TERRAIN_FRAME_THEME,
  TILE_PX,
  TILE_THEMES,
  UNIT_ARCHETYPE_THEMES,
  UNIT_ATLAS_THEME,
  getBuildingTheme,
  getTileTheme,
  hexColorToNumber,
} from './theme.ts';
import type { BuildingPalette, BuildingShapeKind } from './theme.ts';

export type BuildingPaletteRole = keyof BuildingPalette;

export interface BuildingShapeRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly role: BuildingPaletteRole;
  readonly ghost: boolean;
}

/**
 * Single source of truth for building tile silhouettes shared between baked
 * Canvas2D tiles (`drawBuildingTile`) and vector placement ghosts (`drawHoverBuildingGhost`).
 * Outer borders carry `ghost: false` while inner structural pits (such as
 * `turret_mortar`'s `(4,4,8,8)` border pit) remain `ghost: true`.
 */
export const BUILDING_SHAPE_RECTS = {
  none: [],
  wall: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 2, y: 2, w: TILE_PX - 4, h: 3, role: 'accent', ghost: true },
  ],
  core: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 4, y: 4, w: TILE_PX - 8, h: TILE_PX - 8, role: 'core', ghost: true },
  ],
  pylon: [
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'border', ghost: false },
    { x: 2, y: 2, w: TILE_PX - 4, h: TILE_PX - 4, role: 'fill', ghost: true },
    { x: 4, y: 4, w: TILE_PX - 8, h: TILE_PX - 8, role: 'accent', ghost: true },
    { x: 6, y: 6, w: TILE_PX - 12, h: TILE_PX - 12, role: 'core', ghost: true },
  ],
  extractor: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 3, y: 3, w: TILE_PX - 6, h: 3, role: 'accent', ghost: true },
    { x: 3, y: TILE_PX - 6, w: TILE_PX - 6, h: 3, role: 'accent', ghost: true },
    { x: 5, y: 5, w: TILE_PX - 10, h: TILE_PX - 10, role: 'core', ghost: true },
  ],
  turret_pulse: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 3, y: 3, w: TILE_PX - 6, h: TILE_PX - 6, role: 'accent', ghost: true },
    { x: 6, y: 2, w: 4, h: 7, role: 'core', ghost: true },
  ],
  turret_gatling: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 3, y: 6, w: TILE_PX - 6, h: 7, role: 'accent', ghost: true },
    { x: 4, y: 1, w: 3, h: 7, role: 'core', ghost: true },
    { x: 9, y: 1, w: 3, h: 7, role: 'core', ghost: true },
  ],
  turret_mortar: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 2, y: 2, w: TILE_PX - 4, h: TILE_PX - 4, role: 'accent', ghost: true },
    { x: 4, y: 4, w: TILE_PX - 8, h: TILE_PX - 8, role: 'border', ghost: true },
    { x: 6, y: 6, w: 4, h: 4, role: 'core', ghost: true },
  ],
  turret_laser: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 4, y: 4, w: TILE_PX - 8, h: TILE_PX - 8, role: 'accent', ghost: true },
    { x: 6, y: 1, w: 4, h: 14, role: 'core', ghost: true },
  ],
  turret_arc: [
    { x: 0, y: 0, w: TILE_PX, h: TILE_PX, role: 'border', ghost: false },
    { x: 1, y: 1, w: TILE_PX - 2, h: TILE_PX - 2, role: 'fill', ghost: true },
    { x: 3, y: 3, w: 3, h: 10, role: 'accent', ghost: true },
    { x: 10, y: 3, w: 3, h: 10, role: 'accent', ghost: true },
    { x: 5, y: 6, w: 6, h: 4, role: 'core', ghost: true },
  ],
} as const satisfies Record<BuildingShapeKind, readonly BuildingShapeRect[]>;

export interface CoreHpBarLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fillWidth: number;
  readonly ratio: number;
  readonly tone: 'healthy' | 'warn' | 'critical';
  readonly coreLeft: number;
  readonly coreTop: number;
  readonly coreWidth: number;
}

export function drawDashedLine(
  g: Graphics,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  dashPx: number,
  gapPx: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (dist <= 0.5) return;
  const ux = dx / dist;
  const uy = dy / dist;
  const step = Math.max(1, dashPx + gapPx);
  for (let d = 0; d < dist; d += step) {
    const end = Math.min(dist, d + dashPx);
    g.moveTo(x0 + ux * d, y0 + uy * d);
    g.lineTo(x0 + ux * end, y0 + uy * end);
  }
}

export function drawHoverBuildingGhost(
  g: Graphics,
  buildingId: PlaceableBuildingId,
  px: number,
  py: number,
  tintColor: number | null,
  alpha: number,
): void {
  const theme = getBuildingTheme(buildingId);
  const rects = BUILDING_SHAPE_RECTS[theme.shape];
  if (rects.length === 0) {
    return;
  }

  const borderCol = tintColor ?? hexColorToNumber(theme.healthy.border);
  const fillCol = tintColor ?? hexColorToNumber(theme.healthy.fill);
  const accentCol = tintColor ?? hexColorToNumber(theme.healthy.accent);
  const coreCol = tintColor ?? hexColorToNumber(theme.healthy.core);

  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (rect === undefined || !rect.ghost) continue;
    const color =
      rect.role === 'border'
        ? borderCol
        : rect.role === 'fill'
          ? fillCol
          : rect.role === 'accent'
            ? accentCol
            : coreCol;
    g.rect(px + rect.x, py + rect.y, rect.w, rect.h).fill({ color, alpha });
  }
}

/**
 * Pure decision helper determining whether a dirty building delta should trigger
 * an immediate canvas upload or wait for the damage-redraw throttle window.
 */
export function shouldUploadBuildingsNow(
  hasStructuralChange: boolean,
  nowMs: number,
  lastUploadMs: number,
  minIntervalMs: number = RENDER_TIMING.buildingDamageRedrawMinMs,
): boolean {
  if (hasStructuralChange || lastUploadMs < 0) {
    return true;
  }
  return nowMs - lastUploadMs >= minIntervalMs;
}

/**
 * Pure layout math for the world-scaled vector Core HP rim bar mounted cleanly
 * above the 3x3 Core footprint (never covering the center Core tile or starter ore).
 */
export function computeCoreHpBarLayout(
  mapWidth: number,
  mapHeight: number,
  coreHalfExtent: number,
  coreHp: number,
  coreMaxHp: number,
): CoreHpBarLayout {
  const coreTileX = mapWidth >> 1;
  const coreTileY = mapHeight >> 1;
  const coreLeft = (coreTileX - coreHalfExtent) * TILE_PX;
  const coreTop = (coreTileY - coreHalfExtent) * TILE_PX;
  const coreWidth = (coreHalfExtent * 2 + 1) * TILE_PX;
  const width = coreWidth + CORE_BAR_THEME.extraWidthPx;
  const height = CORE_BAR_THEME.heightPx;
  const x = coreLeft - CORE_BAR_THEME.extraWidthPx * 0.5;
  const y = coreTop - CORE_BAR_THEME.gapAboveCorePx - height;
  const ratio =
    coreMaxHp > 0 ? Math.max(0, Math.min(1, coreHp / coreMaxHp)) : 0;
  const innerWidth = Math.max(0, width - 2);
  const fillWidth = ratio > 0 ? Math.max(1, innerWidth * ratio) : 0;
  const tone: 'healthy' | 'warn' | 'critical' =
    ratio <= CORE_BAR_THEME.criticalRatio
      ? 'critical'
      : ratio <= CORE_BAR_THEME.warnRatio
        ? 'warn'
        : 'healthy';
  return {
    x,
    y,
    width,
    height,
    fillWidth,
    ratio,
    tone,
    coreLeft,
    coreTop,
    coreWidth,
  };
}

export function drawCoreHpBarGraphics(g: Graphics, layout: CoreHpBarLayout): void {
  g.clear();
  const fillColor =
    layout.tone === 'critical'
      ? CORE_BAR_THEME.criticalFill
      : layout.tone === 'warn'
        ? CORE_BAR_THEME.warnFill
        : CORE_BAR_THEME.healthyFill;
  const borderColor =
    layout.tone === 'critical'
      ? CORE_BAR_THEME.criticalFill
      : layout.tone === 'warn'
        ? CORE_BAR_THEME.warnFill
        : CORE_BAR_THEME.trackBorder;

  // Subtle corner anchor ticks tying the rim bar to the top corners of the 3x3 Core
  const tickLen = CORE_BAR_THEME.anchorTickLengthPx;
  g.moveTo(layout.coreLeft + 1, layout.coreTop);
  g.lineTo(layout.coreLeft + 1, layout.coreTop - tickLen);
  g.moveTo(layout.coreLeft + layout.coreWidth - 1, layout.coreTop);
  g.lineTo(layout.coreLeft + layout.coreWidth - 1, layout.coreTop - tickLen);
  g.stroke({ width: 1, color: fillColor, alpha: 0.65 });

  // Basalt bezel & track
  g.rect(layout.x, layout.y, layout.width, layout.height)
    .fill({ color: CORE_BAR_THEME.trackFill, alpha: CORE_BAR_THEME.trackAlpha })
    .stroke({ width: CORE_BAR_THEME.borderWidthPx, color: borderColor, alpha: 0.92 });

  // Live vector HP fill
  if (layout.fillWidth > 0) {
    g.rect(layout.x + 1, layout.y + 1, layout.fillWidth, layout.height - 2).fill({
      color: fillColor,
      alpha: 0.96,
    });
  }

  // Quarter-integrity divider ticks (25% / 50% / 75%) for instant visual readability
  const innerW = Math.max(0, layout.width - 2);
  for (let q = 1; q <= 3; q++) {
    const tx = layout.x + 1 + (innerW * q) / 4;
    g.moveTo(tx, layout.y + 1);
    g.lineTo(tx, layout.y + layout.height - 1);
  }
  g.stroke({ width: 1, color: CORE_BAR_THEME.tickColor, alpha: CORE_BAR_THEME.tickAlpha });
}

export function drawBackdropGraphics(
  g: Graphics,
  worldPxW: number,
  worldPxH: number,
): void {
  g.clear();
  const bleed = BACKDROP_THEME.bleedPx;
  const mid = BACKDROP_THEME.midBandMarginPx;
  const near = BACKDROP_THEME.nearBandMarginPx;
  const rim = BACKDROP_THEME.rimBandMarginPx;

  // Stepped basalt plateau bleed outside 0..worldPxW, 0..worldPxH (zero per-frame cost,
  // keeps terrainCanvas <= 3072px even on 192x192 Stress preset)
  g.rect(-bleed, -bleed, worldPxW + bleed * 2, worldPxH + bleed * 2).fill(
    BACKDROP_THEME.farFill,
  );
  g.rect(-mid, -mid, worldPxW + mid * 2, worldPxH + mid * 2)
    .fill(BACKDROP_THEME.midFill)
    .stroke({
      width: 1,
      color: BACKDROP_THEME.contourStrokeColor,
      alpha: BACKDROP_THEME.contourStrokeAlpha * 0.7,
    });
  g.rect(-near, -near, worldPxW + near * 2, worldPxH + near * 2)
    .fill(BACKDROP_THEME.nearFill)
    .stroke({
      width: 1,
      color: BACKDROP_THEME.contourStrokeColor,
      alpha: BACKDROP_THEME.contourStrokeAlpha,
    });
  g.rect(-rim, -rim, worldPxW + rim * 2, worldPxH + rim * 2).fill(
    BACKDROP_THEME.rimFill,
  );
}

/**
 * Build a single procedural texture atlas (96x32) containing 3 distinct enemy
 * archetypes (Swarmer, Armored Breaker, Runner) on one shared TextureSource.
 */
export function createProceduralUnitAtlasCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = UNIT_ATLAS_THEME.canvasWidth;
  canvas.height = UNIT_ATLAS_THEME.canvasHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for procedural unit atlas');
  }

  // Slot 0 (0..31, 0..31): Swarmer — high-contrast ember diamond chitin
  const sw = UNIT_ARCHETYPE_THEMES[UNIT_KIND_SWARMER];
  ctx.save();
  ctx.translate(sw.centerX, sw.centerY);
  ctx.beginPath();
  ctx.arc(0, 0, sw.outerRadius, 0, Math.PI * 2);
  ctx.fillStyle = sw.outerFill;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, -UNIT_ATLAS_THEME.swarmerDiamondTip);
  ctx.lineTo(UNIT_ATLAS_THEME.swarmerDiamondHalf, 0);
  ctx.lineTo(0, UNIT_ATLAS_THEME.swarmerDiamondTip);
  ctx.lineTo(-UNIT_ATLAS_THEME.swarmerDiamondHalf, 0);
  ctx.closePath();
  ctx.fillStyle = sw.bodyFill;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, sw.coreRadius, 0, Math.PI * 2);
  ctx.fillStyle = sw.coreFill;
  ctx.fill();
  ctx.restore();

  // Slot 1 (32..63, 0..31): Armored Breaker — heavy crimson hull + steel shoulder armor
  const br = UNIT_ARCHETYPE_THEMES[UNIT_KIND_BREAKER];
  ctx.save();
  ctx.translate(br.centerX, br.centerY);
  ctx.beginPath();
  ctx.arc(0, 0, br.outerRadius, 0, Math.PI * 2);
  ctx.fillStyle = br.outerFill;
  ctx.fill();

  const hullR = UNIT_ATLAS_THEME.breakerHullRadius;
  const cut = hullR * 0.45;
  ctx.beginPath();
  ctx.moveTo(-cut, -hullR);
  ctx.lineTo(cut, -hullR);
  ctx.lineTo(hullR, -cut);
  ctx.lineTo(hullR, cut);
  ctx.lineTo(cut, hullR);
  ctx.lineTo(-cut, hullR);
  ctx.lineTo(-hullR, cut);
  ctx.lineTo(-hullR, -cut);
  ctx.closePath();
  ctx.fillStyle = br.bodyFill;
  ctx.fill();

  const pw = UNIT_ATLAS_THEME.breakerPlateWidth;
  const ph = UNIT_ATLAS_THEME.breakerPlateHeight;
  const pox = UNIT_ATLAS_THEME.breakerPlateOffsetX;
  ctx.fillStyle = br.accentFill;
  ctx.fillRect(-pox - pw * 0.5, -ph * 0.5, pw, ph);
  ctx.fillRect(pox - pw * 0.5, -ph * 0.5, pw, ph);

  ctx.beginPath();
  ctx.arc(0, 0, br.coreRadius, 0, Math.PI * 2);
  ctx.fillStyle = br.coreFill;
  ctx.fill();
  ctx.restore();

  // Slot 2 (64..95, 0..31): Runner — sleek magenta/violet flanking dart
  const rn = UNIT_ARCHETYPE_THEMES[UNIT_KIND_RUNNER];
  ctx.save();
  ctx.translate(rn.centerX, rn.centerY);
  ctx.beginPath();
  ctx.arc(0, 0, rn.outerRadius, 0, Math.PI * 2);
  ctx.fillStyle = rn.outerFill;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, UNIT_ATLAS_THEME.runnerNoseY);
  ctx.lineTo(UNIT_ATLAS_THEME.runnerWingHalfX, UNIT_ATLAS_THEME.runnerTailY);
  ctx.lineTo(0, UNIT_ATLAS_THEME.runnerNotchY);
  ctx.lineTo(-UNIT_ATLAS_THEME.runnerWingHalfX, UNIT_ATLAS_THEME.runnerTailY);
  ctx.closePath();
  ctx.fillStyle = rn.bodyFill;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, -1, rn.coreRadius, 0, Math.PI * 2);
  ctx.fillStyle = rn.coreFill;
  ctx.fill();
  ctx.restore();

  return canvas;
}

/**
 * Slice 3 archetype sub-textures from a single shared TextureSource atlas.
 * Guarantees all 3 enemy ParticleContainers share one GPU texture atlas.
 */
export function createArchetypeAtlasTextures(atlasSource: TextureSource): readonly Texture[] {
  const slot = UNIT_ATLAS_THEME.slotSize;
  return UNIT_KIND_IDS.map((kindId) => {
    const theme = UNIT_ARCHETYPE_THEMES[kindId];
    return new Texture({
      source: atlasSource,
      frame: new Rectangle(theme.slotIndex * slot, 0, slot, slot),
    });
  });
}

export function createOffscreenCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  // WebGPU's GPUQueue.copyExternalImageToTexture rejects any <canvas> that has no
  // initialized rendering context, so acquire the 2D context up front.
  const ctx = canvas.getContext('2d');
  if (ctx !== null) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  return canvas;
}

export function resolveBuildingPalette(
  buildingId: number,
  hpRatio: number,
  powerState: number,
): BuildingPalette {
  const theme = getBuildingTheme(buildingId);
  const def = getBuildingDef(buildingId);
  if (def.requiresPower) {
    if (powerState === POWER_STATE_UNPOWERED) {
      return theme.unpowered;
    }
    if (powerState === POWER_STATE_DRAINING) {
      return theme.draining;
    }
  }
  if (def.isPowerSource) {
    return hpRatio <= RENDER_TIMING.coreCriticalRatio ? theme.critical : theme.healthy;
  }
  if (hpRatio < RENDER_TIMING.damageCriticalRatio) {
    return theme.critical;
  }
  if (hpRatio < RENDER_TIMING.damageMidRatio) {
    return theme.damaged;
  }
  return theme.healthy;
}

export function drawBuildingTile(
  ctx: CanvasRenderingContext2D,
  buildingId: number,
  px: number,
  py: number,
  hpRatio: number,
  powerState: number,
  capacitorRatio: number,
): void {
  const theme = getBuildingTheme(buildingId);
  const rects = BUILDING_SHAPE_RECTS[theme.shape];
  if (rects.length === 0) {
    return;
  }
  const palette = resolveBuildingPalette(buildingId, hpRatio, powerState);
  const def = getBuildingDef(buildingId);

  let lastFill = '';
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (rect === undefined) continue;
    const fill = palette[rect.role];
    if (fill !== lastFill) {
      ctx.fillStyle = fill;
      lastFill = fill;
    }
    ctx.fillRect(px + rect.x, py + rect.y, rect.w, rect.h);
  }

  // Visual unpowered dimming overlay & offline indicator for power-requiring buildings
  if (def.requiresPower && powerState === POWER_STATE_UNPOWERED) {
    ctx.fillStyle = POWER_OVERLAY_THEME.unpoweredDimOverlay;
    ctx.fillRect(px, py, TILE_PX, TILE_PX);
    ctx.fillStyle = POWER_OVERLAY_THEME.unpoweredSlashColor;
    ctx.fillRect(px + TILE_PX - 4, py + 1, 3, 3);
  } else if (def.capacitorTicks > 0 && powerState === POWER_STATE_DRAINING) {
    const barW = Math.max(1, Math.round((TILE_PX - 4) * capacitorRatio));
    ctx.fillStyle = POWER_OVERLAY_THEME.capacitorBgFill;
    ctx.fillRect(px + 2, py + TILE_PX - 4, TILE_PX - 4, 2);
    ctx.fillStyle = POWER_OVERLAY_THEME.capacitorBarFill;
    ctx.fillRect(px + 2, py + TILE_PX - 4, barW, 2);
  }
}

export function extractStarterOreCoords(
  width: number,
  height: number,
  tiles: Uint8Array,
): Int32Array {
  let count = 0;
  const len = width * height;
  for (let i = 0; i < len; i++) {
    if (tiles[i] === TILE_ORE) {
      count++;
    }
  }
  const coords = new Int32Array(count * 2);
  let write = 0;
  for (let ty = 0; ty < height; ty++) {
    const rowOff = ty * width;
    for (let tx = 0; tx < width; tx++) {
      if (tiles[rowOff + tx] === TILE_ORE) {
        coords[write++] = tx;
        coords[write++] = ty;
      }
    }
  }
  return coords;
}

export function bakeTerrainCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  tiles: Uint8Array,
): boolean {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return false;

  const pxW = width * TILE_PX;
  const pxH = height * TILE_PX;

  const openTheme = TILE_THEMES[TILE_OPEN];
  ctx.fillStyle = openTheme.baseFill;
  ctx.fillRect(0, 0, pxW, pxH);

  for (let ty = 0; ty < height; ty++) {
    const py = ty * TILE_PX;
    const rowOff = ty * width;
    for (let tx = 0; tx < width; tx++) {
      const px = tx * TILE_PX;
      const tile = tiles[rowOff + tx] ?? TILE_OPEN;
      const theme = getTileTheme(tile);

      switch (theme.renderKind) {
        case 'cliff': {
          // Quiet interior basalt (no per-tile horizontal stripes -> zero scanline moire)
          ctx.fillStyle = theme.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          if (((tx * 7 + ty * 13) & 7) === 0) {
            ctx.fillStyle = theme.altFill;
            ctx.fillRect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4);
          }

          // Lit ridge bevels & drop shadows strictly on cliff-to-floor edges
          // (treat out-of-bounds as cliff so perimeter blends into static basalt backdrop)
          const northCliff =
            ty === 0 || (tiles[(ty - 1) * width + tx] ?? TILE_CLIFF) === TILE_CLIFF;
          const southCliff =
            ty === height - 1 ||
            (tiles[(ty + 1) * width + tx] ?? TILE_CLIFF) === TILE_CLIFF;
          const westCliff =
            tx === 0 || (tiles[rowOff + tx - 1] ?? TILE_CLIFF) === TILE_CLIFF;
          const eastCliff =
            tx === width - 1 || (tiles[rowOff + tx + 1] ?? TILE_CLIFF) === TILE_CLIFF;

          const bevel = TERRAIN_FRAME_THEME.cliffEdgeBevelPx;
          const shadow = TERRAIN_FRAME_THEME.cliffEdgeShadowPx;

          if (!northCliff) {
            ctx.fillStyle = theme.accentFill;
            ctx.fillRect(px, py, TILE_PX, bevel);
            ctx.fillStyle = TERRAIN_FRAME_THEME.cliffEdgeCrestFill;
            ctx.fillRect(px, py, TILE_PX, TERRAIN_FRAME_THEME.cliffEdgeCrestPx);
          }
          if (!westCliff) {
            ctx.fillStyle = theme.accentFill;
            ctx.fillRect(px, py, bevel, TILE_PX);
          }
          if (!eastCliff) {
            ctx.fillStyle = theme.highlightFill;
            ctx.fillRect(px + TILE_PX - bevel, py, bevel, TILE_PX);
          }
          if (!southCliff) {
            ctx.fillStyle = TERRAIN_FRAME_THEME.cliffEdgeOverhangFill;
            ctx.fillRect(px, py + TILE_PX - shadow - 1, TILE_PX, 1);
            ctx.fillStyle = theme.highlightFill;
            ctx.fillRect(px, py + TILE_PX - shadow, TILE_PX, shadow);
          }
          break;
        }
        case 'ore': {
          const inset = TERRAIN_FRAME_THEME.oreVeinInsetPx;
          ctx.fillStyle = theme.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = theme.accentFill;
          ctx.fillRect(
            px + inset,
            py + inset,
            TILE_PX - inset * 2,
            TILE_PX - inset * 2,
          );
          ctx.fillStyle = theme.highlightFill;
          ctx.fillRect(px + 5, py + 5, 4, 4);
          ctx.fillRect(px + 9, py + 8, 3, 3);
          break;
        }
        case 'ore_rich': {
          const inset = TERRAIN_FRAME_THEME.richOreInsetPx;
          ctx.fillStyle = theme.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = theme.altFill;
          ctx.fillRect(
            px + inset,
            py + inset,
            TILE_PX - inset * 2,
            TILE_PX - inset * 2,
          );
          ctx.fillStyle = theme.accentFill;
          ctx.fillRect(px + 4, py + 3, 4, 5);
          ctx.fillRect(px + 8, py + 7, 5, 5);
          ctx.fillStyle = theme.highlightFill;
          ctx.fillRect(px + 5, py + 4, 3, 3);
          ctx.fillRect(px + 9, py + 8, 3, 3);
          break;
        }
        case 'rough': {
          ctx.fillStyle = theme.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = theme.altFill;
          ctx.fillRect(px + 1, py + 2, 6, 4);
          ctx.fillRect(px + 8, py + 8, 6, 5);
          ctx.fillStyle = theme.accentFill;
          ctx.fillRect(px + 2, py + 10, 4, 3);
          ctx.fillRect(px + 10, py + 3, 4, 3);
          ctx.fillStyle = theme.highlightFill;
          ctx.fillRect(px + 4, py + 4, 2, 2);
          ctx.fillRect(px + 10, py + 10, 2, 2);
          break;
        }
        case 'portal': {
          const rim = TERRAIN_FRAME_THEME.portalRimInsetPx;
          const core = TERRAIN_FRAME_THEME.portalCoreInsetPx;
          ctx.fillStyle = theme.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = theme.altFill;
          ctx.fillRect(px + rim, py + rim, TILE_PX - rim * 2, TILE_PX - rim * 2);
          ctx.fillStyle = theme.accentFill;
          ctx.fillRect(
            px + core - 1,
            py + core - 1,
            TILE_PX - (core - 1) * 2,
            TILE_PX - (core - 1) * 2,
          );
          ctx.fillStyle = theme.highlightFill;
          ctx.fillRect(
            px + core + 1,
            py + core + 1,
            TILE_PX - (core + 1) * 2,
            TILE_PX - (core + 1) * 2,
          );
          break;
        }
        case 'open':
        default: {
          if (((tx + ty) & 1) === 0) {
            ctx.fillStyle = theme.altFill;
            ctx.fillRect(px, py, TILE_PX, TILE_PX);
          }
          break;
        }
      }
    }
  }

  ctx.strokeStyle = TERRAIN_FRAME_THEME.borderStroke;
  ctx.lineWidth = TERRAIN_FRAME_THEME.borderWidth;
  ctx.strokeRect(1, 1, pxW - 2, pxH - 2);
  return true;
}

export function bakeBuildingsCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  buildings: Uint8Array,
  buildingHp: Uint16Array,
  buildingMaxHp: Uint16Array,
  buildingPowerState: Uint8Array,
  buildingCapacitor: Uint16Array,
  coreHp: number,
  coreMaxHp: number,
): boolean {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return false;

  const pxW = width * TILE_PX;
  const pxH = height * TILE_PX;
  ctx.clearRect(0, 0, pxW, pxH);

  const coreRatio =
    coreMaxHp > 0 ? Math.max(0, Math.min(1, coreHp / coreMaxHp)) : 1;

  for (let ty = 0; ty < height; ty++) {
    const py = ty * TILE_PX;
    const rowOff = ty * width;
    for (let tx = 0; tx < width; tx++) {
      const cell = rowOff + tx;
      const b = buildings[cell] ?? BUILDING_NONE;
      if (b === BUILDING_NONE) continue;

      const def = getBuildingDef(b);
      const px = tx * TILE_PX;
      let hpRatio: number;
      if (def.isPowerSource) {
        hpRatio = coreRatio;
      } else {
        const maxHp = buildingMaxHp[cell] ?? def.maxHp;
        const hp = buildingHp[cell] ?? maxHp;
        hpRatio = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 1;
      }

      const powerState = buildingPowerState[cell] ?? 0;
      const capMax = def.capacitorTicks;
      const capVal = buildingCapacitor[cell] ?? 0;
      const capRatio = capMax > 0 ? Math.max(0, Math.min(1, capVal / capMax)) : 0;

      drawBuildingTile(ctx, b, px, py, hpRatio, powerState, capRatio);
    }
  }
  return true;
}

/**
 * Draws only the active power-link segments directly incident to `focusCell`.
 * Passing `focusCell < 0` clears the overlay so the map stays clutter-free when idle.
 */
export function drawPowerLinksGraphics(
  g: Graphics,
  width: number,
  powerLinks: Int32Array,
  focusCell: number = -1,
): boolean {
  g.clear();
  const pairLen = powerLinks.length;
  if (pairLen < 2 || width <= 0 || focusCell < 0) {
    return false;
  }

  const halfTile = TILE_PX * 0.5;
  let drewAny = false;
  for (let i = 0; i + 1 < pairLen; i += 2) {
    const fromCell = powerLinks[i] ?? -1;
    const toCell = powerLinks[i + 1] ?? -1;
    if (fromCell !== focusCell && toCell !== focusCell) {
      continue;
    }
    const fx = (fromCell % width) * TILE_PX + halfTile;
    const fy = Math.trunc(fromCell / width) * TILE_PX + halfTile;
    const tx = (toCell % width) * TILE_PX + halfTile;
    const ty = Math.trunc(toCell / width) * TILE_PX + halfTile;
    g.moveTo(fx, fy);
    g.lineTo(tx, ty);
    drewAny = true;
  }
  if (!drewAny) {
    return false;
  }
  g.stroke({
    width: POWER_OVERLAY_THEME.linkWidth,
    color: POWER_OVERLAY_THEME.linkColor,
    alpha: POWER_OVERLAY_THEME.linkAlpha,
  });

  for (let i = 0; i + 1 < pairLen; i += 2) {
    const fromCell = powerLinks[i] ?? -1;
    const toCell = powerLinks[i + 1] ?? -1;
    if (fromCell !== focusCell && toCell !== focusCell) {
      continue;
    }
    const otherCell = fromCell === focusCell ? toCell : fromCell;
    const ox = (otherCell % width) * TILE_PX + halfTile;
    const oy = Math.trunc(otherCell / width) * TILE_PX + halfTile;
    g.circle(ox, oy, POWER_OVERLAY_THEME.nodeDotRadius);
  }
  const focusX = (focusCell % width) * TILE_PX + halfTile;
  const focusY = Math.trunc(focusCell / width) * TILE_PX + halfTile;
  g.circle(focusX, focusY, POWER_OVERLAY_THEME.nodeDotRadius);
  g.fill({
    color: POWER_OVERLAY_THEME.nodeDotColor,
    alpha: POWER_OVERLAY_THEME.nodeDotAlpha,
  });
  return true;
}
