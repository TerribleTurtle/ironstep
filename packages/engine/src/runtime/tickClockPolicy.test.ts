import { describe, expect, it } from 'vitest';
import {
  FixedRateTickClockPolicy,
  ManualTickClockPolicy,
} from './tickClockPolicy.ts';

describe('FixedRateTickClockPolicy', () => {
  it('computes exact due steps, advances deadlines, and caps bursts at maxStepsPerPump', () => {
    const policy = new FixedRateTickClockPolicy();

    // 20 Hz -> 50 ms per tick
    expect(policy.reset(1000, 20, 1)).toBe(50);
    expect(policy.computeDueSteps(1049, 20, 1, 4)).toBe(0);
    expect(policy.nextDelayMs(1049)).toBe(1);

    // Exactly 1 tick due at 1050 ms
    expect(policy.computeDueSteps(1050, 20, 1, 4)).toBe(1);
    policy.onStepExecuted(20, 1);
    expect(policy.nextDelayMs(1050)).toBe(50);

    // 6 ticks elapsed (300 ms) -> capped to maxStepsPerPump=4
    expect(policy.computeDueSteps(1400, 20, 1, 4)).toBe(4);
    for (let i = 0; i < 4; i += 1) {
      policy.onStepExecuted(20, 1);
    }
    // Deadline is now 1300 ms; 1400 ms is 100 ms behind (<= 4 * 50 = 200 ms), so no drift clamp
    policy.clampDrift(1400, 20, 1, 4);
    expect(policy.nextDelayMs(1400)).toBe(0);

    // Long suspension (> 4 * 50 ms behind) re-anchors deadline to afterNow + 50 ms
    policy.clampDrift(2000, 20, 1, 4);
    expect(policy.nextDelayMs(2000)).toBe(50);
  });

  it('scales remaining deadline proportionally under clock dilation without losing sub-ms precision', () => {
    const policy = new FixedRateTickClockPolicy();

    // 20 Hz -> 50 ms tick; at t=1025, 25 ms remain at rate 1.0
    policy.reset(1000, 20, 1);
    const scaled = policy.setRateMultiplier(1025, 20, 1, 1.05);
    expect(scaled).toBeCloseTo(25 * (1 / 1.05), 8);
    expect(policy.nextDelayMs(1025)).toBeCloseTo(25 * (1 / 1.05), 8);

    // When held (e.g. rollback window full), re-anchors cleanly from now
    policy.onStepHeld(1100, 20, 1.05);
    expect(policy.nextDelayMs(1100)).toBeCloseTo(1000 / (20 * 1.05), 8);
  });

  it('maintains cumulative anchor precision across 60 Hz steps', () => {
    const policy = new FixedRateTickClockPolicy();
    policy.reset(0, 60, 1);
    for (let i = 0; i < 60; i += 1) {
      policy.onStepExecuted(60, 1);
    }
    // Step 61 deadline should be 61 * (1000 / 60) = 1016.6666... ms
    expect(policy.nextDelayMs(1000)).toBeCloseTo(1000 / 60, 6);
  });
});

describe('ManualTickClockPolicy', () => {
  it('never schedules automatic timers or reports timer-due steps', () => {
    const policy = new ManualTickClockPolicy();
    expect(policy.reset(100, 20, 1)).toBeNull();
    expect(policy.setRateMultiplier(100, 20, 1, 1.05)).toBeNull();
    expect(policy.computeDueSteps(10_000, 20, 1, 4)).toBe(0);
    policy.onStepExecuted(20, 1);
    policy.onStepHeld(10_000, 20, 1);
    policy.clampDrift(10_000, 20, 1, 4);
    expect(policy.nextDelayMs(10_000)).toBeNull();
  });
});
