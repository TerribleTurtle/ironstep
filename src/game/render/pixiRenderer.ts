import {
  Application,
  CanvasSource,
  Container,
  Graphics,
  Particle,
  ParticleContainer,
  Rectangle,
  Sprite,
  Texture,
  TextureSource,
} from 'pixi.js';
import {
  FX_STRIDE_I32,
  Q10_SCALE,
  SIM_TICK_MS,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../../engine/sim/types.ts';
import type {
  RenderFrame,
  RendererModule,
} from '../../engine/sim/types.ts';
import type {
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from '../net/roomClient.ts';
import {
  BUILDING_DEFS,
  BUILDING_NONE,
  BUILDING_WALL,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_GATLING,
  FX_KIND_KILL_POP,
  FX_KIND_MORTAR,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  MATCH_STATUS_ACTIVE,
  PLACEABLE_BUILDING_IDS,
  POWER_STATE_DRAINING,
  POWER_STATE_UNPOWERED,
  SPAWN_FRONT_PORTAL_MASKS,
  STANDARD_CONFIG,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_BREAKER,
  UNIT_KIND_COUNT,
  UNIT_KIND_IDS,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  WAVE_SPAWN_BURSTS,
  getBuildingBuildCost,
  getBuildingDef,
  getTurretDef,
} from '../sim/config.ts';
import type {
  MatchStatus,
  PlaceableBuildingId,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from '../sim/config.ts';
import { isWaveBurstTelegraphed } from '../sim/hudFormat.ts';
import { inspectMapTile } from '../sim/inspect.ts';
import type { TileInspection } from '../sim/inspect.ts';
import {
  evaluateBuildingPlacement,
  formatPlacementFeedback,
} from '../sim/placement.ts';
import type {
  PlacementEvaluation,
  PlacementRejectReason,
} from '../sim/placement.ts';
import {
  clientToTile as projectClientToTile,
  computeSafeCenterCamera,
  computeSafeFitCamera,
  computeWorldContainerTransform,
  panCameraByClientDelta,
  zoomCameraAtClientPoint,
} from './camera.ts';
import type { CameraState, HudSafeInsets, ViewportMetrics } from './camera.ts';
import {
  BACKDROP_THEME,
  CAMERA_THEME,
  CORE_BAR_THEME,
  CURSOR_THEME,
  FX_RENDER_CONFIG,
  JUICE_THEME,
  OFF_SCREEN_COORD,
  OPENING_PREVIEW_STYLE,
  POWER_OVERLAY_THEME,
  RENDER_TIMING,
  TELEGRAPH_THEME,
  TERRAIN_FRAME_THEME,
  TILE_PX,
  TILE_THEMES,
  UNIT_ARCHETYPE_THEMES,
  UNIT_ATLAS_THEME,
  getBuildingTheme,
  getFxTheme,
  getPlayerSlotTheme,
  getTileTheme,
  getUnitArchetypeTheme,
  hexColorToNumber,
} from './theme.ts';
import type { BuildingPalette } from './theme.ts';

export { TILE_PX };

export type PaintToolMode = 'place' | 'remove';
export type CanvasToolMode = 'inspect' | PaintToolMode;
export type TileInspectSource = 'pointer' | 'keyboard';

export type CanvasKeyAction =
  | 'ignore'
  | 'cancel'
  | 'reticle_step'
  | 'reticle_place_or_remove'
  | 'reticle_remove'
  | 'toggle_pause'
  | 'center_camera'
  | 'select_building'
  | 'select_remove'
  | 'pan_key';

export interface CanvasKeyInputState {
  readonly code: string;
  readonly repeat: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly canvasFocused: boolean;
  readonly isEditable: boolean;
  readonly isInputBlocked: boolean;
  readonly isReadOnly: boolean;
  readonly hasBuildingHotkey: boolean;
}

export function classifyCanvasKeyDown(input: CanvasKeyInputState): CanvasKeyAction {
  if (input.isInputBlocked) {
    return 'ignore';
  }
  if (input.code === 'Escape' && !input.repeat) {
    return 'cancel';
  }
  if (input.isEditable) {
    return 'ignore';
  }

  const noMods = !input.ctrlKey && !input.metaKey && !input.altKey;
  if (input.canvasFocused && noMods) {
    if (
      input.code === 'ArrowUp' ||
      input.code === 'ArrowDown' ||
      input.code === 'ArrowLeft' ||
      input.code === 'ArrowRight'
    ) {
      return 'reticle_step';
    }
    if (input.code === 'Enter') {
      return input.isReadOnly ? 'ignore' : 'reticle_place_or_remove';
    }
    if (input.code === 'Delete' || input.code === 'Backspace') {
      return input.isReadOnly ? 'ignore' : 'reticle_remove';
    }
  }

  if (input.code === 'Space') {
    return input.isReadOnly ? 'ignore' : 'toggle_pause';
  }
  if (input.code === 'KeyC' && !input.repeat && noMods) {
    return 'center_camera';
  }
  if (!input.repeat && noMods) {
    if (input.hasBuildingHotkey) {
      return input.isReadOnly ? 'ignore' : 'select_building';
    }
    if (input.code === 'KeyX') {
      return input.isReadOnly ? 'ignore' : 'select_remove';
    }
  }
  if (
    input.code === 'KeyW' ||
    input.code === 'KeyA' ||
    input.code === 'KeyS' ||
    input.code === 'KeyD' ||
    input.code === 'ArrowUp' ||
    input.code === 'ArrowDown' ||
    input.code === 'ArrowLeft' ||
    input.code === 'ArrowRight'
  ) {
    return 'pan_key';
  }
  return 'ignore';
}

export function computeReservedBlueprintCredits(
  blueprints: readonly PendingBlueprint[],
  config: SwarmSimConfig,
): number {
  let total = 0;
  for (let i = 0; i < blueprints.length; i++) {
    const bp = blueprints[i];
    if (bp !== undefined && bp.paused && bp.tool === 'place') {
      total += getBuildingBuildCost(config, bp.buildingId);
    }
  }
  return total;
}

export interface LocalPausedBlueprintAction {
  readonly tool: PaintToolMode;
  readonly tileX: number;
  readonly tileY: number;
  readonly buildingId: PlaceableBuildingId;
  readonly playerId: number;
  readonly plannerName: string;
  readonly currentTick: number;
  readonly canQueueRemove: boolean;
}

export function applyLocalPausedBlueprint(
  blueprints: readonly PendingBlueprint[],
  action: LocalPausedBlueprintAction,
): { readonly blueprints: readonly PendingBlueprint[]; readonly changed: boolean } {
  if (action.tool === 'remove') {
    const existingPlaceIdx = blueprints.findIndex(
      (bp) =>
        bp.tool === 'place' &&
        bp.tileX === action.tileX &&
        bp.tileY === action.tileY,
    );
    if (existingPlaceIdx !== -1) {
      // Same-tile cancel-on-undo while paused: remove the staged build with 0% credit burn
      const next = blueprints.slice();
      next.splice(existingPlaceIdx, 1);
      return { blueprints: next, changed: true };
    }
    if (!action.canQueueRemove) {
      return { blueprints, changed: false };
    }
    const existingRemoveIdx = blueprints.findIndex(
      (bp) =>
        bp.tool === 'remove' &&
        bp.tileX === action.tileX &&
        bp.tileY === action.tileY,
    );
    if (existingRemoveIdx !== -1) {
      return { blueprints, changed: false };
    }
    return {
      blueprints: [
        ...blueprints,
        {
          tileX: action.tileX,
          tileY: action.tileY,
          tool: 'remove',
          buildingId: BUILDING_WALL,
          playerId: action.playerId,
          plannerName: action.plannerName,
          paused: true,
          createdTick: action.currentTick,
          expiresAtTick: action.currentTick + 1,
        },
      ],
      changed: true,
    };
  }

  const existingPlaceIdx = blueprints.findIndex(
    (bp) =>
      bp.tool === 'place' &&
      bp.tileX === action.tileX &&
      bp.tileY === action.tileY,
  );
  if (existingPlaceIdx !== -1) {
    const existing = blueprints[existingPlaceIdx];
    if (existing !== undefined && existing.buildingId === action.buildingId) {
      return { blueprints, changed: false };
    }
    const next = blueprints.slice();
    next.splice(existingPlaceIdx, 1);
    next.push({
      tileX: action.tileX,
      tileY: action.tileY,
      tool: 'place',
      buildingId: action.buildingId,
      playerId: action.playerId,
      plannerName: action.plannerName,
      paused: true,
      createdTick: action.currentTick,
      expiresAtTick: action.currentTick + 1,
    });
    return { blueprints: next, changed: true };
  }

  return {
    blueprints: [
      ...blueprints,
      {
        tileX: action.tileX,
        tileY: action.tileY,
        tool: 'place',
        buildingId: action.buildingId,
        playerId: action.playerId,
        plannerName: action.plannerName,
        paused: true,
        createdTick: action.currentTick,
        expiresAtTick: action.currentTick + 1,
      },
    ],
    changed: true,
  };
}

export interface PlacementFeedbackState {
  readonly tone: 'warn' | 'error';
  readonly message: string;
  readonly pulseSeq: number;
}

export interface OffscreenEdgeArrow {
  readonly x: number;
  readonly y: number;
  readonly angleRad: number;
}

export interface RendererUploadStats {
  readonly terrainUploadCount: number;
  readonly buildingsUploadCount: number;
  readonly powerLinksRedrawCount: number;
  readonly archetypeContainerCount: number;
  readonly activeFxCount: number;
}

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

export interface PixiRendererCallbacks {
  readonly onTileAction?: (
    tool: PaintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ) => void;
  readonly onTogglePause?: () => void;
  readonly onHoverTileChange?: (tileX: number, tileY: number) => void;
  readonly onTileInspect?: (
    inspection: TileInspection | null,
    source?: TileInspectSource,
  ) => void;
  readonly onSelectionChange?: (tool: CanvasToolMode, buildingId: PlaceableBuildingId) => void;
  readonly onPlacementFeedback?: (feedback: PlacementFeedbackState | null) => void;
  readonly onPlacementRejected?: () => void;
  readonly onRelaySevered?: () => void;
  readonly isReadOnly?: () => boolean;
  readonly isInputBlocked?: () => boolean;
}

export interface PixiRendererOptions extends PixiRendererCallbacks {
  readonly container: HTMLElement;
  readonly initialMaxUnits: number;
  readonly initialWallMaxHp: number;
}

interface ActivePointer {
  x: number;
  y: number;
}

interface ActivePlacementFlash {
  readonly tileX: number;
  readonly tileY: number;
  readonly playerId: number;
  readonly buildingId: PlaceableBuildingId;
  readonly startMs: number;
}

const MAX_ACTIVE_PLACEMENT_FLASHES = 64 as const;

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

/**
 * Resize a dynamic PixiJS v8 `TextureSource` and synchronously expand/shrink its
 * `Texture` `orig`/`frame`/UVs so bound `Sprite`s render the full uncropped map
 * across both grow (`80 -> 128 -> 192`) and shrink (`192 -> 80`) transitions.
 */
export function syncResizedDynamicTexture(
  source: TextureSource,
  texture: Texture,
  pxW: number,
  pxH: number,
): void {
  const safeW = Math.max(1, Math.trunc(pxW));
  const safeH = Math.max(1, Math.trunc(pxH));
  source.resize(safeW, safeH, 1);
  texture.orig.x = 0;
  texture.orig.y = 0;
  texture.orig.width = safeW;
  texture.orig.height = safeH;
  texture.frame.x = 0;
  texture.frame.y = 0;
  texture.frame.width = safeW;
  texture.frame.height = safeH;
  texture.updateUvs();
  texture.update();
}

/**
 * Pure circular ring-buffer slot allocator for the transient FX pool.
 * Appends linearly until saturated, then evicts evenly via `ringCursor` instead of clobbering slot 0.
 */
export function allocateFxRingSlot(
  activeCount: number,
  ringCursor: number,
  capacity: number,
): {
  readonly slot: number;
  readonly nextActiveCount: number;
  readonly nextRingCursor: number;
} {
  const safeCap = Math.max(1, capacity | 0);
  if (activeCount < safeCap) {
    return {
      slot: activeCount,
      nextActiveCount: activeCount + 1,
      nextRingCursor: ringCursor % safeCap,
    };
  }
  const slot = ((ringCursor % safeCap) + safeCap) % safeCap;
  return {
    slot,
    nextActiveCount: safeCap,
    nextRingCursor: (slot + 1) % safeCap,
  };
}

/**
 * Pure lockstep-safe `trauma^2` visual shake offset in CSS pixels.
 * Applied strictly to `worldContainer.position` (never mutates logical `camX`/`camY`).
 */
export function computeTraumaShakeOffset(
  trauma: number,
  nowMs: number,
  enabled: boolean,
  maxOffsetPx: number = JUICE_THEME.maxShakeOffsetPx,
): { readonly dx: number; readonly dy: number } {
  if (!enabled || trauma <= 0 || maxOffsetPx <= 0) {
    return { dx: 0, dy: 0 };
  }
  const clamped = trauma > 1 ? 1 : trauma;
  const mag = clamped * clamped * maxOffsetPx;
  const dx =
    mag *
    (0.65 * Math.sin(nowMs * JUICE_THEME.shakeFreqXRadPerMs) +
      0.35 * Math.cos(nowMs * JUICE_THEME.shakeFreqX2RadPerMs));
  const dy =
    mag *
    (0.65 * Math.cos(nowMs * JUICE_THEME.shakeFreqYRadPerMs) +
      0.35 * Math.sin(nowMs * JUICE_THEME.shakeFreqY2RadPerMs));
  return { dx, dy };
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

/**
 * Pure keyboard reticle stepping helper (clamped to map bounds).
 * Initializes off-map reticles at the Core center before stepping.
 */
export function stepKeyboardReticleTile(
  currentX: number,
  currentY: number,
  keyCode: string,
  mapWidth: number,
  mapHeight: number,
): { readonly tx: number; readonly ty: number } | null {
  if (mapWidth <= 0 || mapHeight <= 0) {
    return null;
  }
  let dx = 0;
  let dy = 0;
  if (keyCode === 'ArrowUp') dy = -1;
  else if (keyCode === 'ArrowDown') dy = 1;
  else if (keyCode === 'ArrowLeft') dx = -1;
  else if (keyCode === 'ArrowRight') dx = 1;
  else return null;

  const baseX = currentX >= 0 && currentX < mapWidth ? currentX : mapWidth >> 1;
  const baseY = currentY >= 0 && currentY < mapHeight ? currentY : mapHeight >> 1;
  const tx = Math.max(0, Math.min(mapWidth - 1, baseX + dx));
  const ty = Math.max(0, Math.min(mapHeight - 1, baseY + dy));
  return { tx, ty };
}

export const TOUCH_TAP_SLOP_PX = 10 as const;

export type TouchGesturePhase =
  | 'idle'
  | 'pending_paint'
  | 'pending_inspect'
  | 'inspect_pan'
  | 'multi_touch';

export interface TouchGestureState {
  readonly phase: TouchGesturePhase;
  readonly primaryPointerId: number;
  readonly tool: CanvasToolMode;
  readonly startX: number;
  readonly startY: number;
  readonly lastX: number;
  readonly lastY: number;
  readonly startTileX: number;
  readonly startTileY: number;
  readonly movedBeyondSlop: boolean;
  readonly hadMultiTouch: boolean;
}

export type TouchGestureEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'enter_pinch' }
  | { readonly kind: 'pinch_move' }
  | { readonly kind: 'pan_delta'; readonly dx: number; readonly dy: number }
  | {
      readonly kind: 'commit_paint';
      readonly tool: PaintToolMode;
      readonly tileX: number;
      readonly tileY: number;
    }
  | { readonly kind: 'commit_inspect'; readonly tileX: number; readonly tileY: number };

export interface TouchPointerDownInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly activeTouchCount: number;
  readonly activeTool: CanvasToolMode;
  readonly readOnly: boolean;
}

export interface TouchPointerMoveInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly activeTouchCount: number;
  readonly slopPx?: number;
}

export interface TouchPointerEndInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly activeTouchCountAfterDelete: number;
  readonly isCancel: boolean;
  readonly isInputBlocked: boolean;
  readonly readOnly: boolean;
  readonly slopPx?: number;
}

export function createInitialTouchGestureState(): TouchGestureState {
  return {
    phase: 'idle',
    primaryPointerId: -1,
    tool: 'inspect',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startTileX: -1,
    startTileY: -1,
    movedBeyondSlop: false,
    hadMultiTouch: false,
  };
}

/**
 * Pure touch gesture reducer:
 * - Defers single-tile build/erase until `pointerup` within `TOUCH_TAP_SLOP_PX`
 *   when `touchPointers` never reached 2 (zero accidental placements before pinch).
 * - Transitions immediately to `multi_touch` when a 2nd finger lands and keeps
 *   `hadMultiTouch` latched until all touch pointers lift.
 * - In `'inspect'` or read-only mode, distinguishes tap-to-inspect (`< slop`)
 *   from 1-finger drag-to-pan (`>= slop`).
 */
export function reduceTouchPointerDown(
  state: TouchGestureState,
  input: TouchPointerDownInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  if (input.activeTouchCount >= 2 || state.hadMultiTouch) {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
      },
      effect: input.activeTouchCount === 2 ? { kind: 'enter_pinch' } : { kind: 'none' },
    };
  }
  if (state.phase !== 'idle') {
    return { state, effect: { kind: 'none' } };
  }
  const effectiveTool: CanvasToolMode =
    input.readOnly || input.activeTool === 'inspect' ? 'inspect' : input.activeTool;
  return {
    state: {
      phase: effectiveTool === 'inspect' ? 'pending_inspect' : 'pending_paint',
      primaryPointerId: input.pointerId,
      tool: effectiveTool,
      startX: input.x,
      startY: input.y,
      lastX: input.x,
      lastY: input.y,
      startTileX: input.tileX,
      startTileY: input.tileY,
      movedBeyondSlop: false,
      hadMultiTouch: false,
    },
    effect: { kind: 'none' },
  };
}

export function reduceTouchPointerMove(
  state: TouchGestureState,
  input: TouchPointerMoveInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  if (input.activeTouchCount >= 2 || state.phase === 'multi_touch') {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
      },
      effect: input.activeTouchCount === 2 ? { kind: 'pinch_move' } : { kind: 'none' },
    };
  }
  if (input.pointerId !== state.primaryPointerId) {
    return { state, effect: { kind: 'none' } };
  }
  const slop = input.slopPx ?? TOUCH_TAP_SLOP_PX;
  const distFromStart = Math.hypot(input.x - state.startX, input.y - state.startY);
  const exceededSlop = state.movedBeyondSlop || distFromStart >= slop;

  if (state.phase === 'pending_paint') {
    return {
      state: {
        ...state,
        lastX: input.x,
        lastY: input.y,
        movedBeyondSlop: exceededSlop,
      },
      effect: { kind: 'none' },
    };
  }

  if (state.phase === 'pending_inspect') {
    if (!exceededSlop) {
      return { state, effect: { kind: 'none' } };
    }
    const dx = input.x - state.lastX;
    const dy = input.y - state.lastY;
    return {
      state: {
        ...state,
        phase: 'inspect_pan',
        lastX: input.x,
        lastY: input.y,
        movedBeyondSlop: true,
      },
      effect: { kind: 'pan_delta', dx, dy },
    };
  }

  if (state.phase === 'inspect_pan') {
    const dx = input.x - state.lastX;
    const dy = input.y - state.lastY;
    return {
      state: {
        ...state,
        lastX: input.x,
        lastY: input.y,
      },
      effect: { kind: 'pan_delta', dx, dy },
    };
  }

  return { state, effect: { kind: 'none' } };
}

export function reduceTouchPointerEnd(
  state: TouchGestureState,
  input: TouchPointerEndInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  if (input.activeTouchCountAfterDelete > 0) {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
        movedBeyondSlop: true,
      },
      effect: { kind: 'none' },
    };
  }

  const idle = createInitialTouchGestureState();
  if (
    input.isCancel ||
    input.isInputBlocked ||
    state.hadMultiTouch ||
    input.pointerId !== state.primaryPointerId
  ) {
    return { state: idle, effect: { kind: 'none' } };
  }

  const slop = input.slopPx ?? TOUCH_TAP_SLOP_PX;
  const finalDist = Math.hypot(input.x - state.startX, input.y - state.startY);
  const withinSlop = !state.movedBeyondSlop && finalDist < slop;
  if (!withinSlop) {
    return { state: idle, effect: { kind: 'none' } };
  }

  if (
    state.phase === 'pending_paint' &&
    !input.readOnly &&
    (state.tool === 'place' || state.tool === 'remove')
  ) {
    return {
      state: idle,
      effect: {
        kind: 'commit_paint',
        tool: state.tool,
        tileX: state.startTileX,
        tileY: state.startTileY,
      },
    };
  }

  if (state.phase === 'pending_inspect') {
    return {
      state: idle,
      effect: {
        kind: 'commit_inspect',
        tileX: input.tileX,
        tileY: input.tileY,
      },
    };
  }

  return { state: idle, effect: { kind: 'none' } };
}

export function shouldClearHoverOnPointerLeave(
  pointerType: string,
  activeTool: CanvasToolMode,
  isReadOnly: boolean,
  hasActiveDrag: boolean,
  keyboardReticleActive: boolean,
): boolean {
  if (hasActiveDrag || keyboardReticleActive) {
    return false;
  }
  if (pointerType === 'touch' && (activeTool === 'inspect' || isReadOnly)) {
    return false;
  }
  return true;
}

/**
 * Pure gate ensuring `refreshHoverFromLastPointer()` stays suppressed during keyboard reticle
 * navigation until a real `pointermove` changes pointer coordinates (or enters the canvas).
 */
export function shouldReleasePointerHoverSuppression(
  suppressed: boolean,
  hasPointerInCanvas: boolean,
  lastClientX: number,
  lastClientY: number,
  nextClientX: number,
  nextClientY: number,
): boolean {
  if (!suppressed || !hasPointerInCanvas) {
    return true;
  }
  return (
    Math.abs(nextClientX - lastClientX) >= 0.5 ||
    Math.abs(nextClientY - lastClientY) >= 0.5
  );
}

/**
 * Pure hover-vs-click placement feedback gate.
 * Suppresses passive-hover `"Tile Occupied"` noise when inspecting existing buildings
 * while keeping `"Needs Ore Vein"`, `"Out of Power Range"`, and click-rejected pulses active.
 */
export function shouldShowPlacementFeedback(
  reason: PlacementRejectReason,
  displayTone: 'none' | 'warn' | 'error',
  isClickRejectedOnTile: boolean,
): boolean {
  if (displayTone === 'none') {
    return false;
  }
  if (reason === 'occupied') {
    return isClickRejectedOnTile;
  }
  return true;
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

function drawDashedLine(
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

function drawHoverBuildingGhost(
  g: Graphics,
  buildingId: PlaceableBuildingId,
  px: number,
  py: number,
  tintColor: number | null,
  alpha: number,
): void {
  const theme = getBuildingTheme(buildingId);
  const fillCol = tintColor ?? hexColorToNumber(theme.healthy.fill);
  const accentCol = tintColor ?? hexColorToNumber(theme.healthy.accent);
  const coreCol = tintColor ?? hexColorToNumber(theme.healthy.core);

  switch (theme.shape) {
    case 'wall': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 2, py + 2, TILE_PX - 4, 3).fill({ color: accentCol, alpha });
      break;
    }
    case 'pylon': {
      g.rect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4).fill({ color: fillCol, alpha });
      g.rect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8).fill({ color: accentCol, alpha });
      g.rect(px + 6, py + 6, TILE_PX - 12, TILE_PX - 12).fill({ color: coreCol, alpha });
      break;
    }
    case 'extractor': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 3, py + 3, TILE_PX - 6, 3).fill({ color: accentCol, alpha });
      g.rect(px + 3, py + TILE_PX - 6, TILE_PX - 6, 3).fill({ color: accentCol, alpha });
      g.rect(px + 5, py + 5, TILE_PX - 10, TILE_PX - 10).fill({ color: coreCol, alpha });
      break;
    }
    case 'turret_pulse': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 3, py + 3, TILE_PX - 6, TILE_PX - 6).fill({ color: accentCol, alpha });
      g.rect(px + 6, py + 2, 4, 7).fill({ color: coreCol, alpha });
      break;
    }
    case 'turret_gatling': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 3, py + 6, TILE_PX - 6, 7).fill({ color: accentCol, alpha });
      g.rect(px + 4, py + 1, 3, 7).fill({ color: coreCol, alpha });
      g.rect(px + 9, py + 1, 3, 7).fill({ color: coreCol, alpha });
      break;
    }
    case 'turret_mortar': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4).fill({ color: accentCol, alpha });
      g.rect(px + 5, py + 5, TILE_PX - 10, TILE_PX - 10).fill({ color: coreCol, alpha });
      break;
    }
    case 'turret_laser': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8).fill({ color: accentCol, alpha });
      g.rect(px + 6, py + 1, 4, 14).fill({ color: coreCol, alpha });
      break;
    }
    case 'turret_arc': {
      g.rect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2).fill({ color: fillCol, alpha });
      g.rect(px + 3, py + 3, 3, 10).fill({ color: accentCol, alpha });
      g.rect(px + 10, py + 3, 3, 10).fill({ color: accentCol, alpha });
      g.rect(px + 5, py + 6, 6, 4).fill({ color: coreCol, alpha });
      break;
    }
    default:
      break;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
    return true;
  }
  return target.isContentEditable;
}

/**
 * Build a single procedural texture atlas (96x32) containing 3 distinct enemy
 * archetypes (Swarmer, Armored Breaker, Runner) on one shared TextureSource.
 */
function createProceduralUnitAtlasCanvas(): HTMLCanvasElement {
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

function createOffscreenCanvas(width: number, height: number): HTMLCanvasElement {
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

/**
 * Create a PixiJS v8 ParticleContainer backed by a pre-allocated Particle pool.
 * Explicitly calls container.update() because passing `particles` to the v8
 * constructor leaves `_childrenDirty === false`, which skips uploading the static
 * vertex/UV/color buffer and causes zero particles to render.
 */
export function createPreallocatedParticleContainer(
  texture: Texture,
  capacity: number,
  worldPxW: number,
  worldPxH: number,
  unitScale: number,
): { readonly container: ParticleContainer; readonly pool: Particle[] } {
  const safeCapacity = Math.max(1, capacity | 0);
  const pool: Particle[] = new Array<Particle>(safeCapacity);
  for (let i = 0; i < safeCapacity; i++) {
    pool[i] = new Particle({
      texture,
      x: OFF_SCREEN_COORD,
      y: OFF_SCREEN_COORD,
      anchorX: 0.5,
      anchorY: 0.5,
      scaleX: unitScale,
      scaleY: unitScale,
    });
  }

  const container = new ParticleContainer({
    texture,
    particles: pool,
    boundsArea: new Rectangle(0, 0, worldPxW, worldPxH),
    dynamicProperties: {
      position: true,
      rotation: false,
      vertex: false,
      uvs: false,
      color: false,
    },
  });
  container.update();
  return { container, pool };
}

/**
 * Create 3 pre-allocated ParticleContainers (Swarmer, Breaker, Runner) sharing one atlas
 * so all enemy sprites render in exactly 3 GPU draw calls with static UVs.
 */
export function createMultiArchetypeParticleContainers(
  textures: readonly Texture[],
  capacityPerArchetype: number,
  worldPxW: number,
  worldPxH: number,
): {
  readonly containers: readonly ParticleContainer[];
  readonly pools: readonly Particle[][];
} {
  const containers: ParticleContainer[] = [];
  const pools: Particle[][] = [];

  for (let k = 0; k < UNIT_KIND_COUNT; k++) {
    const tex = textures[k] ?? textures[0] ?? Texture.WHITE;
    const theme = getUnitArchetypeTheme(k);
    const unitScale = (TILE_PX * theme.scaleRatio) / UNIT_ATLAS_THEME.slotSize;
    const built = createPreallocatedParticleContainer(
      tex,
      capacityPerArchetype,
      worldPxW,
      worldPxH,
      unitScale,
    );
    containers.push(built.container);
    pools.push(built.pool);
  }

  return { containers, pools };
}

function resolveBuildingPalette(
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

function drawBuildingTile(
  ctx: CanvasRenderingContext2D,
  buildingId: number,
  px: number,
  py: number,
  hpRatio: number,
  powerState: number,
  capacitorRatio: number,
): void {
  const theme = getBuildingTheme(buildingId);
  const palette = resolveBuildingPalette(buildingId, hpRatio, powerState);
  const def = getBuildingDef(buildingId);

  switch (theme.shape) {
    case 'wall': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 2, py + 2, TILE_PX - 4, 3);
      return;
    }

    case 'core': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      return;
    }

    case 'pylon': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 6, TILE_PX - 12, TILE_PX - 12);
      break;
    }

    case 'extractor': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 3, TILE_PX - 6, 3);
      ctx.fillRect(px + 3, py + TILE_PX - 6, TILE_PX - 6, 3);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 5, py + 5, TILE_PX - 10, TILE_PX - 10);
      break;
    }

    case 'turret_pulse': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 3, TILE_PX - 6, TILE_PX - 6);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 2, 4, 7);
      break;
    }

    case 'turret_gatling': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 6, TILE_PX - 6, 7);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 4, py + 1, 3, 7);
      ctx.fillRect(px + 9, py + 1, 3, 7);
      break;
    }

    case 'turret_mortar': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4);
      ctx.fillStyle = palette.border;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 6, 4, 4);
      break;
    }

    case 'turret_laser': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 1, 4, 14);
      break;
    }

    case 'turret_arc': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 3, 3, 10);
      ctx.fillRect(px + 10, py + 3, 3, 10);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 5, py + 6, 6, 4);
      break;
    }

    case 'none':
    default:
      return;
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

/**
 * PixiJS v8 main-thread renderer for Pylon Fall.
 * - 3 pre-allocated ParticleContainers (Swarmer, Breaker, Runner) sharing 1 atlas (3 draw calls)
 * - Explicit boundsArea & minimal dynamicProperties ({ position: true })
 * - Compact projectile / beam / splash / arc FX overlay styled via theme.ts
 * - Split static terrain (uploaded once per map) and dirty/throttled building layer
 * - Vector BFS power-link overlay & dimmed unpowered building visuals
 * - Laptop-friendly WASD/Arrow pan, wheel & trackpad/touch pinch zoom, and drag painting
 */
export class PixiSwarmRenderer
  implements RendererModule<SwarmWorldDelta, SwarmHudTelemetry>
{
  private readonly hostElement: HTMLElement;
  private readonly callbacks: PixiRendererCallbacks;
  private readonly app: Application;

  private readonly worldContainer: Container;
  private readonly backdropGraphics: Graphics;
  private readonly terrainCanvas: HTMLCanvasElement;
  private readonly terrainSource: CanvasSource;
  private readonly terrainTexture: Texture;
  private readonly terrainSprite: Sprite;

  private readonly buildingsCanvas: HTMLCanvasElement;
  private readonly buildingsSource: CanvasSource;
  private readonly buildingsTexture: Texture;
  private readonly buildingsSprite: Sprite;

  private readonly powerLinksGraphics: Graphics;
  private readonly coreHpGraphics: Graphics;
  private readonly telegraphGraphics: Graphics;
  private readonly fxGraphics: Graphics;
  private readonly pendingBlueprintsGraphics: Graphics;
  private readonly teammateOverlayGraphics: Graphics;
  private readonly cursorGraphics: Graphics;
  private readonly edgeArrowsGraphics: Graphics;
  private readonly vignetteGraphics: Graphics;

  private readonly atlasCanvas: HTMLCanvasElement;
  private readonly atlasSource: CanvasSource;
  private readonly archetypeTextures: readonly Texture[];

  private archetypeContainers: readonly ParticleContainer[] = [];
  private archetypePools: readonly Particle[][] = [];
  private readonly archetypeWriteCursors = new Int32Array(UNIT_KIND_COUNT);
  private readonly lastArchetypeCounts = new Int32Array(UNIT_KIND_COUNT);
  private poolCapacity = 0;

  // Pre-allocated flat typed-array FX pool (zero per-frame heap allocations)
  private readonly fxKindPool = new Uint8Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSplashPxPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxParamPool = new Int32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSpawnMsPool = new Float64Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDurationMsPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private fxActiveCount = 0;
  private fxRingCursor = 0;
  private fxHasGeometry = false;
  private lastFxTick = -1;

  // Render-only visual juice state (never feeds back into simulation or logical camera)
  private shakeTrauma = 0;
  private shakeEnabled = true;
  private lastShakeUpdateMs = 0;
  private hadActiveShakeOffset = false;
  private coreVignetteUntilMs = 0;
  private vignetteHasGeometry = false;

  // Pre-allocated slowed-unit halo marker coordinates [x0, y0, x1, y1, ...]
  private readonly slowMarkerCoords = new Float32Array(FX_RENDER_CONFIG.maxSlowMarkers * 2);
  private slowMarkerCount = 0;

  private readonly int32ViewCache = new WeakMap<ArrayBuffer, Int32Array>();
  private readonly hotkeyToBuilding: ReadonlyMap<string, PlaceableBuildingId>;

  private mapWidth = STANDARD_CONFIG.width;
  private mapHeight = STANDARD_CONFIG.height;
  private simConfig: SwarmSimConfig = STANDARD_CONFIG;
  private lastAppliedWorldDelta: SwarmWorldDelta | null = null;
  private pendingBuildingsDelta: SwarmWorldDelta | null = null;
  private lastBuildingsUploadMs = -1;
  private lastTerrainVersion = -1;
  private latestTiles: Uint8Array | null = null;
  private latestBuildings: Uint8Array | null = null;
  private latestBuildingHp: Uint16Array | null = null;
  private latestBuildingMaxHp: Uint16Array | null = null;
  private latestBuildingPowerState: Uint8Array | null = null;
  private latestBuildingCapacitor: Uint16Array | null = null;
  private latestCoreHp: number = STANDARD_CONFIG.coreMaxHp;
  private latestCoreMaxHp: number = STANDARD_CONFIG.coreMaxHp;
  private coreBarDirty = true;
  private latestCredits: number = STANDARD_CONFIG.startingCredits;
  private reservedCredits = 0;
  private latestWave = 1;
  private starterOreCoords: Int32Array = new Int32Array(0);
  private latestPortalCoords: Int32Array = new Int32Array(0);
  private latestPortalFrontMask: Uint8Array = new Uint8Array(0);
  private latestPortalPaths: Int32Array | null = null;
  private latestTick = 0;
  private latestNextBurstIndex = -1;
  private latestMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private telegraphHasGeometry = false;
  private edgeArrowsHasGeometry = false;
  private rejectedFlashUntilMs = 0;
  private rejectedFeedbackUntilMs = 0;
  private rejectedFlashTileX = -1;
  private rejectedFlashTileY = -1;
  private rejectedPulseSeq = 0;
  private lastEmittedFeedbackKey = '';
  private lastEmittedInspectKey = '';
  private pendingBlueprints: readonly PendingBlueprint[] = [];
  private pendingBlueprintsHasGeometry = false;
  private teammateCursors: readonly TeammateCursorState[] = [];
  private placementFlashes: ActivePlacementFlash[] = [];
  private teammateOverlayHasGeometry = false;
  private prefersReducedMotion = false;

  private terrainUploadCount = 0;
  private buildingsUploadCount = 0;
  private powerLinksRedrawCount = 0;

  private camX = STANDARD_CONFIG.width * TILE_PX * 0.5;
  private camY = STANDARD_CONFIG.height * TILE_PX * 0.5;
  private zoom: number = CAMERA_THEME.defaultZoom;
  private hudSafeInsets: HudSafeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  private hasAutoCentered = false;
  private userAdjustedCamera = false;
  private pendingResizeRecenter = false;

  private activeTool: CanvasToolMode = 'place';
  private selectedBuildingId: PlaceableBuildingId = BUILDING_WALL;
  private hoverTileX = -1;
  private hoverTileY = -1;
  private lastPointerClientX = 0;
  private lastPointerClientY = 0;
  private hasPointerInCanvas = false;
  private keyboardReticleActive = false;
  private suppressPointerHover = false;
  private lastPointerDownMs = -1000;
  private resizeObserver: ResizeObserver | null = null;

  private readonly heldKeys = new Set<string>();
  private readonly touchPointers = new Map<number, ActivePointer>();
  private touchGesture: TouchGestureState = createInitialTouchGestureState();
  private orientationRefitRafId = 0;
  private prevPinchDistance = 0;
  private prevPinchMidX = 0;
  private prevPinchMidY = 0;

  private dragMode: 'none' | 'pan' | 'place' | 'remove' = 'none';
  private activeDragPointerId = -1;
  private lastPanClientX = 0;
  private lastPanClientY = 0;
  private lastPaintTileX = -1;
  private lastPaintTileY = -1;

  private initialized = false;
  private disposed = false;

  public constructor(options: PixiRendererOptions) {
    this.hostElement = options.container;
    this.callbacks = options;
    this.app = new Application();
    this.worldContainer = new Container();
    this.worldContainer.eventMode = 'none';
    this.worldContainer.interactiveChildren = false;

    const hotkeys = new Map<string, PlaceableBuildingId>();
    for (let i = 0; i < PLACEABLE_BUILDING_IDS.length; i++) {
      const id = PLACEABLE_BUILDING_IDS[i];
      if (id === undefined) continue;
      const key = BUILDING_DEFS[id].hotkey;
      if (key.length > 0) {
        hotkeys.set(`Digit${key}`, id);
      }
    }
    this.hotkeyToBuilding = hotkeys;

    this.terrainCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.terrainSource = new CanvasSource({
      resource: this.terrainCanvas,
      scaleMode: 'nearest',
    });
    this.terrainTexture = new Texture({
      source: this.terrainSource,
      dynamic: true,
    });
    this.terrainSprite = new Sprite(this.terrainTexture);

    this.buildingsCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.buildingsSource = new CanvasSource({
      resource: this.buildingsCanvas,
      scaleMode: 'nearest',
    });
    this.buildingsTexture = new Texture({
      source: this.buildingsSource,
      dynamic: true,
    });
    this.buildingsSprite = new Sprite(this.buildingsTexture);

    this.backdropGraphics = new Graphics();
    this.powerLinksGraphics = new Graphics();
    this.coreHpGraphics = new Graphics();
    this.telegraphGraphics = new Graphics();
    this.fxGraphics = new Graphics();
    this.pendingBlueprintsGraphics = new Graphics();
    this.teammateOverlayGraphics = new Graphics();
    this.cursorGraphics = new Graphics();
    this.edgeArrowsGraphics = new Graphics();
    this.vignetteGraphics = new Graphics();

    this.atlasCanvas = createProceduralUnitAtlasCanvas();
    this.atlasSource = new CanvasSource({
      resource: this.atlasCanvas,
      scaleMode: 'linear',
    });
    this.archetypeTextures = createArchetypeAtlasTextures(this.atlasSource);

    this.worldContainer.addChild(this.backdropGraphics);
    this.worldContainer.addChild(this.terrainSprite);
    this.worldContainer.addChild(this.buildingsSprite);
    this.worldContainer.addChild(this.powerLinksGraphics);
    this.worldContainer.addChild(this.coreHpGraphics);
    this.worldContainer.addChild(this.telegraphGraphics);
    this.worldContainer.addChild(this.fxGraphics);
    this.worldContainer.addChild(this.pendingBlueprintsGraphics);
    this.worldContainer.addChild(this.teammateOverlayGraphics);
    this.worldContainer.addChild(this.cursorGraphics);

    this.redrawBackdrop(this.mapWidth * TILE_PX, this.mapHeight * TILE_PX);
    this.renderCoreHpBar();

    this.rebuildParticlePools(
      options.initialMaxUnits,
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
  }

  public async init(): Promise<void> {
    if (this.initialized || this.disposed) {
      return;
    }

    const initWidth = Math.max(
      CAMERA_THEME.minViewportWidth,
      this.hostElement.clientWidth || window.innerWidth,
    );
    const initHeight = Math.max(
      CAMERA_THEME.minViewportHeight,
      this.hostElement.clientHeight || window.innerHeight,
    );

    await this.app.init({
      width: initWidth,
      height: initHeight,
      background: CAMERA_THEME.backgroundHex,
      antialias: false,
      autoStart: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, CAMERA_THEME.maxDevicePixelRatio),
      preference: 'webgpu',
      powerPreference: 'high-performance',
      eventMode: 'none',
      eventFeatures: {
        move: false,
        globalMove: false,
        click: false,
        wheel: false,
      },
    });

    if (this.disposed) {
      this.app.destroy({ removeView: true, releaseGlobalResources: true });
      return;
    }

    this.app.stage.eventMode = 'none';
    this.app.stage.interactiveChildren = false;
    this.app.canvas.tabIndex = 0;
    this.app.canvas.setAttribute('role', 'application');
    this.app.canvas.setAttribute('aria-label', 'Pylon Fall tactical arena');
    this.app.canvas.setAttribute(
      'aria-description',
      'Arrow keys move tile reticle, Enter places selected structure, Delete or Backspace erases, WASD pans camera.',
    );
    this.app.canvas.style.display = 'block';
    this.app.canvas.style.width = '100%';
    this.app.canvas.style.height = '100%';
    this.app.canvas.style.touchAction = 'none';
    this.app.canvas.style.userSelect = 'none';
    this.hostElement.appendChild(this.app.canvas);
    this.app.stage.addChild(this.worldContainer);
    this.app.stage.addChild(this.edgeArrowsGraphics);
    this.app.stage.addChild(this.vignetteGraphics);

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.prefersReducedMotion = window.matchMedia(
        '(prefers-reduced-motion: reduce)',
      ).matches;
    }

    this.bindInputListeners();
    this.initialized = true;
    this.fitArenaToViewport();
  }

  public getBackendName(): string {
    if (!this.initialized) return 'Init';
    const raw = this.app.renderer.name;
    if (raw === 'webgpu') return 'WebGPU';
    if (raw === 'webgl') return 'WebGL2';
    return raw.toUpperCase();
  }

  public getUploadStats(): RendererUploadStats {
    return {
      terrainUploadCount: this.terrainUploadCount,
      buildingsUploadCount: this.buildingsUploadCount,
      powerLinksRedrawCount: this.powerLinksRedrawCount,
      archetypeContainerCount: this.archetypeContainers.length,
      activeFxCount: this.fxActiveCount,
    };
  }

  public setTool(tool: CanvasToolMode): void {
    this.activeTool = tool;
    this.redrawHoverCursor();
  }

  public getTool(): CanvasToolMode {
    return this.activeTool;
  }

  public setSelectedBuilding(buildingId: PlaceableBuildingId): void {
    this.selectedBuildingId = buildingId;
    this.activeTool = 'place';
    this.redrawHoverCursor();
  }

  public getSelectedBuilding(): PlaceableBuildingId {
    return this.selectedBuildingId;
  }

  public setShakeEnabled(enabled: boolean): void {
    this.shakeEnabled = enabled;
    if (!enabled) {
      this.shakeTrauma = 0;
      if (this.initialized && this.hadActiveShakeOffset) {
        this.applyCameraTransform(performance.now());
      }
    }
  }

  public isShakeEnabled(): boolean {
    return this.shakeEnabled;
  }

  public getShakeTrauma(): number {
    return this.shakeTrauma;
  }

  public setPendingBlueprints(blueprints: readonly PendingBlueprint[]): void {
    this.pendingBlueprints = blueprints;
    this.reservedCredits = computeReservedBlueprintCredits(
      blueprints,
      this.simConfig,
    );
    this.redrawPendingBlueprints();
    if (this.hoverTileX >= 0 && this.hoverTileY >= 0) {
      this.redrawHoverCursor();
    }
  }

  public hasRemovableBuildingAt(tx: number, ty: number): boolean {
    if (
      this.latestBuildings === null ||
      tx < 0 ||
      ty < 0 ||
      tx >= this.mapWidth ||
      ty >= this.mapHeight
    ) {
      return false;
    }
    const bld = this.latestBuildings[ty * this.mapWidth + tx] ?? BUILDING_NONE;
    return getBuildingDef(bld).removable;
  }

  public setTeammateCursors(cursors: readonly TeammateCursorState[]): void {
    this.teammateCursors = cursors;
    this.renderTeammateOverlayLayer(performance.now());
  }

  public addPlacementFlashes(flashes: readonly PlacementFlashEvent[]): void {
    if (flashes.length === 0) return;
    const nowMs = performance.now();
    for (let i = 0; i < flashes.length; i++) {
      const f = flashes[i];
      if (f === undefined) continue;
      if (
        f.tileX < 0 ||
        f.tileY < 0 ||
        f.tileX >= this.mapWidth ||
        f.tileY >= this.mapHeight
      ) {
        continue;
      }
      this.placementFlashes.push({
        tileX: f.tileX,
        tileY: f.tileY,
        playerId: f.playerId,
        buildingId: f.buildingId,
        startMs: nowMs,
      });
    }
    if (this.placementFlashes.length > MAX_ACTIVE_PLACEMENT_FLASHES) {
      this.placementFlashes = this.placementFlashes.slice(
        this.placementFlashes.length - MAX_ACTIVE_PLACEMENT_FLASHES,
      );
    }
    this.renderTeammateOverlayLayer(nowMs);
  }

  public setHudSafeInsets(insets: HudSafeInsets): void {
    const next: HudSafeInsets = {
      top: Number.isFinite(insets.top) ? Math.max(0, insets.top) : 0,
      right: Number.isFinite(insets.right) ? Math.max(0, insets.right) : 0,
      bottom: Number.isFinite(insets.bottom) ? Math.max(0, insets.bottom) : 0,
      left: Number.isFinite(insets.left) ? Math.max(0, insets.left) : 0,
    };
    const unchanged =
      Math.abs(next.top - this.hudSafeInsets.top) < 0.5 &&
      Math.abs(next.right - this.hudSafeInsets.right) < 0.5 &&
      Math.abs(next.bottom - this.hudSafeInsets.bottom) < 0.5 &&
      Math.abs(next.left - this.hudSafeInsets.left) < 0.5;
    if (unchanged) {
      if (this.pendingResizeRecenter && !this.userAdjustedCamera) {
        this.pendingResizeRecenter = false;
      }
      return;
    }
    this.hudSafeInsets = next;
    if (
      this.initialized &&
      (!this.hasAutoCentered || !this.userAdjustedCamera)
    ) {
      this.pendingResizeRecenter = false;
      this.fitArenaToViewport();
    } else if (this.userAdjustedCamera) {
      this.pendingResizeRecenter = false;
    }
  }

  public setSessionConfig(config: SwarmSimConfig): void {
    this.simConfig = config;
    this.latestCredits = config.startingCredits;
    this.latestCoreHp = config.coreMaxHp;
    this.latestCoreMaxHp = config.coreMaxHp;
    this.coreBarDirty = true;
    this.setSessionLimits(config.maxUnits, config.wallMaxHp);
  }

  public setSessionLimits(maxUnits: number, _wallMaxHp?: number): void {
    if (maxUnits !== this.poolCapacity) {
      this.rebuildParticlePools(
        maxUnits,
        this.mapWidth * TILE_PX,
        this.mapHeight * TILE_PX,
      );
    }
    this.lastAppliedWorldDelta = null;
    this.pendingBuildingsDelta = null;
    this.lastBuildingsUploadMs = -1;
    this.lastTerrainVersion = -1;
    this.latestBuildingPowerState = null;
    this.starterOreCoords = new Int32Array(0);
    this.latestPortalCoords = new Int32Array(0);
    this.latestPortalFrontMask = new Uint8Array(0);
    this.latestPortalPaths = null;
    this.latestTick = 0;
    this.latestWave = 1;
    this.latestNextBurstIndex = -1;
    this.latestMatchStatus = MATCH_STATUS_ACTIVE;
    this.coreBarDirty = true;
    this.rejectedFlashUntilMs = 0;
    this.rejectedFeedbackUntilMs = 0;
    this.rejectedFlashTileX = -1;
    this.rejectedFlashTileY = -1;
    this.fxActiveCount = 0;
    this.fxRingCursor = 0;
    this.lastFxTick = -1;
    this.shakeTrauma = 0;
    this.coreVignetteUntilMs = 0;
    this.slowMarkerCount = 0;
    if (this.fxHasGeometry) {
      this.fxGraphics.clear();
      this.fxHasGeometry = false;
    }
    if (this.telegraphHasGeometry) {
      this.telegraphGraphics.clear();
      this.telegraphHasGeometry = false;
    }
    if (this.edgeArrowsHasGeometry) {
      this.edgeArrowsGraphics.clear();
      this.edgeArrowsHasGeometry = false;
    }
    if (this.vignetteHasGeometry) {
      this.vignetteGraphics.clear();
      this.vignetteHasGeometry = false;
    }
    this.pendingBlueprints = [];
    this.reservedCredits = 0;
    if (this.pendingBlueprintsHasGeometry) {
      this.pendingBlueprintsGraphics.clear();
      this.pendingBlueprintsHasGeometry = false;
    }
    this.teammateCursors = [];
    this.placementFlashes = [];
    if (this.teammateOverlayHasGeometry) {
      this.teammateOverlayGraphics.clear();
      this.teammateOverlayHasGeometry = false;
    }
    if (this.initialized && this.hadActiveShakeOffset) {
      this.applyCameraTransform(performance.now());
    }
    this.emitPlacementFeedback(null);
    this.hasAutoCentered = false;
    this.userAdjustedCamera = false;
  }

  public fitArenaToViewport(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;

    const viewW = Math.max(
      CAMERA_THEME.minViewportWidth,
      this.initialized
        ? this.app.screen.width
        : this.hostElement.clientWidth || window.innerWidth,
    );
    const viewH = Math.max(
      CAMERA_THEME.minViewportHeight,
      this.initialized
        ? this.app.screen.height
        : this.hostElement.clientHeight || window.innerHeight,
    );
    const fit = computeSafeFitCamera(
      worldW,
      worldH,
      viewW,
      viewH,
      this.hudSafeInsets,
      CAMERA_THEME.fitZoomMargin,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.fitZoomMax,
    );
    this.camX = fit.camX;
    this.camY = fit.camY;
    this.zoom = fit.zoom;
    this.userAdjustedCamera = false;
    this.pendingResizeRecenter = false;
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  public centerOnCore(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    const centered = computeSafeCenterCamera(
      worldW,
      worldH,
      this.hudSafeInsets,
      this.zoom,
    );
    this.camX = centered.camX;
    this.camY = centered.camY;
    this.clampCamera();
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  public cancelActiveInteraction(): boolean {
    const hadDrag = this.dragMode !== 'none';
    const hadTouch = this.touchPointers.size > 0 || this.touchGesture.phase !== 'idle';
    const hadReticle = this.keyboardReticleActive;
    if (hadTouch) {
      this.touchPointers.clear();
      this.touchGesture = createInitialTouchGestureState();
      this.prevPinchDistance = 0;
    }
    if (hadDrag) {
      const dragId = this.activeDragPointerId;
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      if (
        this.initialized &&
        dragId >= 0 &&
        this.app.canvas.hasPointerCapture(dragId)
      ) {
        try {
          this.app.canvas.releasePointerCapture(dragId);
        } catch {
          // Ignore already-released capture
        }
      }
    }
    if (hadReticle) {
      this.keyboardReticleActive = false;
      this.suppressPointerHover = false;
      if (!this.hasPointerInCanvas) {
        this.updateHoverTile(-1, -1);
        return true;
      }
    }
    if (hadDrag || hadTouch || hadReticle) {
      this.redrawHoverCursor();
      return true;
    }
    return false;
  }

  public updateCamera(dtSec: number): void {
    if (!this.initialized || this.disposed) return;
    if (this.callbacks.isInputBlocked?.() === true) {
      this.heldKeys.clear();
      return;
    }

    let moveX = 0;
    let moveY = 0;
    if (this.heldKeys.has('KeyW') || this.heldKeys.has('ArrowUp')) moveY -= 1;
    if (this.heldKeys.has('KeyS') || this.heldKeys.has('ArrowDown')) moveY += 1;
    if (this.heldKeys.has('KeyA') || this.heldKeys.has('ArrowLeft')) moveX -= 1;
    if (this.heldKeys.has('KeyD') || this.heldKeys.has('ArrowRight')) moveX += 1;

    if (moveX !== 0 || moveY !== 0) {
      const invLen =
        moveX !== 0 && moveY !== 0 ? CAMERA_THEME.diagonalNormFactor : 1;
      const step = (CAMERA_THEME.panSpeedPxPerSec / this.zoom) * dtSec * invLen;
      this.camX += moveX * step;
      this.camY += moveY * step;
      this.userAdjustedCamera = true;
      this.pendingResizeRecenter = false;
      this.clampCamera();
      this.applyCameraTransform();
      this.refreshHoverFromLastPointer();
    }
  }

  public render(
    frame: RenderFrame<SwarmWorldDelta, SwarmHudTelemetry>,
    alpha: number,
  ): void {
    if (!this.initialized || this.disposed) {
      return;
    }

    const clampedAlpha = alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha;
    const { meta, unitBuf } = frame;
    const nowMs = performance.now();

    // 0. Track live tick, credits, Core HP, wave & directional telegraph telemetry from HUD payload
    this.latestTick = meta.tick;
    let cursorNeedsRedraw = false;
    let coreHpChanged = false;
    if (meta.hud !== undefined) {
      if (meta.hud.credits !== this.latestCredits) {
        this.latestCredits = meta.hud.credits;
        cursorNeedsRedraw = true;
      }
      if (
        meta.hud.coreHp !== this.latestCoreHp ||
        meta.hud.coreMaxHp !== this.latestCoreMaxHp
      ) {
        this.latestCoreHp = meta.hud.coreHp;
        this.latestCoreMaxHp = meta.hud.coreMaxHp;
        this.coreBarDirty = true;
        coreHpChanged = true;
      }
      this.latestWave = meta.hud.wave;
      this.latestNextBurstIndex = meta.hud.nextBurstIndex;
      this.latestMatchStatus = meta.hud.matchStatus;
    }

    // 1. Apply dirty-versioned terrain (once per map) and dirty/throttled building updates
    if (
      meta.worldDelta !== null &&
      meta.worldDelta !== this.lastAppliedWorldDelta
    ) {
      this.applyWorldDelta(meta.worldDelta, nowMs);
      this.lastAppliedWorldDelta = meta.worldDelta;
      cursorNeedsRedraw = false;
    } else if (
      this.pendingBuildingsDelta !== null &&
      shouldUploadBuildingsNow(false, nowMs, this.lastBuildingsUploadMs)
    ) {
      const pending = this.pendingBuildingsDelta;
      this.pendingBuildingsDelta = null;
      this.flushBuildingsUpload(pending, nowMs);
    }

    if (this.coreBarDirty) {
      this.renderCoreHpBar();
    }

    if (this.rejectedFlashUntilMs > 0) {
      cursorNeedsRedraw = true;
      if (nowMs >= this.rejectedFlashUntilMs) {
        this.rejectedFlashUntilMs = 0;
      }
    }
    if (this.rejectedFeedbackUntilMs > 0 && nowMs >= this.rejectedFeedbackUntilMs) {
      this.rejectedFeedbackUntilMs = 0;
      cursorNeedsRedraw = true;
    }
    if (cursorNeedsRedraw && (this.hoverTileX >= 0 || this.rejectedFlashTileX >= 0)) {
      this.redrawHoverCursor(nowMs);
      if (this.rejectedFlashUntilMs === 0 && this.rejectedFeedbackUntilMs === 0) {
        this.rejectedFlashTileX = -1;
        this.rejectedFlashTileY = -1;
      }
    } else if (coreHpChanged && this.hoverTileX >= 0) {
      this.emitTileInspection();
    }

    // 2. Ingest per-tick compact projectile/FX events (clear on rewind or timeline jump;
    //    gate trauma shake, vignette & relay alerts strictly on live forward steps)
    if (meta.tick !== this.lastFxTick) {
      const isLiveForwardStep = this.lastFxTick >= 0 && meta.tick === this.lastFxTick + 1;
      if (meta.tick < this.lastFxTick || (this.lastFxTick >= 0 && meta.tick > this.lastFxTick + 1)) {
        this.fxActiveCount = 0;
        this.fxRingCursor = 0;
        this.shakeTrauma = 0;
        this.coreVignetteUntilMs = 0;
      }
      this.lastFxTick = meta.tick;
      const fxEvents = meta.fxEvents;
      if (fxEvents !== undefined && fxEvents !== null && fxEvents.length >= FX_STRIDE_I32) {
        this.ingestFxEvents(fxEvents, nowMs, isLiveForwardStep);
      }
    }

    // 2b. Decay camera trauma smoothly and apply visual-only shake offset when active
    if (this.lastShakeUpdateMs > 0 && this.shakeTrauma > 0) {
      const dtSec = Math.max(0, Math.min(0.1, (nowMs - this.lastShakeUpdateMs) * 0.001));
      this.shakeTrauma = Math.max(0, this.shakeTrauma - dtSec * JUICE_THEME.traumaDecayPerSec);
    }
    this.lastShakeUpdateMs = nowMs;
    if (this.shakeTrauma > 0 || this.hadActiveShakeOffset) {
      this.applyCameraTransform(nowMs);
    }

    // 3. Interpolate active units from single prev+curr buffer into 3 archetype ParticleContainers
    const activeCount = Math.min(meta.activeUnits, this.poolCapacity);
    const requiredBytes = activeCount * UNIT_STRIDE_BYTES;
    const writeCursors = this.archetypeWriteCursors;
    writeCursors.fill(0);
    let slowCount = 0;
    const maxSlowMarkers = FX_RENDER_CONFIG.maxSlowMarkers;
    const slowCoords = this.slowMarkerCoords;

    if (activeCount > 0 && unitBuf.byteLength >= requiredBytes) {
      let view = this.int32ViewCache.get(unitBuf);
      if (view === undefined || view.buffer !== unitBuf) {
        view = new Int32Array(unitBuf);
        this.int32ViewCache.set(unitBuf, view);
      }

      const pools = this.archetypePools;
      const pxPerQ10 = TILE_PX / Q10_SCALE;

      for (let i = 0; i < activeCount; i++) {
        const base = i * UNIT_STRIDE_I32;
        const prevX = view[base] ?? 0;
        const prevY = view[base + 1] ?? 0;
        const currX = view[base + 2] ?? 0;
        const currY = view[base + 3] ?? 0;
        const kindAndFlags = view[base + 4] ?? 0;
        const rawKind = kindAndFlags & 0xff;
        const kindIdx = rawKind >= 0 && rawKind < UNIT_KIND_COUNT ? rawKind : 0;

        const pool = pools[kindIdx];
        const slot = writeCursors[kindIdx] ?? 0;
        if (pool === undefined || slot >= this.poolCapacity) {
          continue;
        }
        const p = pool[slot];
        if (p === undefined) {
          continue;
        }

        const xPx = (prevX + (currX - prevX) * clampedAlpha) * pxPerQ10;
        const yPx = (prevY + (currY - prevY) * clampedAlpha) * pxPerQ10;
        p.x = xPx;
        p.y = yPx;
        writeCursors[kindIdx] = slot + 1;

        if (((kindAndFlags >> 8) & UNIT_FLAG_SLOWED) !== 0 && slowCount < maxSlowMarkers) {
          const sOff = slowCount * 2;
          slowCoords[sOff] = xPx;
          slowCoords[sOff + 1] = yPx;
          slowCount++;
        }
      }
    }
    this.slowMarkerCount = slowCount;

    // Hide any retired slots per archetype without calling removeParticle()
    for (let k = 0; k < UNIT_KIND_COUNT; k++) {
      const nextCount = writeCursors[k] ?? 0;
      const prevCount = this.lastArchetypeCounts[k] ?? 0;
      if (nextCount < prevCount) {
        const pool = this.archetypePools[k];
        if (pool !== undefined) {
          for (let i = nextCount; i < prevCount; i++) {
            const p = pool[i];
            if (p !== undefined) {
              p.x = OFF_SCREEN_COORD;
              p.y = OFF_SCREEN_COORD;
            }
          }
        }
      }
      const container = this.archetypeContainers[k];
      if (container !== undefined) {
        container.visible = nextCount > 0;
      }
      this.lastArchetypeCounts[k] = nextCount;
    }

    // 4. Redraw pulsing portal beacons, animated flow-path threat chevrons & off-screen arrows
    this.renderTelegraphLayer(nowMs);
    this.renderEdgeArrowsLayer(nowMs);

    // 5. Redraw transient projectile/beam/splash/arc/combat FX, slow halos, teammate cursors/flashes & Core-hit danger vignette
    this.renderFxLayer(nowMs);
    this.renderTeammateOverlayLayer(nowMs);
    this.renderVignetteLayer(nowMs);

    this.app.renderer.render(this.app.stage);
  }

  /** Render current stage even before the first simulation frame arrives. */
  public renderIdle(): void {
    if (!this.initialized || this.disposed) return;
    if (
      this.teammateCursors.length > 0 ||
      this.placementFlashes.length > 0 ||
      this.teammateOverlayHasGeometry
    ) {
      this.renderTeammateOverlayLayer(performance.now());
    }
    this.app.renderer.render(this.app.stage);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unbindInputListeners();
    this.heldKeys.clear();
    this.touchPointers.clear();
    this.touchGesture = createInitialTouchGestureState();
    this.prevPinchDistance = 0;

    for (let i = 0; i < this.archetypeContainers.length; i++) {
      const c = this.archetypeContainers[i];
      if (c !== undefined) {
        c.destroy();
      }
    }
    this.archetypeContainers = [];
    this.archetypePools = [];

    this.backdropGraphics.destroy();
    this.powerLinksGraphics.destroy();
    this.coreHpGraphics.destroy();
    this.telegraphGraphics.destroy();
    this.fxGraphics.destroy();
    this.pendingBlueprintsGraphics.destroy();
    this.teammateOverlayGraphics.destroy();
    this.cursorGraphics.destroy();
    this.edgeArrowsGraphics.destroy();
    this.vignetteGraphics.destroy();
    this.terrainSprite.destroy();
    this.buildingsSprite.destroy();
    this.worldContainer.destroy();
    this.terrainTexture.destroy(true);
    this.buildingsTexture.destroy(true);
    for (let i = 0; i < this.archetypeTextures.length; i++) {
      this.archetypeTextures[i]?.destroy(false);
    }
    this.atlasSource.destroy();

    if (this.initialized) {
      this.app.destroy({ removeView: true, releaseGlobalResources: true });
      this.initialized = false;
    }
  }

  private ingestFxEvents(
    events: Int32Array,
    nowMs: number,
    isLiveForwardStep: boolean,
  ): void {
    const pxPerQ10 = TILE_PX / Q10_SCALE;
    const maxActive = FX_RENDER_CONFIG.maxActiveFx;
    const totalWords = events.length;
    let addedTrauma = 0;
    let sawCoreHit = false;
    let sawPylonSevered = false;

    for (let off = 0; off + FX_STRIDE_I32 <= totalWords; off += FX_STRIDE_I32) {
      const fxKind = events[off] ?? FX_KIND_PULSE;
      const srcX = (events[off + 1] ?? 0) * pxPerQ10;
      const srcY = (events[off + 2] ?? 0) * pxPerQ10;
      const dstX = (events[off + 3] ?? 0) * pxPerQ10;
      const dstY = (events[off + 4] ?? 0) * pxPerQ10;
      const param = events[off + 5] ?? 0;
      const lowParam = param & 0xffff;
      const splashPx = lowParam * pxPerQ10;
      const durationTicks = (param >>> 16) & 0xff;
      const theme = getFxTheme(fxKind);
      const durationMs = Math.max(durationTicks * SIM_TICK_MS, theme.durationMs);

      const alloc = allocateFxRingSlot(this.fxActiveCount, this.fxRingCursor, maxActive);
      const slot = alloc.slot;
      this.fxActiveCount = alloc.nextActiveCount;
      this.fxRingCursor = alloc.nextRingCursor;

      this.fxKindPool[slot] = fxKind & 0xff;
      this.fxSrcXPool[slot] = srcX;
      this.fxSrcYPool[slot] = srcY;
      this.fxDstXPool[slot] = dstX;
      this.fxDstYPool[slot] = dstY;
      this.fxSplashPxPool[slot] = splashPx;
      this.fxParamPool[slot] = lowParam;
      this.fxSpawnMsPool[slot] = nowMs;
      this.fxDurationMsPool[slot] = durationMs;

      if (isLiveForwardStep) {
        if (fxKind === FX_KIND_MORTAR) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.mortarTrauma);
        } else if (fxKind === FX_KIND_BUILDING_DESTROYED) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.buildingDestroyedTrauma);
        } else if (fxKind === FX_KIND_PYLON_SEVERED) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.pylonSeveredTrauma);
          sawPylonSevered = true;
        } else if (fxKind === FX_KIND_CORE_HIT) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.coreHitTrauma);
          sawCoreHit = true;
        }
      }
    }

    if (isLiveForwardStep) {
      if (addedTrauma > 0 && this.shakeEnabled && !this.prefersReducedMotion) {
        this.shakeTrauma = Math.min(1, this.shakeTrauma + addedTrauma);
      }
      if (sawCoreHit) {
        this.coreVignetteUntilMs = nowMs + JUICE_THEME.coreVignetteDurationMs;
      }
      if (sawPylonSevered) {
        this.callbacks.onRelaySevered?.();
      }
    }
  }

  private renderFxLayer(nowMs: number): void {
    const slowCount = this.slowMarkerCount;
    if (slowCount === 0 && this.fxActiveCount === 0) {
      if (this.fxHasGeometry) {
        this.fxGraphics.clear();
        this.fxHasGeometry = false;
      }
      return;
    }

    const g = this.fxGraphics;
    g.clear();
    let drewAny = false;

    // Draw subtle slow rings around slowed enemies (Arc turret feedback)
    if (slowCount > 0) {
      const coords = this.slowMarkerCoords;
      const r = FX_RENDER_CONFIG.slowHaloRadiusPx;
      for (let i = 0; i < slowCount; i++) {
        const off = i * 2;
        g.circle(coords[off] ?? 0, coords[off + 1] ?? 0, r);
      }
      g.stroke({
        width: FX_RENDER_CONFIG.slowHaloStrokeWidth,
        color: FX_RENDER_CONFIG.slowHaloColor,
        alpha: FX_RENDER_CONFIG.slowHaloAlpha,
      });
      drewAny = true;
    }

    if (this.fxActiveCount === 0) {
      this.fxHasGeometry = drewAny;
      return;
    }

    let i = 0;
    while (i < this.fxActiveCount) {
      const spawnMs = this.fxSpawnMsPool[i] ?? 0;
      const durMs = this.fxDurationMsPool[i] ?? 1;
      const elapsed = nowMs - spawnMs;
      if (elapsed >= durMs || durMs <= 0) {
        const last = this.fxActiveCount - 1;
        if (i !== last) {
          this.fxKindPool[i] = this.fxKindPool[last] ?? 0;
          this.fxSrcXPool[i] = this.fxSrcXPool[last] ?? 0;
          this.fxSrcYPool[i] = this.fxSrcYPool[last] ?? 0;
          this.fxDstXPool[i] = this.fxDstXPool[last] ?? 0;
          this.fxDstYPool[i] = this.fxDstYPool[last] ?? 0;
          this.fxSplashPxPool[i] = this.fxSplashPxPool[last] ?? 0;
          this.fxParamPool[i] = this.fxParamPool[last] ?? 0;
          this.fxSpawnMsPool[i] = this.fxSpawnMsPool[last] ?? 0;
          this.fxDurationMsPool[i] = this.fxDurationMsPool[last] ?? 0;
        }
        this.fxActiveCount = last;
        continue;
      }

      const t = elapsed <= 0 ? 0 : elapsed / durMs;
      const fxKind = this.fxKindPool[i] ?? FX_KIND_PULSE;
      const sx = this.fxSrcXPool[i] ?? 0;
      const sy = this.fxSrcYPool[i] ?? 0;
      const dx = this.fxDstXPool[i] ?? 0;
      const dy = this.fxDstYPool[i] ?? 0;
      const splashPx = this.fxSplashPxPool[i] ?? 0;
      const param = this.fxParamPool[i] ?? 0;
      const style = getFxTheme(fxKind);
      const fade = Math.max(0.15, 1 - t) * style.alpha;

      switch (style.renderKind) {
        case 'beam': {
          g.moveTo(sx, sy);
          g.lineTo(dx, dy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.moveTo(sx, sy);
          g.lineTo(dx, dy);
          g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade });

          g.circle(dx, dy, style.impactRadius * (1 - t * 0.4));
          g.fill({ color: style.primaryColor, alpha: fade * 0.85 });
          break;
        }

        case 'arc': {
          const vx = dx - sx;
          const vy = dy - sy;
          const len = Math.hypot(vx, vy) || 1;
          const nx = -vy / len;
          const ny = vx / len;
          const sign = (i & 1) === 0 ? 1 : -1;
          const jitter = FX_RENDER_CONFIG.arcJitterPx * sign;
          const m1x = sx + vx * 0.33 + nx * jitter;
          const m1y = sy + vy * 0.33 + ny * jitter;
          const m2x = sx + vx * 0.67 - nx * jitter * 0.8;
          const m2y = sy + vy * 0.67 - ny * jitter * 0.8;

          g.moveTo(sx, sy);
          g.lineTo(m1x, m1y);
          g.lineTo(m2x, m2y);
          g.lineTo(dx, dy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.moveTo(sx, sy);
          g.lineTo(m1x, m1y);
          g.lineTo(m2x, m2y);
          g.lineTo(dx, dy);
          g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade });

          g.circle(dx, dy, style.impactRadius * (0.6 + t * 0.4));
          g.stroke({ width: style.coreWidth, color: style.primaryColor, alpha: fade });
          break;
        }

        case 'mortar': {
          const split = FX_RENDER_CONFIG.mortarBlastSplitT;
          if (t < split) {
            const flightT = t / split;
            const dist = Math.hypot(dx - sx, dy - sy);
            const arcH = Math.max(
              FX_RENDER_CONFIG.mortarMinArcPx,
              dist * FX_RENDER_CONFIG.mortarArcHeightRatio,
            );
            const bx = sx + (dx - sx) * flightT;
            const by =
              sy + (dy - sy) * flightT - 4 * arcH * flightT * (1 - flightT);
            const prevT = Math.max(0, flightT - 0.18);
            const px = sx + (dx - sx) * prevT;
            const py =
              sy + (dy - sy) * prevT - 4 * arcH * prevT * (1 - prevT);

            g.moveTo(px, py);
            g.lineTo(bx, by);
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: style.alpha });

            g.circle(bx, by, style.headRadius);
            g.fill({ color: style.coreColor, alpha: style.alpha });
          } else {
            const blastT = (t - split) / (1 - split);
            const maxR = splashPx > 0 ? splashPx : style.impactRadius;
            const ringR = Math.max(3, maxR * (0.35 + 0.65 * blastT));
            const blastAlpha = Math.max(0.1, 1 - blastT) * style.alpha;
            g.circle(dx, dy, ringR);
            g.fill({ color: style.primaryColor, alpha: blastAlpha * 0.25 });
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: blastAlpha });

            g.circle(dx, dy, ringR * 0.45);
            g.fill({ color: style.coreColor, alpha: blastAlpha * 0.7 });
          }
          break;
        }

        case 'bolt': {
          const headT = Math.min(1, t * 1.35);
          const tailT = Math.max(0, headT - FX_RENDER_CONFIG.boltTailRatio);
          const hx = sx + (dx - sx) * headT;
          const hy = sy + (dy - sy) * headT;
          const tx = sx + (dx - sx) * tailT;
          const ty = sy + (dy - sy) * tailT;

          g.moveTo(tx, ty);
          g.lineTo(hx, hy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.circle(hx, hy, style.headRadius);
          g.fill({ color: style.coreColor, alpha: fade });

          if (fxKind === FX_KIND_PULSE || fxKind === FX_KIND_GATLING) {
            g.circle(dx, dy, style.impactRadius * (1 - t * 0.5));
            g.fill({ color: style.primaryColor, alpha: fade * 0.65 });
          }
          break;
        }

        case 'ring': {
          const outerR = Math.max(4, style.impactRadius * (0.25 + 0.85 * t));
          const innerR = outerR * 0.58;
          g.circle(dx, dy, outerR);
          g.stroke({ width: style.lineWidth * (1 - t * 0.45), color: style.primaryColor, alpha: fade });

          g.circle(dx, dy, innerR);
          g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade * 0.85 });

          if (fxKind === FX_KIND_CORE_HIT) {
            g.circle(dx, dy, Math.max(2, style.headRadius * (1 - t * 0.65)));
            g.fill({ color: style.primaryColor, alpha: fade * 0.45 });
          } else if (fxKind === FX_KIND_WAVE_BURST) {
            g.circle(dx, dy, outerR * 0.28);
            g.fill({ color: style.coreColor, alpha: fade * 0.35 });
          }
          break;
        }

        case 'burst': {
          if (fxKind === FX_KIND_KILL_POP) {
            const uTheme = getUnitArchetypeTheme(param);
            const popPrimary = hexColorToNumber(uTheme.bodyFill);
            const popCore = hexColorToNumber(uTheme.coreFill);
            const ringR = Math.max(2.5, style.impactRadius * (0.28 + 0.72 * t));
            g.circle(dx, dy, ringR);
            g.stroke({ width: style.lineWidth * (1 - t * 0.4), color: popPrimary, alpha: fade });

            const sparkIn = ringR * 0.55;
            const sparkOut = ringR + 4.5 * (1 - t * 0.3);
            const baseAngle = (i & 3) * 0.39 + 0.4;
            for (let s = 0; s < 4; s++) {
              const a = baseAngle + s * (Math.PI * 0.5);
              const ca = Math.cos(a);
              const sa = Math.sin(a);
              g.moveTo(dx + ca * sparkIn, dy + sa * sparkIn);
              g.lineTo(dx + ca * sparkOut, dy + sa * sparkOut);
            }
            g.stroke({ width: style.coreWidth, color: popCore, alpha: fade });
          } else if (fxKind === FX_KIND_BUILDING_HIT) {
            const hitX = (sx + dx) * 0.5;
            const hitY = (sy + dy) * 0.5;
            const span = style.impactRadius * (0.35 + 0.65 * t);
            const baseAngle = Math.atan2(sy - dy, sx - dx);
            for (let s = 0; s < 3; s++) {
              const a = baseAngle + (s - 1) * 0.65;
              g.moveTo(hitX, hitY);
              g.lineTo(hitX + Math.cos(a) * span, hitY + Math.sin(a) * span);
            }
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });
            g.circle(hitX, hitY, style.headRadius * (1 - t * 0.5));
            g.fill({ color: style.coreColor, alpha: fade });
          } else if (fxKind === FX_KIND_PYLON_SEVERED) {
            const ringR = Math.max(4, style.impactRadius * (0.25 + 0.85 * t));
            g.circle(dx, dy, ringR);
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });
            g.circle(dx, dy, ringR * 0.6);
            g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade * 0.9 });

            // 4 jagged electric amber arc-snap rays radiating from the severed relay
            const rayLen = ringR * 1.15;
            const baseAngle = 0.35 + (i & 3) * 0.25;
            for (let s = 0; s < 4; s++) {
              const a = baseAngle + s * (Math.PI * 0.5);
              const ca = Math.cos(a);
              const sa = Math.sin(a);
              const mx = dx + ca * (rayLen * 0.52) - sa * 3.5;
              const my = dy + sa * (rayLen * 0.52) + ca * 3.5;
              g.moveTo(dx, dy);
              g.lineTo(mx, my);
              g.lineTo(dx + ca * rayLen, dy + sa * rayLen);
            }
            g.stroke({ width: style.coreWidth + 0.4, color: style.coreColor, alpha: fade });
          } else {
            // FX_KIND_BUILDING_DESTROYED: bright breach shockwave + 6 rubble shards
            const ringR = Math.max(4, style.impactRadius * (0.3 + 0.75 * t));
            g.circle(dx, dy, ringR);
            g.fill({ color: style.primaryColor, alpha: fade * 0.22 });
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

            const shardDist = ringR * 0.92;
            for (let s = 0; s < 6; s++) {
              const a = s * (Math.PI / 3) + 0.2;
              const rx = dx + Math.cos(a) * shardDist;
              const ry = dy + Math.sin(a) * shardDist;
              const sz = Math.max(1.2, style.headRadius * (1 - t * 0.55));
              g.rect(rx - sz * 0.5, ry - sz * 0.5, sz, sz);
            }
            g.fill({ color: style.coreColor, alpha: fade * 0.9 });
          }
          break;
        }
      }

      drewAny = true;
      i++;
    }

    this.fxHasGeometry = drewAny;
  }

  private renderVignetteLayer(nowMs: number): void {
    const remaining = this.coreVignetteUntilMs - nowMs;
    if (remaining <= 0) {
      if (this.vignetteHasGeometry) {
        this.vignetteGraphics.clear();
        this.vignetteHasGeometry = false;
      }
      this.coreVignetteUntilMs = 0;
      return;
    }

    const ratio = Math.min(1, remaining / JUICE_THEME.coreVignetteDurationMs);
    const alpha = ratio * ratio * JUICE_THEME.coreVignetteMaxAlpha;
    const screenW = this.app.screen.width;
    const screenH = this.app.screen.height;
    const b = JUICE_THEME.coreVignetteBorderPx;
    const color = JUICE_THEME.coreVignetteColor;

    const g = this.vignetteGraphics;
    g.clear();
    // 4 soft screen-edge danger bands (no center occlusion)
    g.rect(0, 0, screenW, b).fill({ color, alpha: alpha * 0.72 });
    g.rect(0, screenH - b, screenW, b).fill({ color, alpha: alpha * 0.72 });
    g.rect(0, b, b, Math.max(0, screenH - b * 2)).fill({ color, alpha: alpha * 0.65 });
    g.rect(screenW - b, b, b, Math.max(0, screenH - b * 2)).fill({
      color,
      alpha: alpha * 0.65,
    });
    g.rect(2, 2, Math.max(0, screenW - 4), Math.max(0, screenH - 4)).stroke({
      width: 4,
      color,
      alpha: Math.min(0.85, alpha * 2.1),
    });
    this.vignetteHasGeometry = true;
  }

  private rebuildParticlePools(
    maxUnits: number,
    worldPxW: number,
    worldPxH: number,
  ): void {
    const capacity = Math.max(1, maxUnits | 0);
    for (let i = 0; i < this.archetypeContainers.length; i++) {
      const c = this.archetypeContainers[i];
      if (c !== undefined) {
        this.worldContainer.removeChild(c);
        c.destroy();
      }
    }

    const { containers, pools } = createMultiArchetypeParticleContainers(
      this.archetypeTextures,
      capacity,
      worldPxW,
      worldPxH,
    );

    this.archetypeContainers = containers;
    this.archetypePools = pools;
    this.poolCapacity = capacity;
    this.lastArchetypeCounts.fill(0);

    // Keep all 3 enemy ParticleContainers above buildings/power-links and below FX & cursor
    const fxIndex = this.worldContainer.getChildIndex(this.fxGraphics);
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (c !== undefined) {
        c.visible = false;
        this.worldContainer.addChildAt(c, fxIndex + i);
      }
    }
  }

  private applyWorldDelta(delta: SwarmWorldDelta, nowMs: number): void {
    const dimensionsChanged =
      delta.width !== this.mapWidth || delta.height !== this.mapHeight;

    if (dimensionsChanged) {
      this.mapWidth = delta.width;
      this.mapHeight = delta.height;
      const pxW = this.mapWidth * TILE_PX;
      const pxH = this.mapHeight * TILE_PX;

      this.terrainCanvas.width = pxW;
      this.terrainCanvas.height = pxH;
      syncResizedDynamicTexture(this.terrainSource, this.terrainTexture, pxW, pxH);

      this.buildingsCanvas.width = pxW;
      this.buildingsCanvas.height = pxH;
      syncResizedDynamicTexture(this.buildingsSource, this.buildingsTexture, pxW, pxH);

      this.redrawBackdrop(pxW, pxH);
      this.coreBarDirty = true;

      for (let i = 0; i < this.archetypeContainers.length; i++) {
        const c = this.archetypeContainers[i];
        if (c !== undefined) {
          c.boundsArea = new Rectangle(0, 0, pxW, pxH);
        }
      }
      this.lastTerrainVersion = -1;
      this.lastBuildingsUploadMs = -1;
      this.hasAutoCentered = false;
      if (this.keyboardReticleActive && this.hoverTileX >= 0 && this.hoverTileY >= 0) {
        this.hoverTileX = Math.max(0, Math.min(this.mapWidth - 1, this.hoverTileX));
        this.hoverTileY = Math.max(0, Math.min(this.mapHeight - 1, this.hoverTileY));
      }
    }

    const terrainVersionChanged = delta.terrainVersion !== this.lastTerrainVersion;
    if (delta.tiles !== null) {
      this.latestTiles = delta.tiles;
      if (dimensionsChanged || terrainVersionChanged) {
        this.redrawTerrainLayer(delta.width, delta.height, delta.tiles);
        this.cacheStarterOreCoords(delta.width, delta.height, delta.tiles);
        this.lastTerrainVersion = delta.terrainVersion;
      }
    }

    this.latestBuildings = delta.buildings;
    this.latestBuildingHp = delta.buildingHp;
    this.latestBuildingMaxHp = delta.buildingMaxHp;
    this.latestBuildingPowerState = delta.buildingPowerState;
    this.latestBuildingCapacitor = delta.buildingCapacitor;
    if (
      delta.coreHp !== this.latestCoreHp ||
      delta.coreMaxHp !== this.latestCoreMaxHp
    ) {
      this.latestCoreHp = delta.coreHp;
      this.latestCoreMaxHp = delta.coreMaxHp;
      this.coreBarDirty = true;
    }
    this.latestPortalCoords = delta.portalCoords;
    if (delta.portalFrontMask !== undefined) {
      this.latestPortalFrontMask = delta.portalFrontMask;
    }
    if (delta.portalPaths !== undefined && delta.portalPaths !== null) {
      this.latestPortalPaths = delta.portalPaths;
    } else if (dimensionsChanged || terrainVersionChanged) {
      this.latestPortalPaths = null;
    }

    if (
      shouldUploadBuildingsNow(
        delta.hasStructuralChange || dimensionsChanged,
        nowMs,
        this.lastBuildingsUploadMs,
      )
    ) {
      this.pendingBuildingsDelta = null;
      this.flushBuildingsUpload(delta, nowMs);
    } else {
      this.pendingBuildingsDelta = delta;
    }

    if (!this.hasAutoCentered) {
      this.hasAutoCentered = true;
      this.fitArenaToViewport();
    }
    this.redrawHoverCursor(nowMs);
  }

  private flushBuildingsUpload(delta: SwarmWorldDelta, nowMs: number): void {
    this.redrawBuildingsLayer(
      delta.width,
      delta.height,
      delta.buildings,
      delta.buildingHp,
      delta.buildingMaxHp,
      delta.buildingPowerState,
      delta.buildingCapacitor,
      delta.coreHp,
      delta.coreMaxHp,
    );
    this.redrawPowerLinks(delta.width, delta.powerLinks);
    this.lastBuildingsUploadMs = nowMs;
  }

  private redrawBackdrop(worldPxW: number, worldPxH: number): void {
    const g = this.backdropGraphics;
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

  private cacheStarterOreCoords(
    width: number,
    height: number,
    tiles: Uint8Array,
  ): void {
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
    this.starterOreCoords = coords;
  }

  private renderCoreHpBar(): void {
    this.coreBarDirty = false;
    const g = this.coreHpGraphics;
    g.clear();

    const layout = computeCoreHpBarLayout(
      this.mapWidth,
      this.mapHeight,
      this.simConfig.coreHalfExtent,
      this.latestCoreHp,
      this.latestCoreMaxHp,
    );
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

  private redrawTerrainLayer(
    width: number,
    height: number,
    tiles: Uint8Array,
  ): void {
    const ctx = this.terrainCanvas.getContext('2d');
    if (ctx === null) return;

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
            const northCliff = ty === 0 || (tiles[(ty - 1) * width + tx] ?? TILE_CLIFF) === TILE_CLIFF;
            const southCliff =
              ty === height - 1 || (tiles[(ty + 1) * width + tx] ?? TILE_CLIFF) === TILE_CLIFF;
            const westCliff = tx === 0 || (tiles[rowOff + tx - 1] ?? TILE_CLIFF) === TILE_CLIFF;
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
            ctx.fillRect(px + inset, py + inset, TILE_PX - inset * 2, TILE_PX - inset * 2);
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
            ctx.fillRect(px + inset, py + inset, TILE_PX - inset * 2, TILE_PX - inset * 2);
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
            ctx.fillRect(px + core - 1, py + core - 1, TILE_PX - (core - 1) * 2, TILE_PX - (core - 1) * 2);
            ctx.fillStyle = theme.highlightFill;
            ctx.fillRect(px + core + 1, py + core + 1, TILE_PX - (core + 1) * 2, TILE_PX - (core + 1) * 2);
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

    this.terrainSource.update();
    this.terrainUploadCount++;
  }

  private redrawBuildingsLayer(
    width: number,
    height: number,
    buildings: Uint8Array,
    buildingHp: Uint16Array,
    buildingMaxHp: Uint16Array,
    buildingPowerState: Uint8Array,
    buildingCapacitor: Uint16Array,
    coreHp: number,
    coreMaxHp: number,
  ): void {
    const ctx = this.buildingsCanvas.getContext('2d');
    if (ctx === null) return;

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

    this.buildingsSource.update();
    this.buildingsUploadCount++;
  }

  private redrawPowerLinks(width: number, powerLinks: Int32Array): void {
    const g = this.powerLinksGraphics;
    g.clear();
    const pairLen = powerLinks.length;
    if (pairLen < 2 || width <= 0) {
      this.powerLinksRedrawCount++;
      return;
    }

    const halfTile = TILE_PX * 0.5;
    for (let i = 0; i + 1 < pairLen; i += 2) {
      const fromCell = powerLinks[i] ?? 0;
      const toCell = powerLinks[i + 1] ?? 0;
      const fx = (fromCell % width) * TILE_PX + halfTile;
      const fy = Math.trunc(fromCell / width) * TILE_PX + halfTile;
      const tx = (toCell % width) * TILE_PX + halfTile;
      const ty = Math.trunc(toCell / width) * TILE_PX + halfTile;
      g.moveTo(fx, fy);
      g.lineTo(tx, ty);
    }
    g.stroke({
      width: POWER_OVERLAY_THEME.linkWidth,
      color: POWER_OVERLAY_THEME.linkColor,
      alpha: POWER_OVERLAY_THEME.linkAlpha,
    });

    for (let i = 0; i + 1 < pairLen; i += 2) {
      const toCell = powerLinks[i + 1] ?? 0;
      const tx = (toCell % width) * TILE_PX + halfTile;
      const ty = Math.trunc(toCell / width) * TILE_PX + halfTile;
      g.circle(tx, ty, POWER_OVERLAY_THEME.nodeDotRadius);
    }
    g.fill({
      color: POWER_OVERLAY_THEME.nodeDotColor,
      alpha: POWER_OVERLAY_THEME.nodeDotAlpha,
    });
    this.powerLinksRedrawCount++;
  }

  private getPortalMask(portalIdx: number, px: number, py: number): number {
    if (portalIdx < this.latestPortalFrontMask.length) {
      return this.latestPortalFrontMask[portalIdx] ?? 0;
    }
    // Fallback heuristic if a synthetic delta omitted portalFrontMask
    const cx = this.mapWidth * 0.5;
    const cy = this.mapHeight * 0.5;
    const dx = px - cx;
    const dy = py - cy;
    if (Math.abs(dy) >= Math.abs(dx)) {
      return dy < 0 ? 1 : 4;
    }
    return dx > 0 ? 2 : 8;
  }

  private renderTelegraphLayer(nowMs: number): void {
    const coords = this.latestPortalCoords;
    const portalCount = coords.length >> 1;
    const oreCoords = this.starterOreCoords;
    const showStarterOreRings =
      this.latestWave <= 1 &&
      this.latestMatchStatus === MATCH_STATUS_ACTIVE &&
      oreCoords.length >= 2;
    if (portalCount <= 0 && !showStarterOreRings) {
      if (this.telegraphHasGeometry) {
        this.telegraphGraphics.clear();
        this.telegraphHasGeometry = false;
      }
      return;
    }

    const g = this.telegraphGraphics;
    g.clear();

    const activeFrontMask = resolveTelegraphedPortalMask(
      this.latestNextBurstIndex,
      this.latestTick,
      this.latestMatchStatus,
    );
    const openingPreviewMask = resolveOpeningPreviewPortalMask(
      this.latestNextBurstIndex,
      this.latestTick,
      this.latestMatchStatus,
    );
    const animMs = this.prefersReducedMotion ? 0 : nowMs;
    const waypointsPerPortal = TELEGRAPH_CONFIG.portalPathWaypoints;
    const paths = this.latestPortalPaths;

    // Subtle Wave 1 harvest rings on unharvested starter Ore Veins near Core
    if (showStarterOreRings) {
      const oreCount = oreCoords.length >> 1;
      const pulse = this.prefersReducedMotion
        ? 0.5
        : 0.5 + 0.5 * Math.sin(animMs * TELEGRAPH_THEME.starterOrePulseSpeedRadPerMs);
      const ringR =
        TELEGRAPH_THEME.starterOreMinRadiusPx +
        (TELEGRAPH_THEME.starterOreMaxRadiusPx - TELEGRAPH_THEME.starterOreMinRadiusPx) *
          pulse;
      const buildings = this.latestBuildings;
      for (let i = 0; i < oreCount; i++) {
        const ox = oreCoords[i * 2] ?? -1;
        const oy = oreCoords[i * 2 + 1] ?? -1;
        if (ox < 0 || oy < 0 || ox >= this.mapWidth || oy >= this.mapHeight) {
          continue;
        }
        const cell = oy * this.mapWidth + ox;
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
      if (px < 0 || py < 0 || px >= this.mapWidth || py >= this.mapHeight) {
        continue;
      }
      const wx = (px + 0.5) * TILE_PX;
      const wy = (py + 0.5) * TILE_PX;
      const portalMask = this.getPortalMask(p, px, py);
      const isTelegraphed =
        activeFrontMask !== 0 && (portalMask & activeFrontMask) !== 0;
      const isOpeningPreview =
        !isTelegraphed &&
        openingPreviewMask !== 0 &&
        (portalMask & openingPreviewMask) !== 0;

      if (isTelegraphed) {
        // Active pre-burst crimson/ember expanding shockwave + rotating rift spokes
        const cycle = (animMs % TELEGRAPH_THEME.activePulsePeriodMs) /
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
          this.drawPortalThreatPath(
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
        const pulse = this.prefersReducedMotion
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
          const previewPulse = this.prefersReducedMotion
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
            this.drawPortalThreatPath(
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

    this.telegraphHasGeometry = true;
  }

  private drawPortalThreatPath(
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

  private renderEdgeArrowsLayer(nowMs: number): void {
    const activeFrontMask = resolveTelegraphedPortalMask(
      this.latestNextBurstIndex,
      this.latestTick,
      this.latestMatchStatus,
    );
    const coords = this.latestPortalCoords;
    const portalCount = coords.length >> 1;

    if (activeFrontMask === 0 || portalCount <= 0) {
      if (this.edgeArrowsHasGeometry) {
        this.edgeArrowsGraphics.clear();
        this.edgeArrowsHasGeometry = false;
      }
      return;
    }

    const g = this.edgeArrowsGraphics;
    g.clear();
    const screenW = this.app.screen.width;
    const screenH = this.app.screen.height;
    const cam = this.getCameraState();
    const pulse = this.prefersReducedMotion
      ? 1
      : 0.72 + 0.28 * Math.sin(nowMs * 0.009);
    const size = TELEGRAPH_THEME.edgeArrowSizePx;
    let drewAny = false;

    for (let p = 0; p < portalCount; p++) {
      const px = coords[p * 2] ?? -1;
      const py = coords[p * 2 + 1] ?? -1;
      if (px < 0 || py < 0) continue;
      const portalMask = this.getPortalMask(p, px, py);
      if ((portalMask & activeFrontMask) === 0) continue;

      const arrow = computeOffscreenEdgeArrow(
        (px + 0.5) * TILE_PX,
        (py + 0.5) * TILE_PX,
        cam,
        screenW,
        screenH,
        TELEGRAPH_THEME.edgeArrowMarginX,
        TELEGRAPH_THEME.edgeArrowMarginTop,
        TELEGRAPH_THEME.edgeArrowMarginBottom,
        this.hudSafeInsets,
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

    this.edgeArrowsHasGeometry = drewAny;
  }

  private evaluateHoverPlacement(
    tx: number,
    ty: number,
    buildingId: PlaceableBuildingId,
  ): PlacementEvaluation | null {
    if (
      this.latestTiles === null ||
      this.latestBuildings === null ||
      this.latestBuildingPowerState === null
    ) {
      return null;
    }
    const effectiveCredits = Math.max(0, this.latestCredits - this.reservedCredits);
    return evaluateBuildingPlacement(
      this.latestTiles,
      this.latestBuildings,
      this.latestBuildingPowerState,
      this.mapWidth,
      this.mapHeight,
      this.mapWidth >> 1,
      this.mapHeight >> 1,
      this.latestCoreHp,
      effectiveCredits,
      this.simConfig,
      tx,
      ty,
      buildingId,
    );
  }

  private findPendingBlueprintAt(
    tx: number,
    ty: number,
  ): PendingBlueprint | null {
    for (let i = this.pendingBlueprints.length - 1; i >= 0; i--) {
      const bp = this.pendingBlueprints[i];
      if (bp !== undefined && bp.tileX === tx && bp.tileY === ty) {
        return bp;
      }
    }
    return null;
  }

  private emitTileInspection(): void {
    if (this.callbacks.onTileInspect === undefined) {
      return;
    }
    const source: TileInspectSource = this.keyboardReticleActive ? 'keyboard' : 'pointer';
    if (
      this.hoverTileX < 0 ||
      this.hoverTileY < 0 ||
      this.hoverTileX >= this.mapWidth ||
      this.hoverTileY >= this.mapHeight
    ) {
      if (this.lastEmittedInspectKey !== '') {
        this.lastEmittedInspectKey = '';
        this.callbacks.onTileInspect(null, source);
      }
      return;
    }
    const cell = this.hoverTileY * this.mapWidth + this.hoverTileX;
    const tile = this.latestTiles?.[cell] ?? TILE_OPEN;
    const bld = this.latestBuildings?.[cell] ?? BUILDING_NONE;
    const hp = this.latestBuildingHp?.[cell] ?? 0;
    const maxHp = this.latestBuildingMaxHp?.[cell] ?? 0;
    const pwr = this.latestBuildingPowerState?.[cell] ?? 0;
    const cap = this.latestBuildingCapacitor?.[cell] ?? 0;
    const hoveredBp = this.findPendingBlueprintAt(this.hoverTileX, this.hoverTileY);
    const bpKey =
      hoveredBp === null
        ? 'none'
        : `${hoveredBp.tool}:${hoveredBp.buildingId}:${hoveredBp.playerId}:${hoveredBp.plannerName}:${hoveredBp.paused ? 1 : 0}`;
    const key = `${source}|${this.hoverTileX}|${this.hoverTileY}|${tile}|${bld}|${hp}|${maxHp}|${pwr}|${cap}|${this.latestCoreHp}|${this.latestCoreMaxHp}|${bpKey}`;
    if (key === this.lastEmittedInspectKey) {
      return;
    }
    this.lastEmittedInspectKey = key;
    const inspection = inspectMapTile({
      tiles: this.latestTiles,
      buildings: this.latestBuildings,
      buildingHp: this.latestBuildingHp,
      buildingMaxHp: this.latestBuildingMaxHp,
      buildingPowerState: this.latestBuildingPowerState,
      buildingCapacitor: this.latestBuildingCapacitor,
      width: this.mapWidth,
      height: this.mapHeight,
      coreHp: this.latestCoreHp,
      coreMaxHp: this.latestCoreMaxHp,
      tileX: this.hoverTileX,
      tileY: this.hoverTileY,
      plannedBlueprint:
        hoveredBp === null
          ? null
          : {
              tool: hoveredBp.tool,
              buildingId: hoveredBp.buildingId,
              playerId: hoveredBp.playerId,
              plannerName: hoveredBp.plannerName,
              paused: hoveredBp.paused,
            },
    });
    this.callbacks.onTileInspect(inspection, source);
  }

  private emitPlacementFeedback(feedback: PlacementFeedbackState | null): void {
    const key =
      feedback === null
        ? ''
        : `${feedback.tone}|${feedback.message}|${feedback.pulseSeq}`;
    if (key === this.lastEmittedFeedbackKey) {
      return;
    }
    this.lastEmittedFeedbackKey = key;
    this.callbacks.onPlacementFeedback?.(feedback);
  }

  private drawHoveredBuildingRanges(
    g: Graphics,
    bld: number,
    cx: number,
    cy: number,
  ): void {
    if (bld === BUILDING_NONE) {
      return;
    }
    const hoveredDef = getBuildingDef(bld);
    const hoveredCenterX = hoveredDef.isPowerSource
      ? ((this.mapWidth >> 1) + 0.5) * TILE_PX
      : cx;
    const hoveredCenterY = hoveredDef.isPowerSource
      ? ((this.mapHeight >> 1) + 0.5) * TILE_PX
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

  private redrawHoverCursor(nowMs: number = performance.now()): void {
    const g = this.cursorGraphics;
    g.clear();

    const flashActive =
      this.rejectedFlashUntilMs > nowMs &&
      this.rejectedFlashTileX >= 0 &&
      this.rejectedFlashTileY >= 0;

    if (
      this.hoverTileX < 0 ||
      this.hoverTileY < 0 ||
      this.hoverTileX >= this.mapWidth ||
      this.hoverTileY >= this.mapHeight
    ) {
      if (flashActive) {
        this.drawRejectedFlash(g, nowMs);
      } else {
        this.emitPlacementFeedback(null);
      }
      this.emitTileInspection();
      return;
    }

    this.emitTileInspection();

    const cell = this.hoverTileY * this.mapWidth + this.hoverTileX;
    const bld = this.latestBuildings?.[cell] ?? BUILDING_NONE;
    const px = this.hoverTileX * TILE_PX;
    const py = this.hoverTileY * TILE_PX;
    const cx = (this.hoverTileX + 0.5) * TILE_PX;
    const cy = (this.hoverTileY + 0.5) * TILE_PX;

    let strokeColor: number;
    if (this.activeTool === 'inspect') {
      strokeColor = CURSOR_THEME.placeInspectOccupiedColor;
      this.emitPlacementFeedback(null);
      this.drawHoveredBuildingRanges(g, bld, cx, cy);
    } else if (this.activeTool === 'remove') {
      const hasPlannedBuild =
        this.findPendingBlueprintAt(this.hoverTileX, this.hoverTileY)?.tool ===
        'place';
      strokeColor =
        getBuildingDef(bld).removable || hasPlannedBuild
          ? CURSOR_THEME.removeValidColor
          : CURSOR_THEME.removeInvalidColor;
      this.emitPlacementFeedback(null);
      this.drawHoveredBuildingRanges(g, bld, cx, cy);
    } else {
      const placeDef = getBuildingDef(this.selectedBuildingId);
      const evaluation = this.evaluateHoverPlacement(
        this.hoverTileX,
        this.hoverTileY,
        this.selectedBuildingId,
      );

      const isValid = evaluation?.valid ?? true;
      const isOccupied = evaluation?.reason === 'occupied';
      const isClickRejectedOnTile =
        this.rejectedFeedbackUntilMs > nowMs &&
        this.rejectedFlashTileX === this.hoverTileX &&
        this.rejectedFlashTileY === this.hoverTileY;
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
        this.drawHoveredBuildingRanges(g, bld, cx, cy);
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
        drawHoverBuildingGhost(g, this.selectedBuildingId, px, py, ghostTint, ghostAlpha);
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
        const ins = CURSOR_THEME.invalidCrossInsetPx;
        g.moveTo(px + ins, py + ins);
        g.lineTo(px + TILE_PX - ins, py + TILE_PX - ins);
        g.moveTo(px + TILE_PX - ins, py + ins);
        g.lineTo(px + ins, py + TILE_PX - ins);
        g.stroke({
          width: 1.6,
          color: CURSOR_THEME.placeInvalidColor,
          alpha: 0.92,
        });
      }

      // 5. Emit live HUD placement feedback pill state (click-gate "Tile Occupied" so passive hover stays quiet)
      if (evaluation !== null) {
        const display = formatPlacementFeedback(evaluation, this.selectedBuildingId);
        if (
          display.tone === 'none' ||
          !shouldShowPlacementFeedback(
            evaluation.reason,
            display.tone,
            isClickRejectedOnTile,
          )
        ) {
          this.emitPlacementFeedback(null);
        } else {
          this.emitPlacementFeedback({
            tone: display.tone,
            message: display.message,
            pulseSeq: this.rejectedPulseSeq,
          });
        }
      }
    }

    g.rect(px + 0.5, py + 0.5, TILE_PX - 1, TILE_PX - 1);
    g.stroke({
      width: CURSOR_THEME.strokeWidth,
      color: strokeColor,
      alpha: CURSOR_THEME.strokeAlpha,
    });

    if (this.keyboardReticleActive) {
      const pad = 2.5;
      const arm = 4.5;
      const x0 = px - pad;
      const y0 = py - pad;
      const x1 = px + TILE_PX + pad;
      const y1 = py + TILE_PX + pad;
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
      g.stroke({
        width: 1.8,
        color: 0xf8fafc,
        alpha: 0.95,
      });
    }

    if (flashActive) {
      this.drawRejectedFlash(g, nowMs);
    }
  }

  private redrawPendingBlueprints(): void {
    const g = this.pendingBlueprintsGraphics;
    if (this.pendingBlueprints.length === 0) {
      if (this.pendingBlueprintsHasGeometry) {
        g.clear();
        this.pendingBlueprintsHasGeometry = false;
      }
      return;
    }

    g.clear();
    const pip = CURSOR_THEME.pendingCornerPipPx;
    for (let i = 0; i < this.pendingBlueprints.length; i++) {
      const bp = this.pendingBlueprints[i];
      if (bp === undefined) continue;
      if (
        bp.tileX < 0 ||
        bp.tileY < 0 ||
        bp.tileX >= this.mapWidth ||
        bp.tileY >= this.mapHeight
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
        const ins = CURSOR_THEME.invalidCrossInsetPx;
        g.rect(px + 0.75, py + 0.75, TILE_PX - 1.5, TILE_PX - 1.5);
        g.stroke({
          width: CURSOR_THEME.pendingStrokeWidth,
          color: slotColor,
          alpha: CURSOR_THEME.pendingStrokeAlpha,
        });
        g.moveTo(px + ins, py + ins);
        g.lineTo(px + TILE_PX - ins, py + TILE_PX - ins);
        g.moveTo(px + TILE_PX - ins, py + ins);
        g.lineTo(px + ins, py + TILE_PX - ins);
        g.stroke({
          width: 1.5,
          color: CURSOR_THEME.pendingRemoveColor,
          alpha: 0.94,
        });
      }
    }
    this.pendingBlueprintsHasGeometry = true;
  }

  private renderTeammateOverlayLayer(nowMs: number): void {
    if (
      this.teammateCursors.length === 0 &&
      this.placementFlashes.length === 0
    ) {
      if (this.teammateOverlayHasGeometry) {
        this.teammateOverlayGraphics.clear();
        this.teammateOverlayHasGeometry = false;
      }
      return;
    }

    const g = this.teammateOverlayGraphics;
    g.clear();
    let drewAny = false;

    // 1. ~1s colored placement pulses from confirmed live building commands (cmd.playerId)
    if (this.placementFlashes.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this.placementFlashes.length; i++) {
        const flash = this.placementFlashes[i];
        if (flash === undefined) continue;
        const env = computePlacementFlashEnvelope(
          nowMs - flash.startMs,
          this.prefersReducedMotion,
        );
        if (env === null) {
          continue;
        }
        this.placementFlashes[writeIdx++] = flash;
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
      this.placementFlashes.length = writeIdx;
    }

    // 2. Ephemeral teammate hover cursors with smooth idle-fade (0 timers / 0 SQLite)
    const arm = CURSOR_THEME.teammateCornerArmPx;
    for (let i = 0; i < this.teammateCursors.length; i++) {
      const cur = this.teammateCursors[i];
      if (cur === undefined) continue;
      if (
        cur.tileX < 0 ||
        cur.tileY < 0 ||
        cur.tileX >= this.mapWidth ||
        cur.tileY >= this.mapHeight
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
      const cell = cur.tileY * this.mapWidth + cur.tileX;
      const occupied =
        (this.latestBuildings?.[cell] ?? BUILDING_NONE) !== BUILDING_NONE;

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
        const ins = CURSOR_THEME.invalidCrossInsetPx + 0.5;
        g.moveTo(px + ins, py + ins);
        g.lineTo(px + TILE_PX - ins, py + TILE_PX - ins);
        g.moveTo(px + TILE_PX - ins, py + ins);
        g.lineTo(px + ins, py + TILE_PX - ins);
        g.stroke({
          width: 1.3,
          color: CURSOR_THEME.pendingRemoveColor,
          alpha: 0.78 * fade,
        });
      }

      const x0 = px + 0.5;
      const y0 = py + 0.5;
      const x1 = px + TILE_PX - 0.5;
      const y1 = py + TILE_PX - 0.5;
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
      g.stroke({
        width: CURSOR_THEME.teammateStrokeWidth,
        color: slotColor,
        alpha: 0.94 * fade,
      });

      g.circle(px + TILE_PX - 2, py + 2, 2.0);
      g.fill({ color: slotColor, alpha: 0.96 * fade });
      drewAny = true;
    }

    this.teammateOverlayHasGeometry = drewAny;
  }

  private drawRejectedFlash(g: Graphics, nowMs: number): void {
    const remaining = this.rejectedFlashUntilMs - nowMs;
    if (remaining <= 0) return;
    const progress =
      1 - Math.min(1, remaining / CURSOR_THEME.rejectFlashDurationMs);
    const expand = this.prefersReducedMotion
      ? 2
      : 1 + progress * CURSOR_THEME.rejectFlashExpandPx;
    const fade = Math.max(0.15, 1 - progress);
    const fx = this.rejectedFlashTileX * TILE_PX;
    const fy = this.rejectedFlashTileY * TILE_PX;

    g.rect(fx - expand, fy - expand, TILE_PX + expand * 2, TILE_PX + expand * 2);
    g.fill({ color: CURSOR_THEME.rejectFlashColor, alpha: 0.22 * fade });
    g.stroke({
      width: 2.2,
      color: CURSOR_THEME.rejectFlashColor,
      alpha: 0.95 * fade,
    });
  }

  private clampCamera(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    const margin = CAMERA_THEME.clampMarginPx;
    this.camX = Math.max(-margin, Math.min(worldW + margin, this.camX));
    this.camY = Math.max(-margin, Math.min(worldH + margin, this.camY));
  }

  private getCameraState(): CameraState {
    return {
      camX: this.camX,
      camY: this.camY,
      zoom: this.zoom,
    };
  }

  private getViewportMetrics(): ViewportMetrics {
    const rect = this.app.canvas.getBoundingClientRect();
    return {
      screenWidth: this.app.screen.width,
      screenHeight: this.app.screen.height,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
    };
  }

  private syncViewportSize(): void {
    if (!this.initialized || this.disposed) return;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const fallbackW = vv !== null && vv !== undefined ? Math.round(vv.width) : window.innerWidth;
    const fallbackH = vv !== null && vv !== undefined ? Math.round(vv.height) : window.innerHeight;
    const targetW = Math.max(1, Math.round(this.hostElement.clientWidth || fallbackW));
    const targetH = Math.max(1, Math.round(this.hostElement.clientHeight || fallbackH));
    const targetRes = Math.min(
      window.devicePixelRatio || 1,
      CAMERA_THEME.maxDevicePixelRatio,
    );
    let sizeChanged = false;
    if (
      Math.round(this.app.screen.width) !== targetW ||
      Math.round(this.app.screen.height) !== targetH ||
      this.app.renderer.resolution !== targetRes
    ) {
      sizeChanged = true;
      this.app.renderer.resize(targetW, targetH, targetRes);
      this.app.canvas.style.width = '100%';
      this.app.canvas.style.height = '100%';
    }
    if (sizeChanged && !this.userAdjustedCamera) {
      this.pendingResizeRecenter = true;
      this.fitArenaToViewport();
      return;
    }
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  private applyCameraTransform(nowMs: number = performance.now()): void {
    // PixiJS v8 `app.screen.width/height` are already logical CSS pixels (never divide by resolution).
    const transform = computeWorldContainerTransform(
      this.getCameraState(),
      this.app.screen.width,
      this.app.screen.height,
    );
    const shake = computeTraumaShakeOffset(
      this.shakeTrauma,
      nowMs,
      this.shakeEnabled && !this.prefersReducedMotion,
    );
    this.hadActiveShakeOffset = shake.dx !== 0 || shake.dy !== 0;
    this.worldContainer.scale.set(transform.scale);
    this.worldContainer.position.set(transform.x + shake.dx, transform.y + shake.dy);
  }

  private clientToTile(clientX: number, clientY: number): { tx: number; ty: number } {
    return projectClientToTile(
      clientX,
      clientY,
      this.getCameraState(),
      this.getViewportMetrics(),
      TILE_PX,
    );
  }

  private updateHoverTile(tx: number, ty: number): void {
    if (tx !== this.hoverTileX || ty !== this.hoverTileY) {
      if (
        this.rejectedFeedbackUntilMs > 0 &&
        (tx !== this.rejectedFlashTileX || ty !== this.rejectedFlashTileY)
      ) {
        this.rejectedFeedbackUntilMs = 0;
      }
      this.hoverTileX = tx;
      this.hoverTileY = ty;
      this.redrawHoverCursor();
      this.callbacks.onHoverTileChange?.(tx, ty);
    }
  }

  private refreshHoverFromLastPointer(): void {
    if (!this.initialized || !this.hasPointerInCanvas || this.suppressPointerHover) {
      return;
    }
    const { tx, ty } = this.clientToTile(
      this.lastPointerClientX,
      this.lastPointerClientY,
    );
    this.updateHoverTile(tx, ty);
  }

  private zoomAtClientPoint(
    clientX: number,
    clientY: number,
    factor: number,
  ): void {
    const next = zoomCameraAtClientPoint(
      this.getCameraState(),
      clientX,
      clientY,
      factor,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.maxZoom,
      this.getViewportMetrics(),
    );
    if (next.zoom === this.zoom) return;
    this.camX = next.camX;
    this.camY = next.camY;
    this.zoom = next.zoom;
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  private emitTileStroke(
    tool: PaintToolMode,
    toTx: number,
    toTy: number,
    isInitialClick: boolean,
  ): void {
    if (this.lastPaintTileX === -1 || this.lastPaintTileY === -1) {
      this.emitSingleTile(tool, toTx, toTy, isInitialClick);
      this.lastPaintTileX = toTx;
      this.lastPaintTileY = toTy;
      return;
    }

    // Bresenham line interpolation so rapid wall-drags never leave diagonal gaps
    let x0 = this.lastPaintTileX;
    let y0 = this.lastPaintTileY;
    const dx = Math.abs(toTx - x0);
    const dy = Math.abs(toTy - y0);
    const sx = x0 < toTx ? 1 : -1;
    const sy = y0 < toTy ? 1 : -1;
    let err = dx - dy;

    while (true) {
      this.emitSingleTile(tool, x0, y0, false);
      if (x0 === toTx && y0 === toTy) break;
      const e2 = err * 2;
      if (e2 > -dy) {
        err -= dy;
        x0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        y0 += sy;
      }
    }

    this.lastPaintTileX = toTx;
    this.lastPaintTileY = toTy;
  }

  private emitSingleTile(
    tool: PaintToolMode,
    tx: number,
    ty: number,
    isInitialClick: boolean,
  ): void {
    if (
      this.callbacks.isInputBlocked?.() === true ||
      this.callbacks.isReadOnly?.() === true
    ) {
      return;
    }
    if (tx < 0 || ty < 0 || tx >= this.mapWidth || ty >= this.mapHeight) {
      return;
    }
    if (tool === 'place') {
      const evaluation = this.evaluateHoverPlacement(tx, ty, this.selectedBuildingId);
      if (evaluation !== null && !evaluation.valid) {
        if (isInitialClick) {
          const nowMs = performance.now();
          this.rejectedFlashUntilMs = nowMs + CURSOR_THEME.rejectFlashDurationMs;
          this.rejectedFeedbackUntilMs = nowMs + CURSOR_THEME.rejectFeedbackDurationMs;
          this.rejectedFlashTileX = tx;
          this.rejectedFlashTileY = ty;
          this.rejectedPulseSeq++;
          this.redrawHoverCursor(nowMs);
          this.callbacks.onPlacementRejected?.();
        }
        return;
      }
    }
    this.callbacks.onTileAction?.(tool, tx, ty, this.selectedBuildingId);
  }

  private selectBuildingHotkey(buildingId: PlaceableBuildingId): void {
    this.setSelectedBuilding(buildingId);
    this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
  }

  private readonly onCanvasFocus = (): void => {
    if (!this.initialized || this.disposed) return;
    if (performance.now() - this.lastPointerDownMs < 150) {
      return;
    }
    this.keyboardReticleActive = true;
    this.suppressPointerHover = true;
    this.heldKeys.delete('ArrowUp');
    this.heldKeys.delete('ArrowDown');
    this.heldKeys.delete('ArrowLeft');
    this.heldKeys.delete('ArrowRight');
    if (
      this.hoverTileX < 0 ||
      this.hoverTileY < 0 ||
      this.hoverTileX >= this.mapWidth ||
      this.hoverTileY >= this.mapHeight
    ) {
      this.hoverTileX = this.mapWidth >> 1;
      this.hoverTileY = this.mapHeight >> 1;
    }
    this.redrawHoverCursor();
  };

  private readonly onCanvasBlur = (): void => {
    const wasKeyboard = this.keyboardReticleActive;
    this.keyboardReticleActive = false;
    this.suppressPointerHover = false;
    if (wasKeyboard && !this.hasPointerInCanvas && this.dragMode === 'none') {
      this.updateHoverTile(-1, -1);
    } else if (wasKeyboard) {
      this.redrawHoverCursor();
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const isInputBlocked = this.callbacks.isInputBlocked?.() === true;
    if (isInputBlocked) {
      this.heldKeys.clear();
      return;
    }
    const isReadOnly = this.callbacks.isReadOnly?.() === true;
    const canvasFocused =
      this.initialized && document.activeElement === this.app.canvas;
    const hotkeyBuilding = this.hotkeyToBuilding.get(event.code);

    const action = classifyCanvasKeyDown({
      code: event.code,
      repeat: event.repeat,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      canvasFocused,
      isEditable: isEditableElement(event.target),
      isInputBlocked,
      isReadOnly,
      hasBuildingHotkey: hotkeyBuilding !== undefined,
    });

    switch (action) {
      case 'ignore':
        return;
      case 'cancel':
        this.cancelActiveInteraction();
        return;
      case 'reticle_step': {
        event.preventDefault();
        this.heldKeys.delete('ArrowUp');
        this.heldKeys.delete('ArrowDown');
        this.heldKeys.delete('ArrowLeft');
        this.heldKeys.delete('ArrowRight');
        this.keyboardReticleActive = true;
        this.suppressPointerHover = true;
        const next = stepKeyboardReticleTile(
          this.hoverTileX,
          this.hoverTileY,
          event.code,
          this.mapWidth,
          this.mapHeight,
        );
        if (next !== null) {
          if (next.tx !== this.hoverTileX || next.ty !== this.hoverTileY) {
            this.updateHoverTile(next.tx, next.ty);
          } else {
            this.redrawHoverCursor();
          }
        }
        return;
      }
      case 'reticle_place_or_remove':
        event.preventDefault();
        this.keyboardReticleActive = true;
        this.suppressPointerHover = true;
        if (
          this.hoverTileX < 0 ||
          this.hoverTileY < 0 ||
          this.hoverTileX >= this.mapWidth ||
          this.hoverTileY >= this.mapHeight
        ) {
          this.hoverTileX = this.mapWidth >> 1;
          this.hoverTileY = this.mapHeight >> 1;
          this.redrawHoverCursor();
        }
        if (this.activeTool === 'place') {
          this.emitSingleTile(
            'place',
            this.hoverTileX,
            this.hoverTileY,
            !event.repeat,
          );
        } else if (this.activeTool === 'remove') {
          this.emitSingleTile(
            'remove',
            this.hoverTileX,
            this.hoverTileY,
            !event.repeat,
          );
        }
        return;
      case 'reticle_remove':
        event.preventDefault();
        this.keyboardReticleActive = true;
        this.suppressPointerHover = true;
        if (
          this.hoverTileX < 0 ||
          this.hoverTileY < 0 ||
          this.hoverTileX >= this.mapWidth ||
          this.hoverTileY >= this.mapHeight
        ) {
          this.hoverTileX = this.mapWidth >> 1;
          this.hoverTileY = this.mapHeight >> 1;
          this.redrawHoverCursor();
        }
        this.emitSingleTile(
          'remove',
          this.hoverTileX,
          this.hoverTileY,
          !event.repeat,
        );
        return;
      case 'toggle_pause':
        event.preventDefault();
        if (!event.repeat) {
          this.callbacks.onTogglePause?.();
        }
        return;
      case 'center_camera':
        this.centerOnCore();
        return;
      case 'select_building':
        if (hotkeyBuilding !== undefined) {
          this.selectBuildingHotkey(hotkeyBuilding);
        }
        return;
      case 'select_remove':
        this.setTool('remove');
        this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
        return;
      case 'pan_key':
        this.heldKeys.add(event.code);
        return;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.heldKeys.delete(event.code);
  };

  private readonly onWindowBlur = (): void => {
    this.heldKeys.clear();
    this.dragMode = 'none';
    this.activeDragPointerId = -1;
    this.touchPointers.clear();
    this.touchGesture = createInitialTouchGestureState();
    this.prevPinchDistance = 0;
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly onWindowResize = (): void => {
    this.syncViewportSize();
  };

  private readonly onVisualViewportResize = (): void => {
    this.syncViewportSize();
  };

  private readonly onOrientationChange = (): void => {
    this.syncViewportSize();
    if (this.orientationRefitRafId !== 0) {
      window.cancelAnimationFrame(this.orientationRefitRafId);
    }
    this.orientationRefitRafId = window.requestAnimationFrame(() => {
      this.orientationRefitRafId = 0;
      this.syncViewportSize();
    });
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;
    // Trackpad pinch gestures report ctrlKey=true with smaller deltaY values.
    const sensitivity = event.ctrlKey
      ? CAMERA_THEME.wheelSensitivityPinch
      : CAMERA_THEME.wheelSensitivityMouse;
    const clampedDelta = Math.max(
      -CAMERA_THEME.wheelDeltaClamp,
      Math.min(CAMERA_THEME.wheelDeltaClamp, event.deltaY),
    );
    const factor = Math.exp(-clampedDelta * sensitivity);
    this.zoomAtClientPoint(event.clientX, event.clientY, factor);
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    try {
      this.app.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic or already-ended pointer captures cleanly
    }
    if (this.callbacks.isInputBlocked?.() === true) {
      return;
    }
    this.lastPointerDownMs = performance.now();
    const wasKeyboardReticle = this.keyboardReticleActive;
    this.keyboardReticleActive = false;
    this.suppressPointerHover = false;
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;
    if (wasKeyboardReticle) {
      this.redrawHoverCursor();
    }

    if (event.pointerType === 'touch') {
      this.touchPointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      const readOnly = this.callbacks.isReadOnly?.() === true;
      const step = reduceTouchPointerDown(this.touchGesture, {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        tileX: tx,
        tileY: ty,
        activeTouchCount: this.touchPointers.size,
        activeTool: this.activeTool,
        readOnly,
      });
      this.touchGesture = step.state;
      if (step.effect.kind === 'enter_pinch') {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.resetPinchBaseline();
      } else if (step.state.phase === 'pending_paint') {
        this.updateHoverTile(tx, ty);
      }
      return;
    }

    if (event.button === 1 || (event.button === 0 && event.shiftKey)) {
      this.dragMode = 'pan';
      this.activeDragPointerId = event.pointerId;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      return;
    }

    const readOnly = this.callbacks.isReadOnly?.() === true;

    if (event.button === 2) {
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      if (readOnly) {
        return;
      }
      this.dragMode = 'remove';
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      this.emitTileStroke('remove', tx, ty, true);
      return;
    }

    if (event.button === 0) {
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      if (readOnly) {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.lastPaintTileX = -1;
        this.lastPaintTileY = -1;
        return;
      }
      let tool: PaintToolMode;
      if (event.altKey) {
        tool = 'remove';
      } else if (this.activeTool === 'inspect') {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.lastPaintTileX = -1;
        this.lastPaintTileY = -1;
        return;
      } else {
        tool = this.activeTool;
      }
      this.dragMode = tool;
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      this.emitTileStroke(tool, tx, ty, true);
    }
  };

  private applyCameraPanDelta(dx: number, dy: number): void {
    const next = panCameraByClientDelta(
      this.getCameraState(),
      dx,
      dy,
      this.getViewportMetrics(),
    );
    this.camX = next.camX;
    this.camY = next.camY;
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      if (!this.touchPointers.has(event.pointerId)) {
        return;
      }
      this.suppressPointerHover = false;
      this.keyboardReticleActive = false;
      this.lastPointerClientX = event.clientX;
      this.lastPointerClientY = event.clientY;
      this.hasPointerInCanvas = true;
      this.touchPointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      const step = reduceTouchPointerMove(this.touchGesture, {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        activeTouchCount: this.touchPointers.size,
      });
      this.touchGesture = step.state;
      if (step.effect.kind === 'pinch_move') {
        this.handleTwoFingerPinch();
      } else if (step.effect.kind === 'pan_delta') {
        this.applyCameraPanDelta(step.effect.dx, step.effect.dy);
      }
      return;
    }

    if (
      !shouldReleasePointerHoverSuppression(
        this.suppressPointerHover,
        this.hasPointerInCanvas,
        this.lastPointerClientX,
        this.lastPointerClientY,
        event.clientX,
        event.clientY,
      )
    ) {
      return;
    }
    const wasKeyboardReticle = this.keyboardReticleActive;
    this.suppressPointerHover = false;
    this.keyboardReticleActive = false;
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;

    const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
    if (tx !== this.hoverTileX || ty !== this.hoverTileY) {
      this.updateHoverTile(tx, ty);
    } else if (wasKeyboardReticle) {
      this.redrawHoverCursor();
    }

    if (event.pointerId !== this.activeDragPointerId) {
      return;
    }

    if (this.dragMode === 'pan') {
      const dx = event.clientX - this.lastPanClientX;
      const dy = event.clientY - this.lastPanClientY;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      this.applyCameraPanDelta(dx, dy);
      return;
    }

    if (
      (this.dragMode === 'place' || this.dragMode === 'remove') &&
      (tx !== this.lastPaintTileX || ty !== this.lastPaintTileY)
    ) {
      this.emitTileStroke(this.dragMode, tx, ty, false);
    }
  };

  private readonly onPointerUpOrCancel = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this.touchPointers.delete(event.pointerId);
      if (this.touchPointers.size < 2) {
        this.prevPinchDistance = 0;
      }
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      const step = reduceTouchPointerEnd(this.touchGesture, {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        tileX: tx,
        tileY: ty,
        activeTouchCountAfterDelete: this.touchPointers.size,
        isCancel: event.type === 'pointercancel',
        isInputBlocked: this.callbacks.isInputBlocked?.() === true,
        readOnly: this.callbacks.isReadOnly?.() === true,
      });
      this.touchGesture = step.state;
      if (step.effect.kind === 'commit_paint') {
        this.updateHoverTile(step.effect.tileX, step.effect.tileY);
        this.lastPaintTileX = -1;
        this.lastPaintTileY = -1;
        this.emitTileStroke(step.effect.tool, step.effect.tileX, step.effect.tileY, true);
      } else if (step.effect.kind === 'commit_inspect') {
        this.updateHoverTile(step.effect.tileX, step.effect.tileY);
      }
    }
    if (event.pointerId === this.activeDragPointerId) {
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
    }
    if (this.app.canvas.hasPointerCapture(event.pointerId)) {
      try {
        this.app.canvas.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore already-released pointer captures cleanly
      }
    }
  };

  private readonly onPointerLeave = (event: PointerEvent): void => {
    this.hasPointerInCanvas = false;
    if (
      shouldClearHoverOnPointerLeave(
        event.pointerType,
        this.activeTool,
        this.callbacks.isReadOnly?.() === true,
        this.dragMode !== 'none',
        this.keyboardReticleActive,
      )
    ) {
      this.updateHoverTile(-1, -1);
    }
  };

  private resetPinchBaseline(): void {
    const pts = Array.from(this.touchPointers.values());
    const a = pts[0];
    const b = pts[1];
    if (a === undefined || b === undefined) return;
    this.prevPinchDistance = Math.hypot(b.x - a.x, b.y - a.y);
    this.prevPinchMidX = (a.x + b.x) * 0.5;
    this.prevPinchMidY = (a.y + b.y) * 0.5;
  }

  private handleTwoFingerPinch(): void {
    const pts = Array.from(this.touchPointers.values());
    const a = pts[0];
    const b = pts[1];
    if (a === undefined || b === undefined) return;

    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;

    if (this.prevPinchDistance > 0 && dist > 0) {
      const panDx = midX - this.prevPinchMidX;
      const panDy = midY - this.prevPinchMidY;
      const next = panCameraByClientDelta(
        this.getCameraState(),
        panDx,
        panDy,
        this.getViewportMetrics(),
      );
      this.camX = next.camX;
      this.camY = next.camY;
      this.userAdjustedCamera = true;
      this.pendingResizeRecenter = false;
      this.clampCamera();
      const prevZoom = this.zoom;
      this.zoomAtClientPoint(midX, midY, dist / this.prevPinchDistance);
      if (this.zoom === prevZoom) {
        this.applyCameraTransform();
        this.refreshHoverFromLastPointer();
      }
    }

    this.prevPinchDistance = dist;
    this.prevPinchMidX = midX;
    this.prevPinchMidY = midY;
  }

  private bindInputListeners(): void {
    const canvas = this.app.canvas;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('resize', this.onWindowResize);
    window.addEventListener('orientationchange', this.onOrientationChange);
    window.visualViewport?.addEventListener('resize', this.onVisualViewportResize);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncViewportSize();
      });
      this.resizeObserver.observe(this.hostElement);
    }
    canvas.addEventListener('focus', this.onCanvasFocus);
    canvas.addEventListener('blur', this.onCanvasBlur);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUpOrCancel);
    canvas.addEventListener('pointercancel', this.onPointerUpOrCancel);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
  }

  private unbindInputListeners(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('orientationchange', this.onOrientationChange);
    window.visualViewport?.removeEventListener('resize', this.onVisualViewportResize);
    if (this.orientationRefitRafId !== 0) {
      window.cancelAnimationFrame(this.orientationRefitRafId);
      this.orientationRefitRafId = 0;
    }
    if (this.resizeObserver !== null) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (!this.initialized) return;
    const canvas = this.app.canvas;
    canvas.removeEventListener('focus', this.onCanvasFocus);
    canvas.removeEventListener('blur', this.onCanvasBlur);
    canvas.removeEventListener('contextmenu', this.onContextMenu);
    canvas.removeEventListener('wheel', this.onWheel);
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    canvas.removeEventListener('pointerup', this.onPointerUpOrCancel);
    canvas.removeEventListener('pointercancel', this.onPointerUpOrCancel);
    canvas.removeEventListener('pointerleave', this.onPointerLeave);
  }
}
