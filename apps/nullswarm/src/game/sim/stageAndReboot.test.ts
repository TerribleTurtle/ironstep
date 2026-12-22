import { describe, expect, it } from 'vitest';
import {
  Prng,
  Q10_SCALE,
  digestsEqual,
  distQ10,
} from '@terribleturtles/ironstep/sim';
import {
  NULLSWARM_CONFIG_BYTE_LENGTH,
  nullSwarmConfigsEqual,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  ACTION_DASH,
  CORRIDOR_HALF_SPAN_Q10,
  ENEMY_KIND_NULL_MITE,
  FX_KIND_REBOOT_EMP,
  INPUT_RIGHT,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  REBOOT_SHIELD_TICKS,
  RUNNER_TUNING,
  SIM_VERSION,
  SPAWN_TUNING,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import { spawnEnemyAt } from './entities.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import {
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  inspectNullSwarmSnapshotHeader,
} from './snapshot.ts';
import {
  clampAndSlideStagePos,
  computeOffscreenSpawnPos,
  getStageChunkPillar,
  resolveStageLayout,
} from './stage.ts';

describe('Wave 1: Infinite Seeded Stages, Off-Screen Spawns, Smooth Movement & Fair Reboot', () => {
  it('encodes 44-byte NullSwarmConfig with stageLayout and resolves STAGE_LAYOUT_RANDOM deterministically', () => {
    expect(SIM_VERSION).toBe('0.2.0');
    expect(NULLSWARM_CONFIG_BYTE_LENGTH).toBe(44);

    for (const layout of [
      STAGE_LAYOUT_RANDOM,
      STAGE_LAYOUT_CORRIDOR_H,
      STAGE_LAYOUT_CORRIDOR_V,
      STAGE_LAYOUT_OPEN_FIELD,
    ] as const) {
      const cfg = createDefaultNullSwarmConfig({ playerCount: 2, stageLayout: layout });
      const bytes = writeNullSwarmConfigLE(cfg);
      expect(bytes.byteLength).toBe(44);
      const decoded = readNullSwarmConfigLE(bytes);
      expect(nullSwarmConfigsEqual(cfg, decoded)).toBe(true);
      expect(decoded.stageLayout).toBe(layout);
    }

    const seen = new Set<number>();
    for (let seed = 1; seed <= 64; seed++) {
      const resolved = resolveStageLayout(seed, STAGE_LAYOUT_RANDOM);
      expect(resolved).toBeGreaterThanOrEqual(STAGE_LAYOUT_CORRIDOR_H);
      expect(resolved).toBeLessThanOrEqual(STAGE_LAYOUT_OPEN_FIELD);
      expect(resolveStageLayout(seed, STAGE_LAYOUT_RANDOM)).toBe(resolved);
      seen.add(resolved);
    }
    expect(seen.size).toBe(3);
  });

  it('enforces corridor/shaft walls, seeded pillars clear of origin, and off-screen spawns on all 3 stage layouts', () => {
    const out = new Int32Array(4);
    const rect = new Int32Array(4);

    // Horizontal Corridor clamps Y to +/- CORRIDOR_HALF_SPAN_Q10 while allowing deep X travel
    clampAndSlideStagePos(
      4242,
      STAGE_LAYOUT_CORRIDOR_H,
      120 * Q10_SCALE,
      40 * Q10_SCALE,
      RUNNER_TUNING.collisionRadiusQ10,
      out,
      0,
    );
    expect(out[0]).toBe(120 * Q10_SCALE);
    expect(out[1]).toBeLessThanOrEqual(CORRIDOR_HALF_SPAN_Q10 - RUNNER_TUNING.collisionRadiusQ10);

    // Vertical Shaft clamps X while allowing deep Y travel
    clampAndSlideStagePos(
      4242,
      STAGE_LAYOUT_CORRIDOR_V,
      -40 * Q10_SCALE,
      -150 * Q10_SCALE,
      RUNNER_TUNING.collisionRadiusQ10,
      out,
      0,
    );
    expect(out[0]).toBeGreaterThanOrEqual(-CORRIDOR_HALF_SPAN_Q10 + RUNNER_TUNING.collisionRadiusQ10);
    expect(out[1]).toBe(-150 * Q10_SCALE);

    // Origin clearing stays pillar-free on Open Field
    const hasOriginPillar = getStageChunkPillar(4242, STAGE_LAYOUT_OPEN_FIELD, 0, 0, rect);
    if (hasOriginPillar) {
      const centerOutsideOrigin =
        (rect[2] ?? 0) < -6 * Q10_SCALE ||
        (rect[0] ?? 0) > 6 * Q10_SCALE ||
        (rect[3] ?? 0) < -6 * Q10_SCALE ||
        (rect[1] ?? 0) > 6 * Q10_SCALE;
      expect(centerOutsideOrigin).toBe(true);
    }

    // Off-screen spawns always land outside the visible viewport box
    const prng = new Prng(98765);
    for (const layout of [
      STAGE_LAYOUT_CORRIDOR_H,
      STAGE_LAYOUT_CORRIDOR_V,
      STAGE_LAYOUT_OPEN_FIELD,
    ] as const) {
      for (let i = 0; i < 40; i++) {
        computeOffscreenSpawnPos(prng, 4242, layout, 30 * Q10_SCALE, -2 * Q10_SCALE, out);
        const dx = Math.abs((out[0] ?? 0) - 30 * Q10_SCALE);
        const dy = Math.abs((out[1] ?? 0) - -2 * Q10_SCALE);
        if (layout === STAGE_LAYOUT_CORRIDOR_H) {
          expect(dx).toBeGreaterThanOrEqual(SPAWN_TUNING.spawnOffscreenHalfW_Q10 - Q10_SCALE);
          expect(Math.abs(out[1] ?? 0)).toBeLessThanOrEqual(CORRIDOR_HALF_SPAN_Q10);
        } else if (layout === STAGE_LAYOUT_CORRIDOR_V) {
          expect(dy).toBeGreaterThanOrEqual(SPAWN_TUNING.spawnOffscreenHalfH_Q10 - Q10_SCALE);
          expect(Math.abs(out[0] ?? 0)).toBeLessThanOrEqual(CORRIDOR_HALF_SPAN_Q10);
        } else {
          const outsideBox =
            dx >= SPAWN_TUNING.spawnOffscreenHalfW_Q10 - Q10_SCALE ||
            dy >= SPAWN_TUNING.spawnOffscreenHalfH_Q10 - Q10_SCALE;
          expect(outsideBox).toBe(true);
        }
      }
    }
  });

  it('applies snappy micro-acceleration, tracks facing, and dashes along facing even when standing still', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    });
    const sim = createNullSwarmSim();
    sim.init(1111, cfg);
    const st = sim.getState();

    // Tick 1: press RIGHT -> accelerates smoothly (less than full speed on tick 1, approaches full by tick 6)
    sim.step(1, [createInputDeltaCmd(1, 1, 1, INPUT_RIGHT)]);
    const tick1Vel = st.runnerVelX[0] ?? 0;
    expect(tick1Vel).toBeGreaterThan(0);
    expect(tick1Vel).toBeLessThan(RUNNER_TUNING.speedQ10PerTick);
    expect(st.runnerFacingX[0]).toBe(Q10_SCALE);
    expect(st.runnerFacingY[0]).toBe(0);

    for (let t = 2; t <= 8; t++) {
      sim.step(t, []);
    }
    expect(st.runnerVelX[0]).toBeGreaterThan(tick1Vel);

    // Release input -> smoothly decelerates to 0 within a few ticks
    sim.step(9, [createInputDeltaCmd(9, 2, 1, 0)]);
    const decelVel = st.runnerVelX[0] ?? 0;
    expect(decelVel).toBeGreaterThan(0);
    expect(decelVel).toBeLessThan(RUNNER_TUNING.speedQ10PerTick);

    for (let t = 10; t <= 20; t++) {
      sim.step(t, []);
    }
    expect(st.runnerVelX[0]).toBe(0);

    // Standing-still Dash fires forward along stored facing (+X)
    const beforeDashX = st.runnerPosX[0] ?? 0;
    sim.step(21, [createInputDeltaCmd(21, 3, 1, ACTION_DASH)]);
    expect(st.runnerPosX[0]).toBeGreaterThan(beforeDashX + RUNNER_TUNING.speedQ10PerTick);
  });

  it('auto-triggers Reboot on lethal hit, fires per-runner EMP + iframes for split co-op players, exposes Time-Anchor telemetry, and roundtrips NSS3 snapshots far from origin', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      startingHp: 30,
      startingRebootCharges: 1,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(2026, cfg);
    const st = sim.getState();
    expect(st.restoreRing.totalStaticBytes).toBeLessThan(96 * 1024);

    // Move runners far down the infinite horizontal corridor (> 64 tiles past old Uint16 ceiling!)
    st.runnerPosX[0] = 120 * Q10_SCALE;
    st.runnerPosY[0] = -4 * Q10_SCALE;
    st.runnerPosX[1] = 136 * Q10_SCALE;
    st.runnerPosY[1] = 4 * Q10_SCALE;

    // Advance past 120 ticks so a rolling restore checkpoint is captured far down the corridor
    for (let t = 1; t <= 125; t++) {
      sim.step(t, []);
    }

    // Verify Time-Anchor ghost coordinates are exposed in HUD telemetry
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const metaBefore = sim.packRenderFrame(buf, 0);
    expect(metaBefore.hud).toBeDefined();
    expect(metaBefore.hud?.resolvedStageLayout).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(metaBefore.hud?.restoreAnchorTick).toBeGreaterThanOrEqual(0);
    expect(metaBefore.hud?.runners[0]?.anchorX).not.toBeNull();
    expect(metaBefore.hud?.runners[1]?.anchorX).not.toBeNull();

    // NSS3 snapshot roundtrips cleanly with Int32 coords > 64 tiles
    const snap = sim.serialize();
    const hdr = inspectNullSwarmSnapshotHeader(snap, SIM_VERSION);
    expect(hdr.magic).toBe(SNAPSHOT_MAGIC);
    expect(hdr.formatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(SNAPSHOT_FORMAT_VERSION).toBe(4);
    const restored = createNullSwarmSim();
    restored.deserialize(snap);
    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);

    // Spawn enemies right on top of BOTH split runners, drop both to 1 HP, and let contact kill both -> auto-Reboot saves squad!
    st.runnerInvulnTicks[0] = 0;
    st.runnerInvulnTicks[1] = 0;
    st.runnerRebootShieldTicks[0] = 0;
    st.runnerRebootShieldTicks[1] = 0;
    st.runnerHp[0] = 1;
    st.runnerHp[1] = 1;
    const e0 = spawnEnemyAt(st, st.runnerPosX[0] ?? 0, st.runnerPosY[0] ?? 0, ENEMY_KIND_NULL_MITE, 0);
    const e1 = spawnEnemyAt(st, st.runnerPosX[1] ?? 0, st.runnerPosY[1] ?? 0, ENEMY_KIND_NULL_MITE, 0);
    expect(e0).toBeGreaterThanOrEqual(0);
    expect(e1).toBeGreaterThanOrEqual(0);

    sim.step(126, []);
    expect(st.matchStatus).toBe(MATCH_STATUS_ACTIVE);
    expect(st.totalReboots).toBe(1);
    expect(st.rebootCharges).toBe(0);
    expect(st.runnerHp[0]).toBeGreaterThan(0);
    expect(st.runnerHp[1]).toBeGreaterThan(0);
    expect(st.runnerRebootShieldTicks[0]).toBe(REBOOT_SHIELD_TICKS);
    expect(st.runnerRebootShieldTicks[1]).toBe(REBOOT_SHIELD_TICKS);

    // Both runners emitted their own EMP FX ring
    const metaAfter = sim.packRenderFrame(buf, 0);
    const fx = metaAfter.fxEvents ?? null;
    expect(fx).not.toBeNull();
    let empCount = 0;
    if (fx !== null) {
      for (let i = 0; i < fx.length; i += 6) {
        if (fx[i] === FX_KIND_REBOOT_EMP) {
          empCount++;
        }
      }
    }
    expect(empCount).toBe(2);

    // With 0 charges left, lethal damage now ends in DEFEAT
    st.runnerRebootShieldTicks[0] = 0;
    st.runnerRebootShieldTicks[1] = 0;
    st.runnerInvulnTicks[0] = 0;
    st.runnerInvulnTicks[1] = 0;
    st.runnerHp[0] = 1;
    st.runnerHp[1] = 1;
    spawnEnemyAt(st, st.runnerPosX[0] ?? 0, st.runnerPosY[0] ?? 0, ENEMY_KIND_NULL_MITE, 0);
    spawnEnemyAt(st, st.runnerPosX[1] ?? 0, st.runnerPosY[1] ?? 0, ENEMY_KIND_NULL_MITE, 0);
    sim.step(127, []);
    expect(st.matchStatus).toBe(MATCH_STATUS_DEFEAT);
    expect(distQ10((st.runnerPosX[1] ?? 0) - (st.runnerPosX[0] ?? 0), 0)).toBeGreaterThan(0);
  });
});
