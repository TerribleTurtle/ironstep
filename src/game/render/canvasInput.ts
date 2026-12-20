import type { PlacementRejectReason } from '../sim/placement.ts';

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

export interface PlacementFeedbackState {
  readonly tone: 'warn' | 'error';
  readonly message: string;
  readonly pulseSeq: number;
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

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
    return true;
  }
  return target.isContentEditable;
}
