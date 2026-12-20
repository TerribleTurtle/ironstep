import type { Graphics } from 'pixi.js';
import type { PendingBlueprint, TeammateCursorState } from '../net/overlayTypes.ts';
import {
  BUILDING_NONE,
  BUILDING_WALL,
  PLACEABLE_BUILDING_IDS,
  getBuildingDef,
  getTurretDef,
} from '../sim/config.ts';
import type { PlaceableBuildingId } from '../sim/config.ts';
import { formatPlacementFeedback } from '../sim/placement.ts';
import type { PlacementEvaluation } from '../sim/placement.ts';
import { shouldShowPlacementFeedback } from './canvasInput.ts';
import type { CanvasToolMode, PlacementFeedbackState } from './canvasInput.ts';
import { drawDashedLine, drawHoverBuildingGhost } from './proceduralBakers.ts';
import {
  CURSOR_THEME,
  POWER_OVERLAY_THEME,
  TILE_PX,
  getPlayerSlotTheme,
} from './theme.ts';

export interface ActivePlacementFlash {
  readonly tileX: number;
  readonly tileY: number;
  readonly playerId: number;
  readonly buildingId: PlaceableBuildingId;
  readonly startMs: number;
}

export const MAX_ACTIVE_PLACEMENT_FLASHES = 64 as const;

export function computeTeammateCursorAlpha(
  elapsedMs: number,
  holdMs: number = CURSOR_THEME.teammateIdleHoldMs,
  fadeMs: number = CURSOR_THEME.teammateIdleFadeMs,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= holdMs) {
    return 1;
  }
  if (fadeMs <= 0 || elapsedMs >= holdMs + fadeMs) {
    return 0;
  }
  return Math.max(0, Math.min(1, 1 - (elapsedMs - holdMs) / fadeMs));
}

export function computePlacementFlashEnvelope(
  elapsedMs: number,
  reducedMotion: boolean,
  durationMs: number = CURSOR_THEME.placementFlashDurationMs,
  maxExpandPx: number = CURSOR_THEME.placementFlashMaxExpandPx,
): { readonly alpha: number; readonly expandPx: number } | null {
  if (!Number.isFinite(elapsedMs) || durationMs <= 0 || elapsedMs >= durationMs) {
    return null;
  }
  const progress = Math.max(0, Math.min(1, elapsedMs / durationMs));
  const rem = 1 - progress;
  return {
    alpha: rem * rem,
    expandPx: reducedMotion ? 1.5 : 0.75 + progress * maxExpandPx,
  };
}

export function drawCornerBrackets(
  g: Graphics,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  arm: number,
): void {
  g.moveTo(x0, y0 + arm);
  g.lineTo(x0, y0);
  g.lineTo(x0 + arm, y0);
  g.moveTo(x1 - arm, y0);
  g.lineTo(x1, y0);
  g.lineTo(x1, y0 + arm);
  g.moveTo(x1, y1 - arm);
  g.lineTo(x1, y1);
  g.lineTo(x1 - arm, y1);
  g.moveTo(x0 + arm, y1);
  g.lineTo(x0, y1);
  g.lineTo(x0, y1 - arm);
}

export function drawTileCross(
  g: Graphics,
  px: number,
  py: number,
  inset: number,
): void {
  g.moveTo(px + inset, py + inset);
  g.lineTo(px + TILE_PX - inset, py + TILE_PX - inset);
  g.moveTo(px + TILE_PX - inset, py + inset);
  g.lineTo(px + inset, py + TILE_PX - inset);
}

export function drawHoveredBuildingRanges(
  g: Graphics,
  bld: number,
  cx: number,
  cy: number,
  mapWidth: number,
  mapHeight: number,
): void {
  if (bld === BUILDING_NONE) {
    return;
  }
  const hoveredDef = getBuildingDef(bld);
  const hoveredCenterX = hoveredDef.isPowerSource
    ? ((mapWidth >> 1) + 0.5) * TILE_PX
    : cx;
  const hoveredCenterY = hoveredDef.isPowerSource
    ? ((mapHeight >> 1) + 0.5) * TILE_PX
    : cy;
  if (hoveredDef.relayRangeTiles > 0) {
    g.circle(hoveredCenterX, hoveredCenterY, hoveredDef.relayRangeTiles * TILE_PX);
    g.stroke({
      width: POWER_OVERLAY_THEME.rangeRingWidth,
      color: POWER_OVERLAY_THEME.rangeRingColor,
      alpha: POWER_OVERLAY_THEME.rangeRingAlpha,
    });
  }
  const hoveredTurret = getTurretDef(hoveredDef.id);
  if (hoveredTurret !== null) {
    g.circle(cx, cy, hoveredTurret.rangeTiles * TILE_PX);
    g.stroke({
      width: POWER_OVERLAY_THEME.turretRangeRingWidth,
      color: POWER_OVERLAY_THEME.turretRangeRingColor,
      alpha: POWER_OVERLAY_THEME.turretRangeRingAlpha,
    });
  }
}

export function drawRejectedFlash(
  g: Graphics,
  rejectedFlashUntilMs: number,
  rejectedFlashTileX: number,
  rejectedFlashTileY: number,
  prefersReducedMotion: boolean,
  nowMs: number,
): void {
  const remaining = rejectedFlashUntilMs - nowMs;
  if (remaining <= 0) return;
  const progress =
    1 - Math.min(1, remaining / CURSOR_THEME.rejectFlashDurationMs);
  const expand = prefersReducedMotion
    ? 2
    : 1 + progress * CURSOR_THEME.rejectFlashExpandPx;
  const fade = Math.max(0.15, 1 - progress);
  const fx = rejectedFlashTileX * TILE_PX;
  const fy = rejectedFlashTileY * TILE_PX;

  g.rect(fx - expand, fy - expand, TILE_PX + expand * 2, TILE_PX + expand * 2);
  g.fill({ color: CURSOR_THEME.rejectFlashColor, alpha: 0.22 * fade });
  g.stroke({
    width: 2.2,
    color: CURSOR_THEME.rejectFlashColor,
    alpha: 0.95 * fade,
  });
}

export interface HoverCursorOverlayInput {
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly hoverTileX: number;
  readonly hoverTileY: number;
  readonly activeTool: CanvasToolMode;
  readonly selectedBuildingId: PlaceableBuildingId;
  readonly hoveredBuildingId: number;
  readonly hasPlannedBuildAtHover: boolean;
  readonly evaluation: PlacementEvaluation | null;
  readonly keyboardReticleActive: boolean;
  readonly rejectedFlashUntilMs: number;
  readonly rejectedFeedbackUntilMs: number;
  readonly rejectedFlashTileX: number;
  readonly rejectedFlashTileY: number;
  readonly rejectedPulseSeq: number;
  readonly prefersReducedMotion: boolean;
  readonly nowMs: number;
}

export interface HoverCursorOverlayResult {
  readonly feedbackAction: 'unchanged' | 'clear' | 'set';
  readonly feedback: PlacementFeedbackState | null;
}

/**
 * Stateless vector renderer for the local tactical cursor, range previews,
 * power-link previews, placement ghost, keyboard reticle, and click-reject flash.
 * Side effects (`emitTileInspection` / `emitPlacementFeedback`) stay in `PixiSwarmRenderer`.
 */
export function drawHoverCursorOverlay(
  g: Graphics,
  input: HoverCursorOverlayInput,
): HoverCursorOverlayResult {
  g.clear();

  const flashActive =
    input.rejectedFlashUntilMs > input.nowMs &&
    input.rejectedFlashTileX >= 0 &&
    input.rejectedFlashTileY >= 0;

  if (
    input.hoverTileX < 0 ||
    input.hoverTileY < 0 ||
    input.hoverTileX >= input.mapWidth ||
    input.hoverTileY >= input.mapHeight
  ) {
    if (flashActive) {
      drawRejectedFlash(
        g,
        input.rejectedFlashUntilMs,
        input.rejectedFlashTileX,
        input.rejectedFlashTileY,
        input.prefersReducedMotion,
        input.nowMs,
      );
      return { feedbackAction: 'unchanged', feedback: null };
    }
    return { feedbackAction: 'clear', feedback: null };
  }

  const bld = input.hoveredBuildingId;
  const px = input.hoverTileX * TILE_PX;
  const py = input.hoverTileY * TILE_PX;
  const cx = (input.hoverTileX + 0.5) * TILE_PX;
  const cy = (input.hoverTileY + 0.5) * TILE_PX;

  let strokeColor: number;
  let feedbackResult: HoverCursorOverlayResult = {
    feedbackAction: 'unchanged',
    feedback: null,
  };

  if (input.activeTool === 'inspect') {
    strokeColor = CURSOR_THEME.placeInspectOccupiedColor;
    feedbackResult = { feedbackAction: 'clear', feedback: null };
    drawHoveredBuildingRanges(g, bld, cx, cy, input.mapWidth, input.mapHeight);
  } else if (input.activeTool === 'remove') {
    strokeColor =
      getBuildingDef(bld).removable || input.hasPlannedBuildAtHover
        ? CURSOR_THEME.removeValidColor
        : CURSOR_THEME.removeInvalidColor;
    feedbackResult = { feedbackAction: 'clear', feedback: null };
    drawHoveredBuildingRanges(g, bld, cx, cy, input.mapWidth, input.mapHeight);
  } else {
    const placeDef = getBuildingDef(input.selectedBuildingId);
    const evaluation = input.evaluation;

    const isValid = evaluation?.valid ?? true;
    const isOccupied = evaluation?.reason === 'occupied';
    const isClickRejectedOnTile =
      input.rejectedFeedbackUntilMs > input.nowMs &&
      input.rejectedFlashTileX === input.hoverTileX &&
      input.rejectedFlashTileY === input.hoverTileY;
    const isUnpoweredWarn =
      isValid &&
      placeDef.requiresPower &&
      evaluation !== null &&
      !evaluation.willBePowered;

    strokeColor =
      isOccupied && !isClickRejectedOnTile
        ? CURSOR_THEME.placeInspectOccupiedColor
        : !isValid
          ? CURSOR_THEME.placeInvalidColor
          : isUnpoweredWarn
            ? CURSOR_THEME.placeUnpoweredColor
            : CURSOR_THEME.placeValidColor;

    // 1. Range circles (relay range + turret weapon range)
    if (placeDef.relayRangeTiles > 0) {
      const ringColor = !isValid
        ? CURSOR_THEME.placeInvalidColor
        : isUnpoweredWarn
          ? CURSOR_THEME.placeUnpoweredColor
          : POWER_OVERLAY_THEME.rangeRingColor;
      g.circle(cx, cy, placeDef.relayRangeTiles * TILE_PX);
      g.stroke({
        width: POWER_OVERLAY_THEME.rangeRingWidth,
        color: ringColor,
        alpha: POWER_OVERLAY_THEME.rangeRingAlpha,
      });
    }

    const turretDef = getTurretDef(placeDef.id);
    if (turretDef !== null) {
      const ringColor = !isValid
        ? CURSOR_THEME.placeInvalidColor
        : isUnpoweredWarn
          ? CURSOR_THEME.placeUnpoweredColor
          : POWER_OVERLAY_THEME.turretRangeRingColor;
      g.circle(cx, cy, turretDef.rangeTiles * TILE_PX);
      g.stroke({
        width: POWER_OVERLAY_THEME.turretRangeRingWidth,
        color: ringColor,
        alpha: POWER_OVERLAY_THEME.turretRangeRingAlpha,
      });
    }

    // 2. Live cyan dashed inbound/outbound power-link preview lines
    if (evaluation !== null && evaluation.previewLinks.length > 0) {
      let hasInbound = false;
      let hasOutbound = false;

      for (let i = 0; i < evaluation.previewLinks.length; i++) {
        const link = evaluation.previewLinks[i];
        if (link === undefined || link.direction !== 'inbound') continue;
        const x0 = (link.fromX + 0.5) * TILE_PX;
        const y0 = (link.fromY + 0.5) * TILE_PX;
        const x1 = (link.toX + 0.5) * TILE_PX;
        const y1 = (link.toY + 0.5) * TILE_PX;
        drawDashedLine(
          g,
          x0,
          y0,
          x1,
          y1,
          CURSOR_THEME.previewDashPx,
          CURSOR_THEME.previewGapPx,
        );
        hasInbound = true;
      }
      if (hasInbound) {
        g.stroke({
          width: CURSOR_THEME.previewLinkWidth,
          color: CURSOR_THEME.previewInboundColor,
          alpha: isValid
            ? CURSOR_THEME.previewInboundAlpha
            : CURSOR_THEME.previewInboundAlpha * 0.55,
        });
        for (let i = 0; i < evaluation.previewLinks.length; i++) {
          const link = evaluation.previewLinks[i];
          if (link === undefined || link.direction !== 'inbound') continue;
          g.circle(
            (link.fromX + 0.5) * TILE_PX,
            (link.fromY + 0.5) * TILE_PX,
            CURSOR_THEME.previewNodeRadius,
          );
        }
        g.fill({
          color: CURSOR_THEME.previewInboundColor,
          alpha: CURSOR_THEME.previewInboundAlpha,
        });
      }

      for (let i = 0; i < evaluation.previewLinks.length; i++) {
        const link = evaluation.previewLinks[i];
        if (link === undefined || link.direction !== 'outbound') continue;
        const x0 = (link.fromX + 0.5) * TILE_PX;
        const y0 = (link.fromY + 0.5) * TILE_PX;
        const x1 = (link.toX + 0.5) * TILE_PX;
        const y1 = (link.toY + 0.5) * TILE_PX;
        drawDashedLine(
          g,
          x0,
          y0,
          x1,
          y1,
          CURSOR_THEME.previewDashPx,
          CURSOR_THEME.previewGapPx,
        );
        hasOutbound = true;
      }
      if (hasOutbound) {
        g.stroke({
          width: CURSOR_THEME.previewLinkWidth,
          color: CURSOR_THEME.previewOutboundColor,
          alpha: CURSOR_THEME.previewOutboundAlpha,
        });
        for (let i = 0; i < evaluation.previewLinks.length; i++) {
          const link = evaluation.previewLinks[i];
          if (link === undefined || link.direction !== 'outbound') continue;
          g.circle(
            (link.toX + 0.5) * TILE_PX,
            (link.toY + 0.5) * TILE_PX,
            CURSOR_THEME.previewWakeRingRadius,
          );
        }
        g.stroke({
          width: 1.5,
          color: CURSOR_THEME.previewOutboundColor,
          alpha: 0.85,
        });
      }
    }

    // 3. Semi-transparent hovered building ghost (never paint over an already-occupied building)
    if (isOccupied && bld !== BUILDING_NONE) {
      drawHoveredBuildingRanges(g, bld, cx, cy, input.mapWidth, input.mapHeight);
    }
    if (!isOccupied) {
      const ghostTint = !isValid
        ? CURSOR_THEME.placeInvalidColor
        : isUnpoweredWarn
          ? CURSOR_THEME.placeUnpoweredColor
          : null;
      const ghostAlpha = !isValid
        ? CURSOR_THEME.ghostInvalidAlpha
        : isUnpoweredWarn
          ? CURSOR_THEME.ghostUnpoweredAlpha
          : CURSOR_THEME.ghostValidAlpha;
      drawHoverBuildingGhost(
        g,
        input.selectedBuildingId,
        px,
        py,
        ghostTint,
        ghostAlpha,
      );
    }

    // 4. Amber unpowered warning ring or invalid X slash
    if (isUnpoweredWarn) {
      g.circle(cx, cy, CURSOR_THEME.unpoweredRingRadius);
      g.stroke({
        width: CURSOR_THEME.unpoweredRingWidth,
        color: CURSOR_THEME.placeUnpoweredColor,
        alpha: CURSOR_THEME.unpoweredRingAlpha,
      });
    } else if (!isValid && !isOccupied) {
      drawTileCross(g, px, py, CURSOR_THEME.invalidCrossInsetPx);
      g.stroke({
        width: 1.6,
        color: CURSOR_THEME.placeInvalidColor,
        alpha: 0.92,
      });
    }

    // 5. Compute live HUD placement feedback pill state (emitted by PixiSwarmRenderer)
    if (evaluation !== null) {
      const display = formatPlacementFeedback(evaluation, input.selectedBuildingId);
      if (
        display.tone === 'none' ||
        !shouldShowPlacementFeedback(
          evaluation.reason,
          display.tone,
          isClickRejectedOnTile,
        )
      ) {
        feedbackResult = { feedbackAction: 'clear', feedback: null };
      } else {
        feedbackResult = {
          feedbackAction: 'set',
          feedback: {
            tone: display.tone,
            message: display.message,
            pulseSeq: input.rejectedPulseSeq,
          },
        };
      }
    }
  }

  g.rect(px + 0.5, py + 0.5, TILE_PX - 1, TILE_PX - 1);
  g.stroke({
    width: CURSOR_THEME.strokeWidth,
    color: strokeColor,
    alpha: CURSOR_THEME.strokeAlpha,
  });

  if (input.keyboardReticleActive) {
    const pad = 2.5;
    const arm = 4.5;
    drawCornerBrackets(
      g,
      px - pad,
      py - pad,
      px + TILE_PX + pad,
      py + TILE_PX + pad,
      arm,
    );
    g.stroke({
      width: 1.8,
      color: CURSOR_THEME.keyboardReticleColor,
      alpha: 0.95,
    });
  }

  if (flashActive) {
    drawRejectedFlash(
      g,
      input.rejectedFlashUntilMs,
      input.rejectedFlashTileX,
      input.rejectedFlashTileY,
      input.prefersReducedMotion,
      input.nowMs,
    );
  }

  return feedbackResult;
}

export function drawPendingBlueprintsOverlay(
  g: Graphics,
  pendingBlueprints: readonly PendingBlueprint[],
  mapWidth: number,
  mapHeight: number,
  hasGeometry: boolean,
): boolean {
  if (pendingBlueprints.length === 0) {
    if (hasGeometry) {
      g.clear();
    }
    return false;
  }

  g.clear();
  const pip = CURSOR_THEME.pendingCornerPipPx;
  for (let i = 0; i < pendingBlueprints.length; i++) {
    const bp = pendingBlueprints[i];
    if (bp === undefined) continue;
    if (
      bp.tileX < 0 ||
      bp.tileY < 0 ||
      bp.tileX >= mapWidth ||
      bp.tileY >= mapHeight
    ) {
      continue;
    }
    const px = bp.tileX * TILE_PX;
    const py = bp.tileY * TILE_PX;
    const slotColor =
      bp.playerId >= 1
        ? getPlayerSlotTheme(bp.playerId).color
        : CURSOR_THEME.pendingPlaceColor;

    if (bp.tool === 'place') {
      // Natural building colors at blueprint alpha inside teammate-colored slot outline
      drawHoverBuildingGhost(
        g,
        bp.buildingId,
        px,
        py,
        null,
        CURSOR_THEME.pendingGhostAlpha,
      );
      g.rect(px + 0.75, py + 0.75, TILE_PX - 1.5, TILE_PX - 1.5);
      g.stroke({
        width: CURSOR_THEME.pendingStrokeWidth,
        color: slotColor,
        alpha: CURSOR_THEME.pendingStrokeAlpha,
      });
      g.poly(
        [px + 1, py + 1, px + 1 + pip, py + 1, px + 1, py + 1 + pip],
        true,
      );
      g.fill({ color: slotColor, alpha: 0.96 });
    } else {
      g.rect(px + 0.75, py + 0.75, TILE_PX - 1.5, TILE_PX - 1.5);
      g.stroke({
        width: CURSOR_THEME.pendingStrokeWidth,
        color: slotColor,
        alpha: CURSOR_THEME.pendingStrokeAlpha,
      });
      drawTileCross(g, px, py, CURSOR_THEME.invalidCrossInsetPx);
      g.stroke({
        width: 1.5,
        color: CURSOR_THEME.pendingRemoveColor,
        alpha: 0.94,
      });
    }
  }
  return true;
}

export function drawTeammateOverlay(
  g: Graphics,
  teammateCursors: readonly TeammateCursorState[],
  placementFlashes: ActivePlacementFlash[],
  latestBuildings: Uint8Array | null,
  mapWidth: number,
  mapHeight: number,
  prefersReducedMotion: boolean,
  nowMs: number,
  hasGeometry: boolean,
): boolean {
  if (teammateCursors.length === 0 && placementFlashes.length === 0) {
    if (hasGeometry) {
      g.clear();
    }
    return false;
  }

  g.clear();
  let drewAny = false;

  // 1. ~1s colored placement pulses from confirmed live building commands (cmd.playerId)
  if (placementFlashes.length > 0) {
    let writeIdx = 0;
    for (let i = 0; i < placementFlashes.length; i++) {
      const flash = placementFlashes[i];
      if (flash === undefined) continue;
      const env = computePlacementFlashEnvelope(
        nowMs - flash.startMs,
        prefersReducedMotion,
      );
      if (env === null) {
        continue;
      }
      placementFlashes[writeIdx++] = flash;
      const slotColor = getPlayerSlotTheme(flash.playerId).color;
      const fx = flash.tileX * TILE_PX;
      const fy = flash.tileY * TILE_PX;
      const exp = env.expandPx;
      g.rect(fx - exp, fy - exp, TILE_PX + exp * 2, TILE_PX + exp * 2);
      g.fill({ color: slotColor, alpha: 0.16 * env.alpha });
      g.stroke({
        width: 1.9,
        color: slotColor,
        alpha: 0.92 * env.alpha,
      });
      drewAny = true;
    }
    placementFlashes.length = writeIdx;
  }

  // 2. Ephemeral teammate hover cursors with smooth idle-fade (0 timers / 0 SQLite)
  const arm = CURSOR_THEME.teammateCornerArmPx;
  for (let i = 0; i < teammateCursors.length; i++) {
    const cur = teammateCursors[i];
    if (cur === undefined) continue;
    if (
      cur.tileX < 0 ||
      cur.tileY < 0 ||
      cur.tileX >= mapWidth ||
      cur.tileY >= mapHeight
    ) {
      continue;
    }
    const fade = computeTeammateCursorAlpha(nowMs - cur.updatedAtMs);
    if (fade <= 0.01) {
      continue;
    }
    const slotColor = getPlayerSlotTheme(cur.slot).color;
    const px = cur.tileX * TILE_PX;
    const py = cur.tileY * TILE_PX;
    const cell = cur.tileY * mapWidth + cur.tileX;
    const occupied =
      (latestBuildings?.[cell] ?? BUILDING_NONE) !== BUILDING_NONE;

    if (cur.tool === 'place' && !occupied) {
      const placeId =
        PLACEABLE_BUILDING_IDS.find((id) => id === cur.buildingId) ??
        BUILDING_WALL;
      drawHoverBuildingGhost(
        g,
        placeId,
        px,
        py,
        null,
        CURSOR_THEME.teammateGhostAlpha * fade,
      );
    } else if (cur.tool === 'remove') {
      drawTileCross(g, px, py, CURSOR_THEME.invalidCrossInsetPx + 0.5);
      g.stroke({
        width: 1.3,
        color: CURSOR_THEME.pendingRemoveColor,
        alpha: 0.78 * fade,
      });
    }

    drawCornerBrackets(
      g,
      px + 0.5,
      py + 0.5,
      px + TILE_PX - 0.5,
      py + TILE_PX - 0.5,
      arm,
    );
    g.stroke({
      width: CURSOR_THEME.teammateStrokeWidth,
      color: slotColor,
      alpha: 0.94 * fade,
    });

    g.circle(px + TILE_PX - 2, py + 2, 2.0);
    g.fill({ color: slotColor, alpha: 0.96 * fade });
    drewAny = true;
  }

  return drewAny;
}
