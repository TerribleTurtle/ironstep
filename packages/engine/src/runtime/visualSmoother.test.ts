import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VISUAL_SMOOTH_CAPACITY,
  DEFAULT_VISUAL_SMOOTH_EPSILON,
  DEFAULT_VISUAL_SMOOTH_HALF_LIFE_MS,
  DEFAULT_VISUAL_SMOOTH_MAX_SNAP,
  VisualErrorSmoother,
} from './visualSmoother.ts';

describe('VisualErrorSmoother', () => {
  it('validates options and initializes zero offsets', () => {
    const smoother = new VisualErrorSmoother();
    expect(smoother.getCapacity()).toBe(DEFAULT_VISUAL_SMOOTH_CAPACITY);
    expect(smoother.getActiveCount()).toBe(0);
    expect(smoother.getOffsetX(0)).toBe(0);
    expect(smoother.getOffsetY(0)).toBe(0);

    expect(DEFAULT_VISUAL_SMOOTH_CAPACITY).toBe(256);
    expect(DEFAULT_VISUAL_SMOOTH_HALF_LIFE_MS).toBe(50);
    expect(DEFAULT_VISUAL_SMOOTH_MAX_SNAP).toBe(128);
    expect(DEFAULT_VISUAL_SMOOTH_EPSILON).toBe(0.25);

    expect(() => new VisualErrorSmoother({ capacity: 0 })).toThrow(
      /VisualErrorSmoother capacity must be an integer >= 1/,
    );
    expect(() => new VisualErrorSmoother({ capacity: 1.5 })).toThrow(
      /VisualErrorSmoother capacity must be an integer >= 1/,
    );
    expect(() => new VisualErrorSmoother({ halfLifeMs: 0 })).toThrow(
      /VisualErrorSmoother halfLifeMs must be a finite number > 0/,
    );
    expect(() => new VisualErrorSmoother({ halfLifeMs: Number.NaN })).toThrow(
      /VisualErrorSmoother halfLifeMs must be a finite number > 0/,
    );
    expect(() => new VisualErrorSmoother({ maxSnapDistance: -1 })).toThrow(
      /VisualErrorSmoother maxSnapDistance must be a finite number > 0/,
    );
    expect(() => new VisualErrorSmoother({ maxSnapDistance: Number.POSITIVE_INFINITY })).toThrow(
      /VisualErrorSmoother maxSnapDistance must be a finite number > 0/,
    );
    expect(() => new VisualErrorSmoother({ epsilon: -0.1 })).toThrow(
      /VisualErrorSmoother epsilon must be a finite number >= 0/,
    );
    expect(() => new VisualErrorSmoother({ epsilon: Number.NaN })).toThrow(
      /VisualErrorSmoother epsilon must be a finite number >= 0/,
    );
  });

  it('accumulates rollback corrections and decays them exponentially by halfLifeMs', () => {
    const smoother = new VisualErrorSmoother({
      capacity: 16,
      halfLifeMs: 50,
      maxSnapDistance: 200,
      epsilon: 0.5,
    });

    smoother.recordCorrection(3, 40, -20);
    expect(smoother.getActiveCount()).toBe(1);
    expect(smoother.getOffsetX(3)).toBeCloseTo(40, 4);
    expect(smoother.getOffsetY(3)).toBeCloseTo(-20, 4);

    // One half-life (50ms) halves both axes
    const remaining = smoother.decay(50);
    expect(remaining).toBe(1);
    expect(smoother.getOffsetX(3)).toBeCloseTo(20, 4);
    expect(smoother.getOffsetY(3)).toBeCloseTo(-10, 4);

    // Additional nested rollback error accumulates cleanly
    smoother.recordCorrection(3, 10, 0);
    expect(smoother.getOffsetX(3)).toBeCloseTo(30, 4);

    // Long decay clears below epsilon
    const afterLong = smoother.decay(500);
    expect(afterLong).toBe(0);
    expect(smoother.getOffsetX(3)).toBe(0);
    expect(smoother.getOffsetY(3)).toBe(0);
    expect(smoother.getActiveCount()).toBe(0);
  });

  it('snaps teleports exceeding maxSnapDistance immediately to zero and ignores out-of-range slots', () => {
    const smoother = new VisualErrorSmoother({
      capacity: 8,
      halfLifeMs: 50,
      maxSnapDistance: 50,
      epsilon: 0.1,
    });

    smoother.recordCorrection(1, 20, 0);
    expect(smoother.getActiveCount()).toBe(1);

    // Teleport correction (> 50 distance) snaps to 0 instead of sliding across the map
    smoother.recordCorrection(1, 80, 0);
    expect(smoother.getOffsetX(1)).toBe(0);
    expect(smoother.getOffsetY(1)).toBe(0);
    expect(smoother.getActiveCount()).toBe(0);

    // Out-of-bounds slots and non-finite deltas are safe no-ops
    smoother.recordCorrection(-1, 10, 10);
    smoother.recordCorrection(99, 10, 10);
    smoother.recordCorrection(1.5, 10, 10);
    smoother.recordCorrection(2, Number.NaN, 5);
    smoother.recordCorrection(2, 5, Number.POSITIVE_INFINITY);
    expect(smoother.getOffsetX(-1)).toBe(0);
    expect(smoother.getOffsetY(99)).toBe(0);
    expect(smoother.getActiveCount()).toBe(0);

    // Sub-epsilon correction clears immediately and non-positive/NaN dtMs decay is a no-op
    smoother.recordCorrection(2, 0.05, 0.05);
    expect(smoother.getActiveCount()).toBe(0);

    smoother.recordCorrection(2, 10, 5);
    expect(smoother.decay(0)).toBe(1);
    expect(smoother.decay(-10)).toBe(1);
    expect(smoother.decay(Number.NaN)).toBe(1);
    expect(smoother.getOffsetX(2)).toBeCloseTo(10, 4);
    expect(smoother.getOffsetY(2)).toBeCloseTo(5, 4);
    smoother.clearSlot(2);
    expect(smoother.getActiveCount()).toBe(0);

    smoother.recordCorrection(2, 10, 5);
    smoother.recordCorrection(4, -5, 10);
    expect(smoother.getActiveCount()).toBe(2);
    smoother.clear();
    expect(smoother.getActiveCount()).toBe(0);
  });
});
