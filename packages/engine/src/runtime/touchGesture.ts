export const DEFAULT_TAP_SLOP_PX = 10 as const;

export interface PointerCaptureTargetLike {
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
  hasPointerCapture?(pointerId: number): boolean;
}

export interface PointerButtonEventLike {
  readonly button: number;
  readonly pointerType?: string;
}

/**
 * Guard that accepts primary mouse button (`0`), touch contact (`0`), and pen contact (`0`),
 * rejecting secondary/auxiliary mouse buttons (`1`, `2`, etc.) or non-button hover moves (`-1`).
 */
export function isPrimaryPointerButton(event: PointerButtonEventLike): boolean {
  return event.button === 0;
}

/** Safely request pointer capture without throwing on detached or synthetic CDP targets. */
export function trySetPointerCapture(
  target: PointerCaptureTargetLike | null | undefined,
  pointerId: number,
): boolean {
  if (target === null || target === undefined || typeof target.setPointerCapture !== 'function') {
    return false;
  }
  try {
    target.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

/** Safely release pointer capture when currently held without throwing on synthetic targets. */
export function tryReleasePointerCapture(
  target: PointerCaptureTargetLike | null | undefined,
  pointerId: number,
): boolean {
  if (
    target === null ||
    target === undefined ||
    typeof target.releasePointerCapture !== 'function'
  ) {
    return false;
  }
  try {
    if (
      typeof target.hasPointerCapture === 'function' &&
      !target.hasPointerCapture(pointerId)
    ) {
      return false;
    }
    target.releasePointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

export type SingleFingerDragPolicy = 'pan' | 'suppress_on_slop';

export type TouchGesturePhase = 'idle' | 'pending_tap' | 'pan' | 'multi_touch';

export interface TouchGestureState {
  readonly phase: TouchGesturePhase;
  readonly primaryPointerId: number;
  readonly dragPolicy: SingleFingerDragPolicy;
  readonly startX: number;
  readonly startY: number;
  readonly lastX: number;
  readonly lastY: number;
  readonly movedBeyondSlop: boolean;
  readonly hadMultiTouch: boolean;
}

export type TouchGestureAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'enter_pinch' }
  | { readonly kind: 'pinch_move' }
  | { readonly kind: 'pan_delta'; readonly dx: number; readonly dy: number }
  | {
      readonly kind: 'tap_commit';
      readonly startX: number;
      readonly startY: number;
      readonly endX: number;
      readonly endY: number;
    };

export interface TouchDownInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly activeTouchCount: number;
  readonly dragPolicy: SingleFingerDragPolicy;
}

export interface TouchMoveInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly activeTouchCount: number;
  readonly slopPx?: number;
}

export interface TouchEndInput {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly activeTouchCountAfterDelete: number;
  readonly isCancel: boolean;
  readonly isBlocked: boolean;
  readonly slopPx?: number;
}

export interface PinchStepResult {
  readonly panDx: number;
  readonly panDy: number;
  readonly scaleFactor: number;
  readonly midX: number;
  readonly midY: number;
  readonly distance: number;
}

export interface MutablePinchDelta {
  panDx: number;
  panDy: number;
  scaleFactor: number;
  midX: number;
  midY: number;
  distance: number;
}

export function createTouchGestureState(): TouchGestureState {
  return {
    phase: 'idle',
    primaryPointerId: -1,
    dragPolicy: 'pan',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    movedBeyondSlop: false,
    hadMultiTouch: false,
  };
}

/**
 * Pure 1-finger tap-slop vs. drag and 2-finger pinch arbitration reducer.
 * Latches `hadMultiTouch` until `activeTouchCount === 0` so lifting one finger
 * out of a pinch never triggers an accidental tap commit.
 */
export function reduceTouchDown(
  state: TouchGestureState,
  input: TouchDownInput,
): { readonly state: TouchGestureState; readonly action: TouchGestureAction } {
  if (input.activeTouchCount >= 2 || state.hadMultiTouch) {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
      },
      action: input.activeTouchCount === 2 ? { kind: 'enter_pinch' } : { kind: 'none' },
    };
  }
  if (state.phase !== 'idle') {
    return { state, action: { kind: 'none' } };
  }
  return {
    state: {
      phase: 'pending_tap',
      primaryPointerId: input.pointerId,
      dragPolicy: input.dragPolicy,
      startX: input.x,
      startY: input.y,
      lastX: input.x,
      lastY: input.y,
      movedBeyondSlop: false,
      hadMultiTouch: false,
    },
    action: { kind: 'none' },
  };
}

export function reduceTouchMove(
  state: TouchGestureState,
  input: TouchMoveInput,
): { readonly state: TouchGestureState; readonly action: TouchGestureAction } {
  if (input.activeTouchCount >= 2 || state.phase === 'multi_touch') {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
      },
      action: input.activeTouchCount === 2 ? { kind: 'pinch_move' } : { kind: 'none' },
    };
  }
  if (input.pointerId !== state.primaryPointerId) {
    return { state, action: { kind: 'none' } };
  }

  const slop = input.slopPx ?? DEFAULT_TAP_SLOP_PX;
  const distFromStart = Math.hypot(input.x - state.startX, input.y - state.startY);
  const exceededSlop = state.movedBeyondSlop || distFromStart >= slop;

  if (state.phase === 'pending_tap') {
    if (state.dragPolicy === 'suppress_on_slop') {
      return {
        state: {
          ...state,
          lastX: input.x,
          lastY: input.y,
          movedBeyondSlop: exceededSlop,
        },
        action: { kind: 'none' },
      };
    }

    if (!exceededSlop) {
      return { state, action: { kind: 'none' } };
    }

    const dx = input.x - state.lastX;
    const dy = input.y - state.lastY;
    return {
      state: {
        ...state,
        phase: 'pan',
        lastX: input.x,
        lastY: input.y,
        movedBeyondSlop: true,
      },
      action: { kind: 'pan_delta', dx, dy },
    };
  }

  if (state.phase === 'pan') {
    const dx = input.x - state.lastX;
    const dy = input.y - state.lastY;
    return {
      state: {
        ...state,
        lastX: input.x,
        lastY: input.y,
      },
      action: { kind: 'pan_delta', dx, dy },
    };
  }

  return { state, action: { kind: 'none' } };
}

export function reduceTouchEnd(
  state: TouchGestureState,
  input: TouchEndInput,
): { readonly state: TouchGestureState; readonly action: TouchGestureAction } {
  if (input.activeTouchCountAfterDelete > 0) {
    return {
      state: {
        ...state,
        phase: 'multi_touch',
        hadMultiTouch: true,
        movedBeyondSlop: true,
      },
      action: { kind: 'none' },
    };
  }

  const idle = createTouchGestureState();
  if (
    input.isCancel ||
    input.isBlocked ||
    state.hadMultiTouch ||
    input.pointerId !== state.primaryPointerId
  ) {
    return { state: idle, action: { kind: 'none' } };
  }

  const slop = input.slopPx ?? DEFAULT_TAP_SLOP_PX;
  const finalDist = Math.hypot(input.x - state.startX, input.y - state.startY);
  const withinSlop = !state.movedBeyondSlop && finalDist < slop;
  if (!withinSlop || state.phase !== 'pending_tap') {
    return { state: idle, action: { kind: 'none' } };
  }

  return {
    state: idle,
    action: {
      kind: 'tap_commit',
      startX: state.startX,
      startY: state.startY,
      endX: input.x,
      endY: input.y,
    },
  };
}

/**
 * Compute zero-allocation 2-finger pinch scale factor and midpoint pan delta into `out`.
 * Returns `true` when `prevDistance > 0` and `distance > 0` produced a valid step.
 */
export function computePinchStepInto(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  prevDistance: number,
  prevMidX: number,
  prevMidY: number,
  out: MutablePinchDelta,
): boolean {
  const distance = Math.hypot(bx - ax, by - ay);
  const midX = (ax + bx) * 0.5;
  const midY = (ay + by) * 0.5;
  out.midX = midX;
  out.midY = midY;
  out.distance = distance;

  if (prevDistance > 0 && distance > 0) {
    out.panDx = midX - prevMidX;
    out.panDy = midY - prevMidY;
    out.scaleFactor = distance / prevDistance;
    return true;
  }

  out.panDx = 0;
  out.panDy = 0;
  out.scaleFactor = 1;
  return false;
}

export interface TouchPointerEndOptions {
  readonly isCancel?: boolean;
  readonly isBlocked?: boolean;
  readonly slopPx?: number;
}

export interface TouchPointerMoveResult {
  readonly action: TouchGestureAction;
  readonly pinch: PinchStepResult | null;
}

const MAX_TRACKED_TOUCH_POINTERS = 16 as const;

/**
 * `lostpointercapture`-safe multi-touch pointer tracker with zero per-move container
 * allocations for 2-finger pinch-zoom + midpoint pan and 1-finger tap/pan arbitration.
 */
export class TouchPointerSession {
  private readonly pointerIds = new Int32Array(MAX_TRACKED_TOUCH_POINTERS);
  private readonly pointerX = new Float64Array(MAX_TRACKED_TOUCH_POINTERS);
  private readonly pointerY = new Float64Array(MAX_TRACKED_TOUCH_POINTERS);
  private count = 0;

  private gesture: TouchGestureState = createTouchGestureState();
  private prevPinchDistance = 0;
  private prevPinchMidX = 0;
  private prevPinchMidY = 0;
  private readonly pinchScratch: MutablePinchDelta = {
    panDx: 0,
    panDy: 0,
    scaleFactor: 1,
    midX: 0,
    midY: 0,
    distance: 0,
  };

  public get activeCount(): number {
    return this.count;
  }

  public get gestureState(): TouchGestureState {
    return this.gesture;
  }

  public hasPointer(pointerId: number): boolean {
    return this.findSlot(pointerId) !== -1;
  }

  public onPointerDown(
    pointerId: number,
    x: number,
    y: number,
    dragPolicy: SingleFingerDragPolicy,
  ): TouchGestureAction {
    this.upsertPointer(pointerId, x, y);
    const step = reduceTouchDown(this.gesture, {
      pointerId,
      x,
      y,
      activeTouchCount: this.count,
      dragPolicy,
    });
    this.gesture = step.state;
    if (step.action.kind === 'enter_pinch') {
      this.syncPinchBaseline();
    }
    return step.action;
  }

  public onPointerMove(
    pointerId: number,
    x: number,
    y: number,
    slopPx?: number,
  ): TouchPointerMoveResult {
    const slot = this.findSlot(pointerId);
    if (slot === -1) {
      return { action: { kind: 'none' }, pinch: null };
    }
    this.pointerX[slot] = x;
    this.pointerY[slot] = y;

    const step = reduceTouchMove(this.gesture, {
      pointerId,
      x,
      y,
      activeTouchCount: this.count,
      ...(slopPx !== undefined ? { slopPx } : {}),
    });
    this.gesture = step.state;

    if (step.action.kind === 'pinch_move' && this.count >= 2) {
      const ax = this.pointerX[0] ?? 0;
      const ay = this.pointerY[0] ?? 0;
      const bx = this.pointerX[1] ?? 0;
      const by = this.pointerY[1] ?? 0;
      const valid = computePinchStepInto(
        ax,
        ay,
        bx,
        by,
        this.prevPinchDistance,
        this.prevPinchMidX,
        this.prevPinchMidY,
        this.pinchScratch,
      );
      this.prevPinchDistance = this.pinchScratch.distance;
      this.prevPinchMidX = this.pinchScratch.midX;
      this.prevPinchMidY = this.pinchScratch.midY;
      return {
        action: step.action,
        pinch: valid ? this.pinchScratch : null,
      };
    }

    return { action: step.action, pinch: null };
  }

  public onPointerEnd(
    pointerId: number,
    x: number,
    y: number,
    options: TouchPointerEndOptions = {},
  ): TouchGestureAction {
    const removed = this.removePointer(pointerId);
    if (!removed && this.count === 0 && this.gesture.phase === 'idle') {
      return { kind: 'none' };
    }
    if (this.count < 2) {
      this.prevPinchDistance = 0;
    } else {
      this.syncPinchBaseline();
    }
    const step = reduceTouchEnd(this.gesture, {
      pointerId,
      x,
      y,
      activeTouchCountAfterDelete: this.count,
      isCancel: options.isCancel ?? false,
      isBlocked: options.isBlocked ?? false,
      ...(options.slopPx !== undefined ? { slopPx: options.slopPx } : {}),
    });
    this.gesture = step.state;
    return step.action;
  }

  /**
   * Handle `lostpointercapture` without leaving zombie touch IDs latched.
   * Treated as a non-committing cancellation for the evicted pointer.
   */
  public onLostPointerCapture(pointerId: number): TouchGestureAction {
    const slot = this.findSlot(pointerId);
    if (slot === -1) {
      return { kind: 'none' };
    }
    const x = this.pointerX[slot] ?? 0;
    const y = this.pointerY[slot] ?? 0;
    return this.onPointerEnd(pointerId, x, y, { isCancel: true });
  }

  /** Clear all tracked touch pointers and release any active captures on `captureTarget`. */
  public reset(captureTarget?: PointerCaptureTargetLike | null): void {
    if (captureTarget !== undefined && captureTarget !== null) {
      for (let i = 0; i < this.count; i++) {
        const id = this.pointerIds[i];
        if (id !== undefined) {
          tryReleasePointerCapture(captureTarget, id);
        }
      }
    }
    this.count = 0;
    this.gesture = createTouchGestureState();
    this.prevPinchDistance = 0;
    this.prevPinchMidX = 0;
    this.prevPinchMidY = 0;
  }

  private findSlot(pointerId: number): number {
    for (let i = 0; i < this.count; i++) {
      if (this.pointerIds[i] === pointerId) {
        return i;
      }
    }
    return -1;
  }

  private upsertPointer(pointerId: number, x: number, y: number): void {
    const existing = this.findSlot(pointerId);
    if (existing !== -1) {
      this.pointerX[existing] = x;
      this.pointerY[existing] = y;
      return;
    }
    if (this.count >= MAX_TRACKED_TOUCH_POINTERS) {
      return;
    }
    const idx = this.count;
    this.pointerIds[idx] = pointerId;
    this.pointerX[idx] = x;
    this.pointerY[idx] = y;
    this.count = idx + 1;
  }

  private removePointer(pointerId: number): boolean {
    const slot = this.findSlot(pointerId);
    if (slot === -1) {
      return false;
    }
    for (let i = slot; i < this.count - 1; i++) {
      this.pointerIds[i] = this.pointerIds[i + 1] ?? 0;
      this.pointerX[i] = this.pointerX[i + 1] ?? 0;
      this.pointerY[i] = this.pointerY[i + 1] ?? 0;
    }
    this.count = Math.max(0, this.count - 1);
    return true;
  }

  private syncPinchBaseline(): void {
    if (this.count < 2) {
      this.prevPinchDistance = 0;
      return;
    }
    const ax = this.pointerX[0] ?? 0;
    const ay = this.pointerY[0] ?? 0;
    const bx = this.pointerX[1] ?? 0;
    const by = this.pointerY[1] ?? 0;
    this.prevPinchDistance = Math.hypot(bx - ax, by - ay);
    this.prevPinchMidX = (ax + bx) * 0.5;
    this.prevPinchMidY = (ay + by) * 0.5;
  }
}
