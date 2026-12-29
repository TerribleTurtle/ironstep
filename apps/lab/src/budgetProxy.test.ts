import { describe, expect, it } from 'vitest';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import { digestsEqual } from '@terribleturtles/ironstep/sim';
import type { DevBudgetWarning } from '@terribleturtles/ironstep/sim';
import { BudgetLabSimProxy } from './budgetProxy.ts';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_RIGHT,
  LAB_SIM_VERSION,
  LAB_SNAPSHOT_BYTES,
  LabSim,
  createLabInputCmd,
} from './game/sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud } from './game/sim/labSim.ts';

describe('BudgetLabSimProxy & DevBudgetAdvisor integration', () => {
  it('delegates SimModule operations transparently when unspiked and unarmed', () => {
    const clean = new LabSim();
    const inner = new LabSim();
    const proxy = new BudgetLabSimProxy(inner);

    expect(proxy.simVersion).toBe(LAB_SIM_VERSION);
    expect(proxy.getRenderBufferByteLength()).toBe(0);
    expect(proxy.isDriftArmed()).toBe(false);

    clean.init(1337, DEFAULT_LAB_CONFIG);
    proxy.init(1337, DEFAULT_LAB_CONFIG);
    expect(proxy.getMaxSnapshotByteLength()).toBe(LAB_SNAPSHOT_BYTES);
    expect(proxy.getTick()).toBe(0);
    expect(digestsEqual(proxy.hash(), clean.hash())).toBe(true);

    proxy.setBranchId(4);
    expect(proxy.packRenderFrame().branchId).toBe(4);

    const cmd = createLabInputCmd(1, INPUT_RIGHT, 1);
    clean.step(1, [cmd]);
    proxy.step(1, [cmd]);
    expect(proxy.getTick()).toBe(1);
    expect(digestsEqual(proxy.hash(), clean.hash())).toBe(true);

    const snap = proxy.serialize();
    expect(snap.byteLength).toBe(LAB_SNAPSHOT_BYTES);
    const dest = new Uint8Array(LAB_SNAPSHOT_BYTES);
    expect(proxy.serializeInto(dest)).toBe(LAB_SNAPSHOT_BYTES);
    expect(dest).toEqual(snap);

    // Deserialize roundtrip restores exact hash
    proxy.step(2, []);
    expect(digestsEqual(proxy.hash(), clean.hash())).toBe(false);
    proxy.deserializeInPlace(snap);
    expect(proxy.getTick()).toBe(1);
    expect(digestsEqual(proxy.hash(), clean.hash())).toBe(true);

    proxy.step(2, []);
    proxy.deserialize(snap);
    expect(digestsEqual(proxy.hash(), clean.hash())).toBe(true);
  });

  it('latches rollback-safe drift on a single tick and re-injects deterministically on resimulation', () => {
    const baseline = new LabSim();
    const inner = new LabSim();
    const proxy = new BudgetLabSimProxy(inner);

    baseline.init(99, DEFAULT_LAB_CONFIG);
    proxy.init(99, DEFAULT_LAB_CONFIG);

    baseline.step(1, []);
    proxy.step(1, []);
    const tick1Snap = proxy.serialize();
    expect(digestsEqual(proxy.hash(), baseline.hash())).toBe(true);

    // Arm drift for slot 2 -> latches on tick 2
    proxy.armDrift(2);
    expect(proxy.isDriftArmed()).toBe(true);
    expect(proxy.pendingDrift).toBe(true);
    expect(proxy.pendingDriftTick).toBeNull();

    baseline.step(2, []);
    proxy.step(2, []);
    expect(proxy.pendingDrift).toBe(false);
    expect(proxy.pendingDriftTick).toBe(2);
    expect(proxy.isDriftArmed()).toBe(true);

    // Drift mutates player position (digest slot 0) while leaving orbs/inputs/rng/meta identical
    const baseH2 = baseline.hash();
    const driftH2 = proxy.hash();
    expect(driftH2.slots[0]).not.toBe(baseH2.slots[0]);
    expect(driftH2.slots[1]).toBe(baseH2.slots[1]);
    expect(driftH2.slots[2]).toBe(baseH2.slots[2]);
    expect(driftH2.slots[3]).toBe(baseH2.slots[3]);
    expect(driftH2.slots[4]).toBe(baseH2.slots[4]);

    // Advancing to tick 3 does NOT inject a second drift
    const xAfterTick2 = proxy.packRenderFrame().hud?.players[1]?.xQ10 ?? 0;
    proxy.step(3, []);
    expect(proxy.packRenderFrame().hud?.players[1]?.xQ10).toBe(xAfterTick2);

    // Rollback to tick 1 snapshot and resimulate tick 2 -> re-injects identical drift!
    proxy.deserializeInPlace(tick1Snap);
    proxy.step(2, []);
    expect(digestsEqual(proxy.hash(), driftH2)).toBe(true);
  });

  it('inflates snapshots for exact snapshotCalls, zero-fills padding, validates buffer size, and resets cleanly', () => {
    const proxy = new BudgetLabSimProxy(new LabSim());
    proxy.init(42, DEFAULT_LAB_CONFIG);

    proxy.armBudgetSpike(0, 512, 2);
    expect(proxy.getMaxSnapshotByteLength()).toBe(LAB_SNAPSHOT_BYTES + 512);
    expect(proxy.extraSnapshotCallsRemaining).toBe(2);

    // Buffer too small throws RangeError with exact diagnostic message and does NOT consume call count
    const tooSmall = new Uint8Array(LAB_SNAPSHOT_BYTES + 100);
    expect(() => proxy.serializeInto(tooSmall)).toThrow(
      new RangeError(
        `Buffer too small for spiked snapshot (${LAB_SNAPSHOT_BYTES + 100} < ${LAB_SNAPSHOT_BYTES + 512})`,
      ),
    );
    expect(proxy.extraSnapshotCallsRemaining).toBe(2);

    // Call 1 via serializeInto: zero-fills padded tail and decrements remaining to 1
    const dest = new Uint8Array(LAB_SNAPSHOT_BYTES + 512).fill(0xff);
    expect(proxy.serializeInto(dest)).toBe(LAB_SNAPSHOT_BYTES + 512);
    expect(proxy.extraSnapshotCallsRemaining).toBe(1);
    for (let i = LAB_SNAPSHOT_BYTES; i < dest.byteLength; i++) {
      expect(dest[i]).toBe(0);
    }

    // Call 2 via serialize: consumes final spiked call and resets extraSnapshotBytes to 0
    const padded = proxy.serialize();
    expect(padded.byteLength).toBe(LAB_SNAPSHOT_BYTES + 512);
    expect(proxy.extraSnapshotCallsRemaining).toBe(0);
    expect(proxy.extraSnapshotBytes).toBe(0);
    expect(proxy.getMaxSnapshotByteLength()).toBe(LAB_SNAPSHOT_BYTES);

    // Subsequent calls return clean baseline LAB_SNAPSHOT_BYTES
    expect(proxy.serialize().byteLength).toBe(LAB_SNAPSHOT_BYTES);
    expect(proxy.serializeInto(new Uint8Array(LAB_SNAPSHOT_BYTES))).toBe(LAB_SNAPSHOT_BYTES);
  });

  it('forwards budget warnings through DirectSimHost with exact thresholds, cooldown throttling, deduplication, and init reset', () => {
    const proxy = new BudgetLabSimProxy(new LabSim());
    const warnings: DevBudgetWarning[] = [];

    const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(proxy, {
      tickHz: 30,
      timeline: { snapshotIntervalTicks: 1 },
      budgetAdvisor: {
        stepBudgetRatio: 0.6, // 60% of 33.333ms = 20ms
        maxSnapshotBytes: 16_384,
        stepWarningCooldownTicks: 5,
        onWarning: (w) => warnings.push(w),
      },
    });

    try {
      host.init(7, DEFAULT_LAB_CONFIG, { paused: true });
      expect(warnings).toEqual([]);

      // Below-threshold snapshot inflation (100 B -> 224 B <= 16,384 B) emits ZERO warnings
      proxy.armBudgetSpike(0, 100, 1);
      host.stepOnce();
      expect(warnings).toEqual([]);

      // Above-threshold step + snapshot spike emits BOTH step_budget_exceeded and snapshot_oversized
      proxy.armBudgetSpike(28, 20_000, 4);
      host.stepOnce();
      expect(proxy.extraStepWorkMs).toBe(0);

      const stepWarns1 = warnings.filter((w) => w.code === 'step_budget_exceeded');
      const snapWarns1 = warnings.filter((w) => w.code === 'snapshot_oversized');
      expect(stepWarns1).toHaveLength(1);
      expect(stepWarns1[0]?.tick).toBe(2);
      expect(stepWarns1[0]?.threshold).toBeCloseTo(20, 4);
      expect(stepWarns1[0]?.measured).toBeGreaterThan(20);

      expect(snapWarns1).toHaveLength(1);
      expect(snapWarns1[0]?.tick).toBe(2);
      expect(snapWarns1[0]?.threshold).toBe(16_384);
      expect(snapWarns1[0]?.measured).toBe(LAB_SNAPSHOT_BYTES + 20_000);

      // Throttling & deduplication within cooldown (tick 3 < 2 + 5) & identical snapshot size (20,124 < ceil(20,124 * 1.25)):
      // emits ZERO new warnings!
      proxy.armBudgetSpike(28, 20_000, 2);
      host.stepOnce();
      expect(warnings.filter((w) => w.code === 'step_budget_exceeded')).toHaveLength(1);
      expect(warnings.filter((w) => w.code === 'snapshot_oversized')).toHaveLength(1);

      // Escalating snapshot size by >= 1.25x (26,000 -> 26,124 >= ceil(20,124 * 1.25) = 25,155) breaks dedup immediately
      proxy.armBudgetSpike(0, 26_000, 1);
      host.stepOnce();
      const snapWarnsAfterGrowth = warnings.filter((w) => w.code === 'snapshot_oversized');
      expect(snapWarnsAfterGrowth).toHaveLength(2);
      expect(snapWarnsAfterGrowth[1]?.measured).toBe(LAB_SNAPSHOT_BYTES + 26_000);

      // Advancing past stepWarningCooldownTicks (tick 7: 7 - 2 === 5) allows a new step_budget_exceeded warning
      host.stepOnce();
      host.stepOnce();
      proxy.armBudgetSpike(28, 0, 0);
      host.stepOnce();
      const stepWarnsAfterCooldown = warnings.filter((w) => w.code === 'step_budget_exceeded');
      expect(stepWarnsAfterCooldown).toHaveLength(2);
      expect(stepWarnsAfterCooldown[1]?.tick).toBe(7);

      // Reset semantics: host.init resets watermarks & cooldowns so a 20,000 B snapshot & step spike warn fresh at tick 1
      warnings.length = 0;
      host.init(8, DEFAULT_LAB_CONFIG, { paused: true });
      proxy.armBudgetSpike(28, 20_000, 1);
      host.stepOnce();
      expect(warnings.map((w) => w.code).sort()).toEqual([
        'snapshot_oversized',
        'step_budget_exceeded',
      ]);
      expect(proxy.extraSnapshotBytes).toBe(0);
    } finally {
      host.dispose();
    }
  });
});
