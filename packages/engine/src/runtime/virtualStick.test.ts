import { describe, expect, it } from 'vitest';
import {
  CARDINAL_BIT_DOWN,
  CARDINAL_BIT_LEFT,
  CARDINAL_BIT_RIGHT,
  CARDINAL_BIT_UP,
  DEFAULT_STICK_DEADZONE_PX,
  DEFAULT_STICK_MAX_RADIUS_PX,
  beginVirtualStick,
  combineHeldMasks,
  createVirtualStickState,
  endVirtualStick,
  quantizeStickVector,
  updateVirtualStick,
} from './virtualStick.ts';

describe('virtualStick runtime primitives', () => {
  it('quantizes 8-way sectors and respects deadzone', () => {
    expect(quantizeStickVector(0, 0)).toEqual({ sector8: -1, mask4: 0 });
    expect(quantizeStickVector(DEFAULT_STICK_DEADZONE_PX - 1, 0)).toEqual({
      sector8: -1,
      mask4: 0,
    });
    expect(quantizeStickVector(20, 0)).toEqual({
      sector8: 0,
      mask4: CARDINAL_BIT_RIGHT,
    });
    expect(quantizeStickVector(20, 20)).toEqual({
      sector8: 1,
      mask4: CARDINAL_BIT_RIGHT | CARDINAL_BIT_DOWN,
    });
    expect(quantizeStickVector(0, 20)).toEqual({
      sector8: 2,
      mask4: CARDINAL_BIT_DOWN,
    });
    expect(quantizeStickVector(-20, 20)).toEqual({
      sector8: 3,
      mask4: CARDINAL_BIT_LEFT | CARDINAL_BIT_DOWN,
    });
    expect(quantizeStickVector(-20, 0)).toEqual({
      sector8: 4,
      mask4: CARDINAL_BIT_LEFT,
    });
    expect(quantizeStickVector(-20, -20)).toEqual({
      sector8: 5,
      mask4: CARDINAL_BIT_LEFT | CARDINAL_BIT_UP,
    });
    expect(quantizeStickVector(0, -20)).toEqual({
      sector8: 6,
      mask4: CARDINAL_BIT_UP,
    });
    expect(quantizeStickVector(20, -20)).toEqual({
      sector8: 7,
      mask4: CARDINAL_BIT_RIGHT | CARDINAL_BIT_UP,
    });
    expect(quantizeStickVector(Number.NaN, 15)).toEqual({
      sector8: -1,
      mask4: 0,
    });
  });

  it('anchors floating origin at touch-down and leashes origin beyond maxRadiusPx within bounds', () => {
    const bounds = { minX: 40, minY: 40, maxX: 200, maxY: 200 };
    let state = createVirtualStickState();
    state = beginVirtualStick(state, 7, 100, 120, { mode: 'floating' }, bounds);
    expect(state.active).toBe(true);
    expect(state.pointerId).toBe(7);
    expect(state.originX).toBe(100);
    expect(state.originY).toBe(120);
    expect(state.mask4).toBe(0);

    // Second pointer ignored while active
    const ignored = beginVirtualStick(state, 8, 150, 150, { mode: 'floating' }, bounds);
    expect(ignored).toBe(state);

    // Move inside deadzone stays neutral
    state = updateVirtualStick(state, 7, 105, 120, { mode: 'floating' }, bounds);
    expect(state.mask4).toBe(0);
    expect(state.normX).toBe(0);
    expect(state.magnitude).toBe(0);

    // Move beyond maxRadiusPx (36px) pulls origin via leash-follow
    state = updateVirtualStick(state, 7, 180, 120, { mode: 'floating' }, bounds);
    expect(state.originX).toBeCloseTo(180 - DEFAULT_STICK_MAX_RADIUS_PX, 5);
    expect(state.originY).toBeCloseTo(120, 5);
    expect(state.knobX).toBeCloseTo(DEFAULT_STICK_MAX_RADIUS_PX, 5);
    expect(state.knobY).toBeCloseTo(0, 5);
    expect(state.normX).toBeCloseTo(1, 5);
    expect(state.magnitude).toBeCloseTo(1, 5);
    expect(state.mask4).toBe(CARDINAL_BIT_RIGHT);

    // Leash origin clamps to bounds.maxX = 200
    state = updateVirtualStick(state, 7, 280, 120, { mode: 'floating' }, bounds);
    expect(state.originX).toBe(200);
    expect(state.knobX).toBeCloseTo(DEFAULT_STICK_MAX_RADIUS_PX, 5);

    // Wrong pointerId end is ignored; matching pointerId resets cleanly
    expect(endVirtualStick(state, 999)).toBe(state);
    state = endVirtualStick(state, 7, { x: 80, y: 80 });
    expect(state.active).toBe(false);
    expect(state.pointerId).toBeNull();
    expect(state.originX).toBe(80);
    expect(state.originY).toBe(80);
    expect(state.knobX).toBe(0);
    expect(state.mask4).toBe(0);
  });

  it('supports fixed mode without leash movement and immediate deflection on touch-down', () => {
    let state = createVirtualStickState(100, 100);
    state = beginVirtualStick(state, 3, 100, 160, { mode: 'fixed' });
    expect(state.originX).toBe(100);
    expect(state.originY).toBe(100);
    expect(state.knobY).toBeCloseTo(DEFAULT_STICK_MAX_RADIUS_PX, 5);
    expect(state.normY).toBeCloseTo(1, 5);
    expect(state.mask4).toBe(CARDINAL_BIT_DOWN);

    state = updateVirtualStick(state, 3, 100, 220, { mode: 'fixed' });
    expect(state.originY).toBe(100);
    expect(state.knobY).toBeCloseTo(DEFAULT_STICK_MAX_RADIUS_PX, 5);
  });

  it('combines held masks in priority order and strips out-of-mask bits', () => {
    expect(combineHeldMasks([0, 0, 0])).toBe(0);
    expect(combineHeldMasks([CARDINAL_BIT_UP, CARDINAL_BIT_DOWN, CARDINAL_BIT_LEFT])).toBe(
      CARDINAL_BIT_UP,
    );
    expect(combineHeldMasks([0, CARDINAL_BIT_RIGHT, CARDINAL_BIT_LEFT])).toBe(
      CARDINAL_BIT_RIGHT,
    );
    expect(combineHeldMasks([0xf0, 0, CARDINAL_BIT_DOWN], 0x0f)).toBe(CARDINAL_BIT_DOWN);
  });
});
