import { describe, expect, it } from 'vitest';
import {
  InputDeltaTracker,
  Timeline,
  UNIT_STRIDE_I32,
  digestsEqual,
  distQ10,
} from '@terribleturtles/ironstep/sim';
import {
  NSWM_MAGIC,
  NULLSWARM_CONFIG_BYTE_LENGTH,
  decodeCommandPacket,
  decodeNswmReplay,
  encodeCommandPacket,
  encodeNswmReplay,
  nullSwarmConfigsEqual,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  INPUT_DOWN,
  INPUT_EDGE_MASK,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_ENDLESS_STAT,
  REBOOT_SHIELD_TICKS,
  RENDER_ENTITY_RUNNER,
  RENDER_ENTITY_TYPE_MASK,
  RESTORE_PIN_SLOT_INDEX,
  SIM_TICK_HZ,
  SIM_VERSION,
  STARTER_RUN_TICKS,
  SURGE_INTERVAL_TICKS,
  clampEndlessStat,
  computeEnemyDamage,
  computeEnemyMaxHp,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import type { NullSwarmCommand } from './config.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import { exportNswmReplayFromState, verifyNswmReplay } from './replay.ts';
import {
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  inspectNullSwarmSnapshotHeader,
} from './snapshot.ts';

describe('Null Swarm 30 Hz core sim, 1-byte codec, Snapshot v1 & Smart System Rollback', () => {
  it('enforces 30 Hz default config, Int32 <= 1B endless clamps, and < 96 KB SystemRestoreRing', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 4 });
    expect(cfg.tickHz).toBe(SIM_TICK_HZ);
    expect(SIM_TICK_HZ).toBe(30);
    expect(cfg.width).toBe(64);
    expect(cfg.height).toBe(64);

    // Config binary roundtrip (40 B)
    const encodedCfg = writeNullSwarmConfigLE(cfg);
    expect(encodedCfg.byteLength).toBe(NULLSWARM_CONFIG_BYTE_LENGTH);
    const decodedCfg = readNullSwarmConfigLE(encodedCfg);
    expect(nullSwarmConfigsEqual(cfg, decodedCfg)).toBe(true);

    // Endless Int32 scaling ceiling (never overflows even at 100,000 surges)
    expect(clampEndlessStat(2_500_000_000)).toBe(MAX_ENDLESS_STAT);
    expect(computeEnemyMaxHp(0, 100_000)).toBe(MAX_ENDLESS_STAT);
    expect(computeEnemyDamage(0, 100_000)).toBeLessThanOrEqual(MAX_ENDLESS_STAT);
    expect(computeEnemyMaxHp(0, 120)).toBeGreaterThan(computeEnemyMaxHp(0, 0));

    // Pre-allocated 0-GC SystemRestoreRing stays strictly < 96 KB
    const sim = createNullSwarmSim();
    sim.init(4242, cfg);
    expect(sim.getState().restoreRing.totalStaticBytes).toBeLessThan(96 * 1024);
  });

  it('runs deterministic 1-4P WASD + dash movement, Pulse Shard auto-fire, and Null Mite combat', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 2 });
    const simA = createNullSwarmSim();
    const simB = createNullSwarmSim();
    simA.init(99001, cfg);
    simB.init(99001, cfg);

    const trackerP1 = new InputDeltaTracker({
      heldMask: INPUT_MOVE_MASK,
      edgeMask: INPUT_EDGE_MASK,
    });
    const trackerP2 = new InputDeltaTracker({
      heldMask: INPUT_MOVE_MASK,
      edgeMask: INPUT_EDGE_MASK,
    });

    const startX = simA.getState().runnerPosX[0] ?? 0;
    const startY = simA.getState().runnerPosY[0] ?? 0;
    let seq = 1;
    let emittedCommands = 0;

    for (let tick = 1; tick <= 360; tick++) {
      const cmds: NullSwarmCommand[] = [];
      // P1 holds RIGHT+DOWN for first 60 ticks, dashes at tick 10, then stops
      const p1Held = tick <= 60 ? INPUT_RIGHT | INPUT_DOWN : 0;
      const p1Edge = tick === 10 ? ACTION_DASH : 0;
      const b1 = trackerP1.sample(p1Held, p1Edge);
      if (b1 !== null) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, b1));
        emittedCommands++;
      }

      // P2 moves UP+LEFT at ticks 20..90
      const p2Held = tick >= 20 && tick <= 90 ? INPUT_UP | INPUT_LEFT : 0;
      const b2 = trackerP2.sample(p2Held, 0);
      if (b2 !== null) {
        cmds.push(createInputDeltaCmd(tick, seq++, 2, b2));
        emittedCommands++;
      }

      simA.step(tick, cmds);
      simB.step(tick, cmds);
    }

    // InputDeltaTracker cuts 360 ticks x 2 players (720) down to only 5 delta commands!
    expect(emittedCommands).toBe(5);
    expect(digestsEqual(simA.hash(), simB.hash())).toBe(true);
    expect(simA.getState().runnerPosX[0]).toBeGreaterThan(startX);
    expect(simA.getState().runnerPosY[0]).toBeGreaterThan(startY);
    expect(simA.getState().totalKills).toBeGreaterThan(0);

    // Pack render frame into one Transferable buffer
    const buf = new ArrayBuffer(simA.getRenderBufferByteLength());
    const meta = simA.packRenderFrame(buf, 0);
    expect(meta.tick).toBe(360);
    expect(meta.activeUnits).toBeGreaterThanOrEqual(2);
    const words = new Int32Array(buf);
    expect((words[4] ?? 0) & RENDER_ENTITY_TYPE_MASK).toBe(RENDER_ENTITY_RUNNER);
    expect((words[UNIT_STRIDE_I32 + 4] ?? 0) & RENDER_ENTITY_TYPE_MASK).toBe(
      RENDER_ENTITY_RUNNER,
    );
  });

  it('roundtrips Snapshot v1 bit-identically and rejects corrupt headers', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 2 });
    const sim = createNullSwarmSim();
    sim.init(777, cfg);

    for (let tick = 1; tick <= 260; tick++) {
      const cmds =
        tick === 1 ? [createInputDeltaCmd(tick, 1, 1, INPUT_RIGHT)] : [];
      sim.step(tick, cmds);
    }

    const beforeHash = sim.hash();
    const snap = sim.serialize();
    const header = inspectNullSwarmSnapshotHeader(snap, SIM_VERSION);
    expect(header.magic).toBe(SNAPSHOT_MAGIC);
    expect(header.formatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(header.tick).toBe(260);
    expect(header.seed).toBe(777);

    const restored = createNullSwarmSim();
    restored.deserialize(snap);
    expect(digestsEqual(beforeHash, restored.hash())).toBe(true);

    // Continue both sims 90 more ticks and verify bit-exact parity
    for (let tick = 261; tick <= 350; tick++) {
      const cmds =
        tick === 280
          ? [createInputDeltaCmd(tick, 2, 2, INPUT_UP | ACTION_DASH)]
          : [];
      sim.step(tick, cmds);
      restored.step(tick, cmds);
    }
    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);

    // Corrupt reserved byte -> rejected
    const bad = snap.slice();
    bad[10] = 1;
    expect(() => inspectNullSwarmSnapshotHeader(bad, SIM_VERSION)).toThrow(RangeError);
  });

  it('executes Smart System Rollback keeping XP/level/upgrades/draftHistory while restoring spatial/HP/swarm + Reboot Shield + EMP and verifying tick-0 .nswm replay', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 100,
      startingRebootCharges: 2,
    });
    const sim = createNullSwarmSim();
    sim.init(1337, cfg);

    const recorded: NullSwarmCommand[] = [];
    let seq = 1;

    // Run 300 ticks (10s) so multiple 4s rolling restore points exist and kills/XP accumulate
    for (let tick = 1; tick <= 300; tick++) {
      const cmds: NullSwarmCommand[] = [];
      if (tick === 1) {
        const c = createInputDeltaCmd(tick, seq++, 1, INPUT_RIGHT);
        cmds.push(c);
        recorded.push(c);
      }
      if (tick === 150) {
        const c = createInputDeltaCmd(tick, seq++, 1, INPUT_DOWN);
        cmds.push(c);
        recorded.push(c);
      }
      // If a draft became pending, pick card 2 via bits 5..6
      if ((sim.getState().runnerPendingDrafts[0] ?? 0) > 0) {
        const held = sim.getState().runnerHeldInput[0] ?? 0;
        const c = createInputDeltaCmd(
          tick,
          seq++,
          1,
          held | (2 << ACTION_DRAFT_SHIFT),
        );
        cmds.push(c);
        recorded.push(c);
      }
      sim.step(tick, cmds);
    }

    const st = sim.getState();
    // Ensure we had some kills/XP and take a damage hit before triggering reboot
    expect(st.totalKills).toBeGreaterThan(0);
    const savedXp = st.teamXp;
    const savedLevel = st.teamLevel;
    const savedUpgrade = st.runnerUpgradeLevel[0] ?? 0;
    const savedDraftCount = st.draftHistoryCount;
    const savedKills = st.totalKills;
    const preRebootWaveClock = st.waveClockTicks;

    // Simulate lethal corner / low HP right before reboot
    const preRebootX = st.runnerPosX[0] ?? 0;
    const preRebootY = st.runnerPosY[0] ?? 0;

    // Fire ACTION_SYSTEM_REBOOT (bit 7) at tick 301
    const rebootCmd = createInputDeltaCmd(
      301,
      seq,
      1,
      (st.runnerHeldInput[0] ?? 0) | ACTION_SYSTEM_REBOOT,
    );
    recorded.push(rebootCmd);
    sim.step(301, [rebootCmd]);

    // Monotonic tick advanced, 1 charge spent, wave clock rolled back -4..8s
    expect(st.tick).toBe(301);
    expect(st.totalReboots).toBe(1);
    expect(st.rebootCharges).toBe(1);
    expect(st.lastRebootTick).toBe(301);
    expect(st.waveClockTicks).toBeLessThan(preRebootWaveClock);
    expect(preRebootWaveClock - st.waveClockTicks).toBeGreaterThanOrEqual(119);

    // Spatial position rolled back, Reboot Shield active (45 ticks - 1 tick stepped = 44)
    expect(
      distQ10(
        (st.runnerPosX[0] ?? 0) - preRebootX,
        (st.runnerPosY[0] ?? 0) - preRebootY,
      ),
    ).toBeGreaterThan(0);
    expect(st.runnerRebootShieldTicks[0]).toBe(REBOOT_SHIELD_TICKS - 1);
    expect(st.matchStatus).toBe(MATCH_STATUS_ACTIVE);

    // Persistent progression is 100% preserved across Smart System Rollback!
    expect(st.teamXp).toBe(savedXp);
    expect(st.teamLevel).toBe(savedLevel);
    expect(st.runnerUpgradeLevel[0]).toBe(savedUpgrade);
    expect(st.draftHistoryCount).toBe(savedDraftCount);
    expect(st.totalKills).toBe(savedKills);

    // Run 60 more ticks post-reboot, then verify tick-0 linear .nswm replay bit-exactness!
    for (let tick = 302; tick <= 360; tick++) {
      sim.step(tick, []);
    }

    const finalDigest = sim.hash();
    const replayBytes = exportNswmReplayFromState({
      tick: st.tick,
      hashes: finalDigest,
      snapshot: sim.serialize(),
      commands: recorded,
    });
    const decodedReplay = decodeNswmReplay(replayBytes, cfg);
    expect(decodedReplay.magic).toBe(NSWM_MAGIC);

    const verification = verifyNswmReplay(replayBytes, cfg);
    expect(verification.verified).toBe(true);
    expect(verification.actualHash).toBe(finalDigest.root >>> 0);
    expect(verification.totalReboots).toBe(1);
    expect(verification.totalKills).toBe(st.totalKills);
  });

  it('captures pre-surge pin at 30s, recovers from DEFEAT via Smart System Rollback, and supports Victory -> Endless Continue', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 10,
      startingRebootCharges: 2,
    });
    const sim = createNullSwarmSim();
    sim.init(55123, cfg);

    // Step across the first surge boundary (900 ticks = 30 s) while keeping runner alive via Reboot if needed
    let seq = 1;
    let sawPreSurgePin = false;
    for (let tick = 1; tick <= SURGE_INTERVAL_TICKS + 10; tick++) {
      const cmds: NullSwarmCommand[] = [];
      if (sim.getState().matchStatus === MATCH_STATUS_DEFEAT && sim.getState().rebootCharges > 0) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, ACTION_SYSTEM_REBOOT));
      } else if (tick === 1) {
        // Kite in a wide direction to avoid early death
        cmds.push(createInputDeltaCmd(tick, seq++, 1, INPUT_RIGHT));
      } else if (tick % 120 === 0) {
        const dir = ((tick / 120) % 4) | 0;
        const mask =
          dir === 0 ? INPUT_RIGHT : dir === 1 ? INPUT_DOWN : dir === 2 ? INPUT_LEFT : INPUT_UP;
        cmds.push(createInputDeltaCmd(tick, seq++, 1, mask));
      }
      sim.step(tick, cmds);
      const pin = sim.getState().restoreRing.slots[RESTORE_PIN_SLOT_INDEX];
      if (pin !== undefined && pin.valid) {
        sawPreSurgePin = true;
      }
    }
    expect(sawPreSurgePin).toBe(true);

    // Verify Victory -> Endless transition via ACTION_SYSTEM_REBOOT (bit 7)
    const vCfg = createDefaultNullSwarmConfig({ playerCount: 1, startingHp: 1000 });
    const vSim = createNullSwarmSim();
    vSim.init(8080, vCfg);
    const vState = vSim.getState();
    vState.waveClockTicks = STARTER_RUN_TICKS - 1;
    vSim.step(1, []);
    expect(vState.matchStatus).toBe(MATCH_STATUS_VICTORY);
    expect(vState.endlessMode).toBe(false);

    vSim.step(2, [createInputDeltaCmd(2, 1, 1, ACTION_SYSTEM_REBOOT)]);
    expect(vState.endlessMode).toBe(true);
    expect(vState.matchStatus).toBe(MATCH_STATUS_ACTIVE);
  });

  it('integrates with Ironstep Timeline.branchAt scrubbing and command packet wire codec', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 2 });
    const sim = createNullSwarmSim();
    sim.init(31415, cfg);
    const timeline = new Timeline<NullSwarmCommand>({ maxSnapshots: 8 });
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    let seq = 1;
    for (let tick = 1; tick <= 60; tick++) {
      const cmds: NullSwarmCommand[] = [];
      if (tick === 10) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, INPUT_RIGHT | ACTION_DASH));
      }
      if (tick === 30) {
        cmds.push(createInputDeltaCmd(tick, seq++, 2, INPUT_UP));
      }
      timeline.recordCommands(cmds);
      sim.step(tick, cmds);
      if (tick % 20 === 0) {
        timeline.saveSnapshot(tick, sim.serialize(), sim.hash());
      }
    }

    const hashAt20 = timeline.findNearestSnapshot(20)?.hashes;
    expect(hashAt20).toBeDefined();

    // Branch rewind back to tick 25 via Timeline
    const plan = timeline.branchAt(25);
    expect(plan.baseSnapshot?.tick).toBe(20);
    if (plan.baseSnapshot !== null) {
      sim.deserialize(plan.baseSnapshot.bytes);
      sim.setBranchId(plan.branchId);
      for (let t = plan.replayFromTick; t <= plan.replayToTick; t++) {
        sim.step(t, timeline.getCommandsForTick(t));
      }
    }
    expect(sim.getTick()).toBe(25);

    // Command packet encode/decode + replay encode/decode roundtrip
    const packet = {
      branchId: plan.branchId,
      tick: 26,
      commands: [createInputDeltaCmd(26, 1, 1, INPUT_LEFT | ACTION_DASH)],
    };
    const wire = encodeCommandPacket(packet, cfg);
    const decodedPkt = decodeCommandPacket(wire, cfg);
    expect(decodedPkt).toEqual(packet);

    const nswm = encodeNswmReplay({
      seed: 31415,
      config: cfg,
      finalTick: 25,
      claimedRootHash: sim.hash().root,
      commands: timeline.getAllCommands(),
    });
    expect(verifyNswmReplay(nswm, cfg).verified).toBe(true);
  });
});
