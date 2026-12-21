import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TAP_SLOP_PX,
  TouchPointerSession,
  computePinchStepInto,
  createTouchGestureState,
  isPrimaryPointerButton,
  reduceTouchDown,
  reduceTouchEnd,
  reduceTouchMove,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from './touchGesture.ts';
import type { PointerCaptureTargetLike } from './touchGesture.ts';

describe('touchGesture runtime primitives', () => {
  it('guards primary pointer button and safely wraps pointer capture', () => {
    expect(isPrimaryPointerButton({ button: 0, pointerType: 'mouse' })).toBe(true);
    expect(isPrimaryPointerButton({ button: 0, pointerType: 'touch' })).toBe(true);
    expect(isPrimaryPointerButton({ button: 1, pointerType: 'mouse' })).toBe(false);
    expect(isPrimaryPointerButton({ button: 2, pointerType: 'mouse' })).toBe(false);
    expect(isPrimaryPointerButton({ button: -1, pointerType: 'mouse' })).toBe(false);

    const captured = new Set<number>();
    const target: PointerCaptureTargetLike = {
      setPointerCapture(id) {
        captured.add(id);
      },
      hasPointerCapture(id) {
        return captured.has(id);
      },
      releasePointerCapture(id) {
        captured.delete(id);
      },
    };
    expect(trySetPointerCapture(target, 5)).toBe(true);
    expect(captured.has(5)).toBe(true);
    expect(tryReleasePointerCapture(target, 5)).toBe(true);
    expect(captured.has(5)).toBe(false);
    expect(tryReleasePointerCapture(target, 5)).toBe(false);

    const throwingTarget: PointerCaptureTargetLike = {
      setPointerCapture() {
        throw new Error('synthetic CDP');
      },
      releasePointerCapture() {
        throw new Error('synthetic CDP');
      },
    };
    expect(trySetPointerCapture(throwingTarget, 1)).toBe(false);
    expect(tryReleasePointerCapture(throwingTarget, 1)).toBe(false);
    expect(trySetPointerCapture(null, 1)).toBe(false);
    expect(tryReleasePointerCapture(undefined, 1)).toBe(false);
  });

  it('arbitrates 1-finger tap vs pan and suppresses drag under suppress_on_slop', () => {
    // 1) pan policy: tap within slop commits tap
    let state = createTouchGestureState();
    let step = reduceTouchDown(state, {
      pointerId: 1,
      x: 50,
      y: 60,
      activeTouchCount: 1,
      dragPolicy: 'pan',
    });
    state = step.state;
    expect(step.action).toEqual({ kind: 'none' });

    step = reduceTouchMove(state, {
      pointerId: 1,
      x: 54,
      y: 63,
      activeTouchCount: 1,
    });
    state = step.state;
    expect(step.action).toEqual({ kind: 'none' });

    step = reduceTouchEnd(state, {
      pointerId: 1,
      x: 55,
      y: 64,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isBlocked: false,
    });
    expect(step.action).toEqual({
      kind: 'tap_commit',
      startX: 50,
      startY: 60,
      endX: 55,
      endY: 64,
    });
    expect(step.state.phase).toBe('idle');

    // 2) pan policy: drag past slop emits pan_delta and never commits tap
    state = reduceTouchDown(createTouchGestureState(), {
      pointerId: 2,
      x: 100,
      y: 100,
      activeTouchCount: 1,
      dragPolicy: 'pan',
    }).state;
    step = reduceTouchMove(state, {
      pointerId: 2,
      x: 100 + DEFAULT_TAP_SLOP_PX + 5,
      y: 106,
      activeTouchCount: 1,
    });
    state = step.state;
    expect(step.action).toEqual({ kind: 'pan_delta', dx: 15, dy: 6 });

    step = reduceTouchEnd(state, {
      pointerId: 2,
      x: 115,
      y: 106,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isBlocked: false,
    });
    expect(step.action).toEqual({ kind: 'none' });

    // 3) suppress_on_slop policy: moving past slop suppresses tap without panning
    state = reduceTouchDown(createTouchGestureState(), {
      pointerId: 3,
      x: 20,
      y: 20,
      activeTouchCount: 1,
      dragPolicy: 'suppress_on_slop',
    }).state;
    step = reduceTouchMove(state, {
      pointerId: 3,
      x: 40,
      y: 20,
      activeTouchCount: 1,
    });
    state = step.state;
    expect(step.action).toEqual({ kind: 'none' });
    expect(state.movedBeyondSlop).toBe(true);

    step = reduceTouchEnd(state, {
      pointerId: 3,
      x: 20,
      y: 20,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isBlocked: false,
    });
    expect(step.action).toEqual({ kind: 'none' });
  });

  it('tracks 2-finger pinch scale + midpoint pan with zero zombie pointers after lostpointercapture', () => {
    const out = { panDx: 0, panDy: 0, scaleFactor: 1, midX: 0, midY: 0, distance: 0 };
    expect(computePinchStepInto(0, 0, 200, 0, 100, 50, 0, out)).toBe(true);
    expect(out.scaleFactor).toBeCloseTo(2, 5);
    expect(out.panDx).toBeCloseTo(50, 5);
    expect(out.panDy).toBeCloseTo(0, 5);

    const session = new TouchPointerSession();
    expect(session.onPointerDown(10, 100, 100, 'suppress_on_slop')).toEqual({ kind: 'none' });
    expect(session.onPointerDown(11, 200, 100, 'suppress_on_slop')).toEqual({
      kind: 'enter_pinch',
    });
    expect(session.activeCount).toBe(2);
    expect(session.gestureState.hadMultiTouch).toBe(true);

    const moved = session.onPointerMove(11, 300, 120);
    expect(moved.action).toEqual({ kind: 'pinch_move' });
    expect(moved.pinch).not.toBeNull();
    expect(moved.pinch?.scaleFactor).toBeCloseTo(Math.hypot(200, 20) / 100, 4);
    expect(moved.pinch?.panDx).toBeCloseTo(50, 5);
    expect(moved.pinch?.panDy).toBeCloseTo(10, 5);

    // Evict pointer 11 via lostpointercapture: hadMultiTouch stays latched until pointer 10 lifts
    expect(session.onLostPointerCapture(11)).toEqual({ kind: 'none' });
    expect(session.activeCount).toBe(1);
    expect(session.gestureState.hadMultiTouch).toBe(true);

    // Lifting pointer 10 must NOT commit a tap because pinch occurred
    expect(session.onPointerEnd(10, 100, 100)).toEqual({ kind: 'none' });
    expect(session.activeCount).toBe(0);
    expect(session.gestureState.phase).toBe('idle');
    expect(session.gestureState.hadMultiTouch).toBe(false);

    // Fresh single-finger tap recovers cleanly (no zombie touch IDs!)
    expect(session.onPointerDown(12, 80, 90, 'suppress_on_slop')).toEqual({ kind: 'none' });
    // Trailing/untracked pointerend from an evicted or HUD pointer must NOT corrupt active 1-finger tap
    expect(session.onPointerEnd(11, 300, 120, { isCancel: true })).toEqual({ kind: 'none' });
    expect(session.onPointerEnd(999, 0, 0)).toEqual({ kind: 'none' });
    expect(session.activeCount).toBe(1);
    expect(session.gestureState.phase).toBe('pending_tap');
    expect(session.gestureState.hadMultiTouch).toBe(false);
    expect(session.onPointerEnd(12, 82, 91)).toEqual({
      kind: 'tap_commit',
      startX: 80,
      startY: 90,
      endX: 82,
      endY: 91,
    });
  });

  it('releases captured pointers on reset()', () => {
    const released: number[] = [];
    const target: PointerCaptureTargetLike = {
      hasPointerCapture: () => true,
      releasePointerCapture: (id) => {
        released.push(id);
      },
    };
    const session = new TouchPointerSession();
    session.onPointerDown(4, 10, 10, 'pan');
    session.onPointerDown(5, 30, 10, 'pan');
    session.reset(target);
    expect(session.activeCount).toBe(0);
    expect(session.gestureState.phase).toBe('idle');
    expect(released).toEqual([4, 5]);
  });
});
