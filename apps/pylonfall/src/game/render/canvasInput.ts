import {
  DEFAULT_TAP_SLOP_PX,
  createTouchGestureState,
  reduceTouchDown,
  reduceTouchEnd,
  reduceTouchMove,
} from '@terribleturtles/ironstep/runtime';
import type {
  SingleFingerDragPolicy,
  TouchGesturePhase as RuntimeTouchGesturePhase,
  TouchGestureState as RuntimeTouchGestureState,
} from '@terribleturtles/ironstep/runtime';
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
  if (input.isInputBlocked || input.isEditable) {
    return 'ignore';
  }
  if (input.code === 'Escape' && !input.repeat) {
    return 'cancel';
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

export const TOUCH_TAP_SLOP_PX = DEFAULT_TAP_SLOP_PX;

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

function toRuntimeTouchPhase(phase: TouchGesturePhase): RuntimeTouchGesturePhase {
  switch (phase) {
    case 'idle':
      return 'idle';
    case 'pending_paint':
    case 'pending_inspect':
      return 'pending_tap';
    case 'inspect_pan':
      return 'pan';
    case 'multi_touch':
      return 'multi_touch';
  }
}

function fromRuntimeTouchPhase(
  phase: RuntimeTouchGesturePhase,
  tool: CanvasToolMode,
): TouchGesturePhase {
  switch (phase) {
    case 'idle':
      return 'idle';
    case 'pending_tap':
      return tool === 'inspect' ? 'pending_inspect' : 'pending_paint';
    case 'pan':
      return 'inspect_pan';
    case 'multi_touch':
      return 'multi_touch';
  }
}

function toRuntimeTouchState(state: TouchGestureState): RuntimeTouchGestureState {
  const dragPolicy: SingleFingerDragPolicy =
    state.tool === 'inspect' ? 'pan' : 'suppress_on_slop';
  return {
    phase: toRuntimeTouchPhase(state.phase),
    primaryPointerId: state.primaryPointerId,
    dragPolicy,
    startX: state.startX,
    startY: state.startY,
    lastX: state.lastX,
    lastY: state.lastY,
    movedBeyondSlop: state.movedBeyondSlop,
    hadMultiTouch: state.hadMultiTouch,
  };
}

function fromRuntimeTouchState(
  runtimeState: RuntimeTouchGestureState,
  tool: CanvasToolMode,
  startTileX: number,
  startTileY: number,
): TouchGestureState {
  if (runtimeState.phase === 'idle') {
    return createInitialTouchGestureState();
  }
  return {
    phase: fromRuntimeTouchPhase(runtimeState.phase, tool),
    primaryPointerId: runtimeState.primaryPointerId,
    tool,
    startX: runtimeState.startX,
    startY: runtimeState.startY,
    lastX: runtimeState.lastX,
    lastY: runtimeState.lastY,
    startTileX,
    startTileY,
    movedBeyondSlop: runtimeState.movedBeyondSlop,
    hadMultiTouch: runtimeState.hadMultiTouch,
  };
}

export function createInitialTouchGestureState(): TouchGestureState {
  const base = createTouchGestureState();
  return {
    phase: 'idle',
    primaryPointerId: base.primaryPointerId,
    tool: 'inspect',
    startX: base.startX,
    startY: base.startY,
    lastX: base.lastX,
    lastY: base.lastY,
    startTileX: -1,
    startTileY: -1,
    movedBeyondSlop: base.movedBeyondSlop,
    hadMultiTouch: base.hadMultiTouch,
  };
}

/**
 * Pure touch gesture reducer delegating tap-slop & multi-touch arbitration to
 * `@terribleturtles/ironstep/runtime` while preserving Pylon Fall tool & tile projection.
 */
export function reduceTouchPointerDown(
  state: TouchGestureState,
  input: TouchPointerDownInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  const effectiveTool: CanvasToolMode =
    state.phase === 'idle' && input.activeTouchCount < 2 && !state.hadMultiTouch
      ? input.readOnly || input.activeTool === 'inspect'
        ? 'inspect'
        : input.activeTool
      : state.tool;
  const startTileX =
    state.phase === 'idle' && input.activeTouchCount < 2 && !state.hadMultiTouch
      ? input.tileX
      : state.startTileX;
  const startTileY =
    state.phase === 'idle' && input.activeTouchCount < 2 && !state.hadMultiTouch
      ? input.tileY
      : state.startTileY;

  const step = reduceTouchDown(toRuntimeTouchState(state), {
    pointerId: input.pointerId,
    x: input.x,
    y: input.y,
    activeTouchCount: input.activeTouchCount,
    dragPolicy: effectiveTool === 'inspect' ? 'pan' : 'suppress_on_slop',
  });

  const nextState = fromRuntimeTouchState(step.state, effectiveTool, startTileX, startTileY);
  if (step.action.kind === 'enter_pinch') {
    return { state: nextState, effect: { kind: 'enter_pinch' } };
  }
  return { state: nextState, effect: { kind: 'none' } };
}

export function reduceTouchPointerMove(
  state: TouchGestureState,
  input: TouchPointerMoveInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  const step = reduceTouchMove(toRuntimeTouchState(state), {
    pointerId: input.pointerId,
    x: input.x,
    y: input.y,
    activeTouchCount: input.activeTouchCount,
    ...(input.slopPx !== undefined ? { slopPx: input.slopPx } : {}),
  });
  const nextState = fromRuntimeTouchState(
    step.state,
    state.tool,
    state.startTileX,
    state.startTileY,
  );
  if (step.action.kind === 'pinch_move') {
    return { state: nextState, effect: { kind: 'pinch_move' } };
  }
  if (step.action.kind === 'pan_delta') {
    return {
      state: nextState,
      effect: { kind: 'pan_delta', dx: step.action.dx, dy: step.action.dy },
    };
  }
  return { state: nextState, effect: { kind: 'none' } };
}

export function reduceTouchPointerEnd(
  state: TouchGestureState,
  input: TouchPointerEndInput,
): { readonly state: TouchGestureState; readonly effect: TouchGestureEffect } {
  const step = reduceTouchEnd(toRuntimeTouchState(state), {
    pointerId: input.pointerId,
    x: input.x,
    y: input.y,
    activeTouchCountAfterDelete: input.activeTouchCountAfterDelete,
    isCancel: input.isCancel,
    isBlocked: input.isInputBlocked,
    ...(input.slopPx !== undefined ? { slopPx: input.slopPx } : {}),
  });
  const nextState = fromRuntimeTouchState(
    step.state,
    state.tool,
    state.startTileX,
    state.startTileY,
  );

  if (step.action.kind !== 'tap_commit') {
    return { state: nextState, effect: { kind: 'none' } };
  }

  if (
    state.phase === 'pending_paint' &&
    !input.readOnly &&
    (state.tool === 'place' || state.tool === 'remove')
  ) {
    return {
      state: nextState,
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
      state: nextState,
      effect: {
        kind: 'commit_inspect',
        tileX: input.tileX,
        tileY: input.tileY,
      },
    };
  }

  return { state: nextState, effect: { kind: 'none' } };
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
