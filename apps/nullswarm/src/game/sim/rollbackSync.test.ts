import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@terribleturtles/ironstep/protocol';
import {
  RollbackDriver,
  replayBugBundle,
  runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import { Timeline, digestsEqual } from '@terribleturtles/ironstep/sim';
import { computeNullSwarmAutoDelayTicks } from '../net/roomClient.ts';
import {
  decodeCommandPacket,
  decodeReplayCommandStream,
  encodeCommandPacket,
  encodeNswmReplay,
  encodeReplayCommandStream,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  CMD_LAG_SHIELD,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  LAG_SHIELD_COOLDOWN_TICKS,
  LAG_SHIELD_DURATION_TICKS,
  NULLSWARM_DIGEST_SLOT_LABELS,
  SIM_VERSION,
  STAGE_LAYOUT_OPEN_FIELD,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
  createLagShieldCmd,
  nullSwarmCommandsPayloadEqual,
} from './config.ts';
import type {
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from './config.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import { verifyNswmReplay } from './replay.ts';
import { captureRestorePoint } from './state.ts';

function buildMultiPlayerTestSchedule(totalTicks: number): Map<number, NullSwarmCommand[]> {
  const schedule = new Map<number, NullSwarmCommand[]>();
  let seq = 1;
  const push = (tick: number, cmd: NullSwarmCommand): void => {
    const arr = schedule.get(tick);
    if (arr !== undefined) {
      arr.push(cmd);
    } else {
      schedule.set(tick, [cmd]);
    }
  };

  for (let t = 1; t <= totalTicks; t++) {
    if (t % 17 === 1) {
      push(t, createInputDeltaCmd(t, seq++, 1, INPUT_RIGHT | (t % 51 === 1 ? ACTION_DASH : 0)));
    } else if (t % 17 === 9) {
      push(t, createInputDeltaCmd(t, seq++, 1, INPUT_UP | INPUT_LEFT));
    }
    if (t % 23 === 2) {
      push(t, createInputDeltaCmd(t, seq++, 2, INPUT_DOWN | (t % 46 === 2 ? ACTION_DASH : 0)));
    } else if (t % 23 === 12) {
      push(t, createInputDeltaCmd(t, seq++, 2, INPUT_RIGHT | (1 << ACTION_DRAFT_SHIFT)));
    }
    if (t === 75) {
      push(t, createLagShieldCmd(t, seq++, 2, true));
    }
    if (t === 110) {
      push(t, createLagShieldCmd(t, seq++, 2, false));
    }
    if (t === 145) {
      push(t, createInputDeltaCmd(t, seq++, 1, ACTION_SYSTEM_REBOOT));
    }
  }
  return schedule;
}

describe('Null Swarm Wave 2: Zero-GC Rollback, Cold-Chunk Cache, Sync-Test & Lag-Shield', () => {
  it('maintains bit-exact serializeInto/deserializeInPlace parity with SystemRestoreRing cold-chunk caching', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    });
    const sim = createNullSwarmSim();
    sim.init(424242, cfg);

    // Advance past a rolling restore point capture (tick 120) so restore slots hold live enemies
    for (let t = 1; t <= 130; t++) {
      const cmds =
        t === 1
          ? [createInputDeltaCmd(1, 1, 1, INPUT_RIGHT), createInputDeltaCmd(1, 2, 2, INPUT_LEFT)]
          : [];
      sim.step(t, cmds);
    }

    const maxBytes = sim.getMaxSnapshotByteLength();
    const dest = new Uint8Array(maxBytes);
    const written = sim.serializeInto(dest);
    const directBytes = sim.serialize();

    expect(written).toBe(directBytes.byteLength);
    expect(dest.subarray(0, written)).toEqual(directBytes);

    // All 4 cold-chunk caches should now be clean and stay clean across ordinary ticks
    const st = sim.getState();
    for (const chunk of st.restoreRingCache) {
      expect(chunk.dirty).toBe(false);
      expect(chunk.byteLength).toBeGreaterThan(0);
    }

    sim.step(131, []);
    for (const chunk of st.restoreRingCache) {
      expect(chunk.dirty).toBe(false);
    }

    // Mutating a restore point marks that slot dirty and refreshes its cache on next serializeInto
    captureRestorePoint(st, true);
    expect(st.restoreRingCache[3]?.dirty).toBe(true);
    const afterPinLen = sim.serializeInto(dest);
    expect(st.restoreRingCache[3]?.dirty).toBe(false);
    expect(dest.subarray(0, afterPinLen)).toEqual(sim.serialize());

    // Step forward further, then restore in-place back to tick 130 and verify zero object reallocation & bit-exact hash
    const hashAt130 = createNullSwarmSim();
    hashAt130.deserialize(directBytes);
    const expectedDigest130 = hashAt130.hash();

    for (let t = 132; t <= 145; t++) {
      sim.step(t, []);
    }
    const stateRefBefore = sim.getState();
    sim.deserializeInPlace(directBytes);
    expect(sim.getState()).toBe(stateRefBefore);
    expect(digestsEqual(sim.hash(), expectedDigest130)).toBe(true);
  });

  it('passes Fixed Sync-Test (4-frame forced rollback on every tick) with bit-exact parity', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    });
    const seed = 777123;
    const totalTicks = 180;
    const schedule = buildMultiPlayerTestSchedule(totalTicks);

    // Clean non-rollback reference run
    const refSim = createNullSwarmSim();
    refSim.init(seed, cfg);
    for (let t = 1; t <= totalTicks; t++) {
      refSim.step(t, schedule.get(t) ?? []);
    }
    const refDigest = refSim.hash();

    // Fixed 4-frame Sync-Test run through RollbackDriver
    const sim = createNullSwarmSim();
    sim.init(seed, cfg);
    const timeline = new Timeline<NullSwarmCommand>({ maxSnapshots: 32 });
    const driver = new RollbackDriver<
      NullSwarmConfig,
      NullSwarmCommand,
      NullSwarmWorldDelta,
      NullSwarmHudTelemetry
    >({
      config: {
        maxRollbackFrames: 12,
        localPlayerSlot: 1,
        syncTest: { fixedFrames: 4 },
      },
      commandComparator: nullSwarmCommandsPayloadEqual,
    });
    driver.reset(0, sim, sim.hash());

    let nowMs = 1000;
    for (let t = 1; t <= totalTicks; t++) {
      const cmds = schedule.get(t) ?? [];
      timeline.recordCommands(cmds);
      sim.step(t, cmds);
      nowMs += 33;
      const verified = driver.recordAndVerifyLocalTick(
        sim,
        t,
        sim.hash(),
        timeline,
        () => nowMs,
      );
      if (t >= 4) {
        expect(verified).toBe(true);
      }
    }

    const telemetry = driver.getTelemetry();
    expect(telemetry.syncTestCheckCount).toBeGreaterThanOrEqual(totalTicks - 4);
    expect(digestsEqual(sim.hash(), refDigest)).toBe(true);
  });

  it('passes Chaos Nested-Rollback Sync-Test (random 1..6-frame rollbacks) with bit-exact parity', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    });
    const seed = 999321;
    const totalTicks = 180;
    const schedule = buildMultiPlayerTestSchedule(totalTicks);

    const refSim = createNullSwarmSim();
    refSim.init(seed, cfg);
    for (let t = 1; t <= totalTicks; t++) {
      refSim.step(t, schedule.get(t) ?? []);
    }
    const refDigest = refSim.hash();

    const sim = createNullSwarmSim();
    sim.init(seed, cfg);
    const timeline = new Timeline<NullSwarmCommand>({ maxSnapshots: 32 });
    const driver = new RollbackDriver<
      NullSwarmConfig,
      NullSwarmCommand,
      NullSwarmWorldDelta,
      NullSwarmHudTelemetry
    >({
      config: {
        maxRollbackFrames: 12,
        localPlayerSlot: 1,
        syncTest: {
          chaos: true,
          maxChaosFrames: 6,
          seed: 0x5a17c0de,
        },
      },
      commandComparator: nullSwarmCommandsPayloadEqual,
    });
    driver.reset(0, sim, sim.hash());

    let nowMs = 2000;
    for (let t = 1; t <= totalTicks; t++) {
      const cmds = schedule.get(t) ?? [];
      timeline.recordCommands(cmds);
      sim.step(t, cmds);
      nowMs += 33;
      driver.recordAndVerifyLocalTick(sim, t, sim.hash(), timeline, () => nowMs);
    }

    expect(driver.getTelemetry().syncTestCheckCount).toBeGreaterThanOrEqual(totalTicks - 1);
    expect(digestsEqual(sim.hash(), refDigest)).toBe(true);
  });

  it('enforces deterministic Lag-Shield protection, weapon freeze, per-slot anti-abuse cooldown, and .nswm replay verification', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 2 });
    const sim = createNullSwarmSim();
    sim.init(1337, cfg);

    // Wire roundtrip for CMD_LAG_SHIELD
    const packet = {
      branchId: 0,
      tick: 1,
      commands: [createLagShieldCmd(1, 1, 2, true)],
    };
    expect(decodeCommandPacket(encodeCommandPacket(packet, cfg), cfg)).toEqual(packet);

    const commands: NullSwarmCommand[] = [
      createLagShieldCmd(1, 1, 2, true),
      createLagShieldCmd(10, 2, 2, false),
      // Anti-abuse: immediate re-trigger on tick 15 while cooldown is active MUST be ignored!
      createLagShieldCmd(15, 3, 2, true),
    ];

    sim.step(1, [commands[0]!]);
    const st = sim.getState();
    // Decremented once during tick 1 runner update
    expect(st.runnerLagShieldTicks[1]).toBe(LAG_SHIELD_DURATION_TICKS - 1);
    expect(st.runnerLagShieldCooldown[1]).toBe(LAG_SHIELD_COOLDOWN_TICKS - 1);
    expect(st.runnerLagShieldTicks[0]).toBe(0);

    // Place an enemy right on top of P2: Lag-Shield must block contact damage & weapons
    st.enemyCount = 1;
    st.enemyPosX[0] = st.runnerPosX[1] ?? 0;
    st.enemyPosY[0] = st.runnerPosY[1] ?? 0;
    st.enemyPrevX[0] = st.enemyPosX[0] ?? 0;
    st.enemyPrevY[0] = st.enemyPosY[0] ?? 0;
    st.enemyHp[0] = 500;
    st.enemyMaxHp[0] = 500;
    st.enemyHandleSlot[0] = 0;
    st.handleSlotToEnemy[0] = 0;
    st.enemyLastGen[0] = 1;
    st.enemyActiveGen[0] = 1;
    st.freeHandleTop = cfg.maxEnemies - 1;
    const hpBefore = st.runnerHp[1] ?? 0;

    for (let t = 2; t <= 9; t++) {
      sim.step(t, []);
    }
    expect(st.runnerHp[1]).toBe(hpBefore);

    // Recovery command clears Lag-Shield immediately while keeping cooldown intact
    sim.step(10, [commands[1]!]);
    expect(st.runnerLagShieldTicks[1]).toBe(0);
    expect(st.runnerLagShieldCooldown[1]).toBeGreaterThan(0);

    for (let t = 11; t <= 14; t++) {
      sim.step(t, []);
    }
    // Re-trigger while on cooldown is ignored (anti-abuse!)
    sim.step(15, [commands[2]!]);
    expect(st.runnerLagShieldTicks[1]).toBe(0);
    expect(commands[0]?.kind).toBe(CMD_LAG_SHIELD);

    // Full .nswm replay verification with CMD_LAG_SHIELD commands
    const replaySim = createNullSwarmSim();
    replaySim.init(1337, cfg);
    for (let t = 1; t <= 20; t++) {
      const tickCmds = commands.filter((c) => c.tick === t);
      replaySim.step(t, tickCmds);
    }
    const nswm = encodeNswmReplay({
      seed: 1337,
      config: cfg,
      finalTick: 20,
      claimedRootHash: replaySim.hash().root,
      commands,
    });
    expect(verifyNswmReplay(nswm, cfg).verified).toBe(true);
  });

  it('tunes cross-ocean auto-delay frames across LAN and 180-250ms RTT profiles', () => {
    expect(computeNullSwarmAutoDelayTicks(40, 5)).toBe(0);
    expect(computeNullSwarmAutoDelayTicks(180, 20)).toBe(1);
    expect(computeNullSwarmAutoDelayTicks(220, 30)).toBe(2);
    expect(computeNullSwarmAutoDelayTicks(250, 80)).toBe(3);
  });

  it('passes one-call runDeterminismCheck() (replay-twice, serializeInto/deserializeInPlace & Chaos Sync-Test) and replayBugBundle() on NullSwarmSim', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    });
    const seed = 0x777123;
    const totalTicks = 180;
    const schedule = buildMultiPlayerTestSchedule(totalTicks);
    const flatCommands: NullSwarmCommand[] = [];
    for (let t = 1; t <= totalTicks; t++) {
      const list = schedule.get(t);
      if (list !== undefined) {
        flatCommands.push(...list);
      }
    }

    const encodeCfg = (c: NullSwarmConfig): Uint8Array => writeNullSwarmConfigLE(c);

    const detResult = runDeterminismCheck({
      createSim: createNullSwarmSim,
      seed,
      config: cfg,
      totalTicks,
      commands: flatCommands,
      snapshotTicks: [130],
      syncTest: { chaos: true, maxChaosFrames: 6, seed: 0x5a17c0de },
      commandComparator: nullSwarmCommandsPayloadEqual,
      encodeConfig: encodeCfg,
      encodeReplayCommandStream,
      digestSlotLabels: NULLSWARM_DIGEST_SLOT_LABELS,
    });

    expect(detResult.ok).toBe(true);
    expect(detResult.checkedInPlaceRoundTrip).toBe(true);
    expect(detResult.syncTestChecks).toBeGreaterThanOrEqual(totalTicks - 1);
    expect(detResult.syncTestReproBundle).toBeNull();

    // Verify replayBugBundle() pinpoints peer drift on NullSwarmSim
    const canonical = detResult.finalHashes;
    const driftedSlotA = {
      root: (canonical.root ^ 0x13572468) >>> 0,
      slots: [
        (canonical.slots[0] ^ 0x13572468) >>> 0,
        canonical.slots[1],
        canonical.slots[2],
        canonical.slots[3],
        canonical.slots[4],
      ] as const,
    };

    const replayDiag = replayBugBundle({
      bundle: {
        roomId: 'ns-repro-check',
        simVersion: SIM_VERSION,
        seed,
        configHex: bytesToHex(encodeCfg(cfg)),
        branchId: 0,
        currentTick: totalTicks,
        replayStreamHex: bytesToHex(encodeReplayCommandStream(flatCommands, cfg)),
        desync: {
          branchId: 0,
          tick: totalTicks,
          slotA: 1,
          slotB: 2,
          subsystem: NULLSWARM_DIGEST_SLOT_LABELS[0],
          hashesA: driftedSlotA,
          hashesB: canonical,
        },
      },
      createSim: createNullSwarmSim,
      decodeConfig: (bytes) => readNullSwarmConfigLE(bytes, 0),
      decodeReplayCommandStream,
      digestSlotLabels: NULLSWARM_DIGEST_SLOT_LABELS,
    });

    expect(replayDiag.verdict).toBe('slotA_drifted');
    expect(replayDiag.driftedSlots).toEqual([1]);
    expect(replayDiag.driftedSubsystem).toBe(NULLSWARM_DIGEST_SLOT_LABELS[0]);
    expect(digestsEqual(replayDiag.finalHashes, canonical)).toBe(true);
  });
});
