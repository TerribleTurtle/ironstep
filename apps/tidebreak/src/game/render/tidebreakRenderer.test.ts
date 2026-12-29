import { describe, expect, it } from 'vitest';
import {
  MAX_TRAUMA_DT_SEC,
  SHAKE_PHASE_RATE_PER_SEC,
  TRAUMA_DECAY_PER_SEC,
  stepCameraTrauma,
} from './tidebreakRenderer.ts';

describe('stepCameraTrauma (frame-rate-independent decay)', () => {
  it('decays trauma and advances shakePhase identically across 30Hz, 60Hz, and 120Hz', () => {
    const simulate = (fps: number, totalSec: number) => {
      const steps = Math.round(fps * totalSec);
      const dtSec = totalSec / steps;
      let trauma = 1;
      let shakePhase = 0;
      for (let i = 0; i < steps; i += 1) {
        const next = stepCameraTrauma(trauma, shakePhase, dtSec);
        trauma = next.trauma;
        shakePhase = next.shakePhase;
      }
      return { trauma, shakePhase };
    };

    const at30 = simulate(30, 0.25);
    const at60 = simulate(60, 0.25);
    const at120 = simulate(120, 0.25);

    const expectedTrauma = 1 - 0.25 * TRAUMA_DECAY_PER_SEC;
    const expectedPhase = 0.25 * SHAKE_PHASE_RATE_PER_SEC;

    expect(at30.trauma).toBeCloseTo(expectedTrauma, 10);
    expect(at60.trauma).toBeCloseTo(expectedTrauma, 10);
    expect(at120.trauma).toBeCloseTo(expectedTrauma, 10);
    expect(at30.shakePhase).toBeCloseTo(expectedPhase, 10);
    expect(at60.shakePhase).toBeCloseTo(expectedPhase, 10);
    expect(at120.shakePhase).toBeCloseTo(expectedPhase, 10);
  });

  it('clamps dtSec to MAX_TRAUMA_DT_SEC so tab-switch stalls do not overshoot phase', () => {
    const stepped = stepCameraTrauma(1, 0, 5.0);
    expect(stepped.trauma).toBeCloseTo(1 - MAX_TRAUMA_DT_SEC * TRAUMA_DECAY_PER_SEC, 10);
    expect(stepped.shakePhase).toBeCloseTo(MAX_TRAUMA_DT_SEC * SHAKE_PHASE_RATE_PER_SEC, 10);
  });

  it('clamps trauma at 0 and handles zero, negative, and non-finite inputs safely', () => {
    expect(stepCameraTrauma(0.05, 2, 0.1).trauma).toBe(0);
    expect(stepCameraTrauma(0, 3, 0.016)).toEqual({ trauma: 0, shakePhase: 3 });
    expect(stepCameraTrauma(-0.5, 4, 0.016)).toEqual({ trauma: 0, shakePhase: 4 });
    expect(stepCameraTrauma(0.8, 1, 0)).toEqual({ trauma: 0.8, shakePhase: 1 });
    expect(stepCameraTrauma(0.8, 1, -0.1)).toEqual({ trauma: 0.8, shakePhase: 1 });
    expect(stepCameraTrauma(0.8, 1, Number.NaN)).toEqual({ trauma: 0.8, shakePhase: 1 });
    expect(stepCameraTrauma(Number.NaN, Number.NaN, 0.016)).toEqual({ trauma: 0, shakePhase: 0 });
  });
});
