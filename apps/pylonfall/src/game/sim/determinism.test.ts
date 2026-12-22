import { describe, expect, it } from 'vitest';
import {
  replayBugBundle,
  runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import { firstDivergingDigestSlot, digestsEqual } from '@terribleturtles/ironstep/sim';
import { Timeline } from '@terribleturtles/ironstep/sim';
import { UNIT_STRIDE_BYTES, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import { bytesToHex } from '@terribleturtles/ironstep/protocol';
import {
  decodeReplayCommandStream,
  encodeReplayCommandStream,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from './codec.ts';
import {
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  LARGE_CONFIG,
  MAP_LAYOUT_OPEN,
  PRESET_STRESS,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  RULE_FLAG_NONE,
  SIM_VERSION,
  STANDARD_CONFIG,
  STRESS_CONFIG,
  SWARM_DIGEST_SLOT_LABELS,
  UNIT_KIND_BREAKER,
  UNIT_KIND_SWARMER,
  WAVE_SPAWN_BURSTS,
  createClearUnitsCmd,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createPlaceWallCmd,
  createRemoveWallCmd,
  createSpawnSwarmCmd,
  getPresetConfig,
  isCommandAllowedInConfig,
  scaleWaveGroupCount,
} from './config.ts';

const SNAPSHOT_FIXED_PREFIX_BYTES = 12 as const;
const SNAPSHOT_SCALAR_COUNT = 56 as const;
const SNAPSHOT_PRNG_SCALAR_INDEX = 52 as const;

function getSnapshotOffsets(bytes: Uint8Array): {
  readonly scalarBase: number;
  readonly tilesBase: number;
  readonly buildingsBase: number;
  readonly unitsBase: number;
  readonly portalsBase: number;
  readonly activeUnits: number;
  readonly portalCount: number;
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const versionLen = view.getUint16(6, true);
  const versionPaddedLen = (versionLen + 3) & ~3;
  const scalarBase = SNAPSHOT_FIXED_PREFIX_BYTES + versionPaddedLen;
  const width = view.getInt32(scalarBase + 2 * 4, true);
  const height = view.getInt32(scalarBase + 3 * 4, true);
  const portalCount = view.getUint32(scalarBase + 30 * 4, true);
  const turretCount = view.getUint32(scalarBase + 50 * 4, true);
  const activeUnits = view.getUint32(scalarBase + 51 * 4, true);
  const mapSize = width * height;
  const tilesBase = scalarBase + SNAPSHOT_SCALAR_COUNT * 4;
  const portalsBase = tilesBase + mapSize;
  const buildingsBase = portalsBase + portalCount * 9;
  const unitsBase = buildingsBase + mapSize * 7 + turretCount;
  return {
    scalarBase,
    tilesBase,
    buildingsBase,
    unitsBase,
    portalsBase,
    activeUnits,
    portalCount,
  };
}
import type { SwarmCommand, SwarmSimConfig } from './config.ts';
import { removeUnitSwap } from './state.ts';
import {
  SNAPSHOT_FORMAT_VERSION,
  SwarmSim,
  createSwarmSim,
  inspectSnapshotHeader,
} from './swarmSim.ts';

function buildCommandSchedule(config: SwarmSimConfig): SwarmCommand[] {
  const cx = config.width >> 1;
  const cy = config.height >> 1;
  const cmds: SwarmCommand[] = [];
  let seq = 1;

  // Tick 1: initial perimeter wave
  cmds.push(createSpawnSwarmCmd(1, seq++, 1, 350, -1, -1, UNIT_KIND_SWARMER));

  // Tick 10: intentionally insert commands out of seq order to exercise canonical sorting
  const wallRingOffsets: readonly (readonly [number, number])[] = [
    [-4, -4], [-3, -4], [-2, -4], [-1, -4], [0, -4], [1, -4], [2, -4], [3, -4], [4, -4],
    [4, -3], [4, -2], [4, -1], [4, 0], [4, 1], [4, 2], [4, 3], [4, 4],
    [-4, 4], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4],
    [-4, -3], [-4, -2], [-4, -1], [-4, 0], [-4, 1], [-4, 2], [-4, 3],
  ];
  for (let i = wallRingOffsets.length - 1; i >= 0; i--) {
    const offset = wallRingOffsets[i];
    if (offset === undefined) continue;
    cmds.push(createPlaceWallCmd(10, i + 1, (i & 1) + 1, cx + offset[0], cy + offset[1]));
  }
  seq += wallRingOffsets.length;

  // Tick 120: spawn closer assault group to test wall combat & breaching
  cmds.push(createSpawnSwarmCmd(120, seq++, 1, 120, cx - 7, cy, UNIT_KIND_BREAKER));

  // Tick 260: remove a couple of walls for refund + flow field rebuild
  cmds.push(createRemoveWallCmd(260, seq++, 2, cx + 4, cy));
  cmds.push(createRemoveWallCmd(260, seq++, 1, cx + 4, cy + 1));

  // Tick 500: patch breach & spawn another wave
  cmds.push(createPlaceWallCmd(500, seq++, 1, cx + 4, cy));
  cmds.push(createSpawnSwarmCmd(500, seq++, 2, 200, -1, -1, UNIT_KIND_SWARMER));

  // Tick 850: second close wave before the tick-1000 snapshot boundary
  cmds.push(createSpawnSwarmCmd(850, seq++, 1, 150, cx + 8, cy - 2, UNIT_KIND_SWARMER));

  // Post-snapshot commands (ticks 1001..2000)
  cmds.push(createPlaceWallCmd(1120, seq++, 1, cx - 5, cy - 1));
  cmds.push(createPlaceWallCmd(1120, seq++, 2, cx - 5, cy));
  cmds.push(createPlaceWallCmd(1120, seq++, 1, cx - 5, cy + 1));
  cmds.push(createSpawnSwarmCmd(1200, seq++, 2, 220, -1, -1, UNIT_KIND_SWARMER));
  cmds.push(createRemoveWallCmd(1480, seq++, 1, cx - 5, cy));
  cmds.push(createSpawnSwarmCmd(1650, seq, 1, 140, cx, cy + 8, UNIT_KIND_BREAKER));

  return cmds;
}

function runTicks(
  sim: SwarmSim,
  fromTick: number,
  toTick: number,
  timeline: Timeline<SwarmCommand>,
  snapshotInterval = 0,
): void {
  for (let t = fromTick; t <= toTick; t++) {
    const cmds = timeline.getCommandsForTick(t);
    sim.step(t, cmds);
    if (snapshotInterval > 0 && t % snapshotInterval === 0) {
      timeline.saveSnapshot(t, sim.serialize(), sim.hash());
    }
  }
}

describe('SwarmSim Day-1 determinism gate', () => {
  it('matches 0->2000 uninterrupted against 0->1000 -> serialize -> deserialize -> 1000->2000 across all 5 subsystems', () => {
    const seed = 0x51a4c0de;
    const config = STANDARD_CONFIG;
    const timeline = new Timeline<SwarmCommand>();
    timeline.recordCommands(buildCommandSchedule(config));

    // Reference uninterrupted run: 0 -> 2000
    const uninterrupted = createSwarmSim();
    uninterrupted.init(seed, config);
    runTicks(uninterrupted, 1, 1000, timeline);
    const uninterruptedAt1000 = uninterrupted.hash();
    runTicks(uninterrupted, 1001, 2000, timeline);
    const uninterruptedAt2000 = uninterrupted.hash();

    // Split run: 0 -> 1000 -> serialize -> fresh deserialize -> 1000 -> 2000
    const splitA = createSwarmSim();
    splitA.init(seed, config);
    runTicks(splitA, 1, 1000, timeline);
    const snapshotBytes = splitA.serialize();

    const splitB = new SwarmSim();
    splitB.deserialize(snapshotBytes);
    const restoredAt1000 = splitB.hash();

    expect(firstDivergingDigestSlot(uninterruptedAt1000, restoredAt1000)).toBeNull();
    expect(restoredAt1000).toEqual(uninterruptedAt1000);

    runTicks(splitB, 1001, 2000, timeline);
    const restoredAt2000 = splitB.hash();

    expect(firstDivergingDigestSlot(uninterruptedAt2000, restoredAt2000)).toBeNull();
    expect(digestsEqual(uninterruptedAt2000, restoredAt2000)).toBe(true);
    expect(restoredAt2000.slots[0]).toBe(uninterruptedAt2000.slots[0]);
    expect(restoredAt2000.slots[1]).toBe(uninterruptedAt2000.slots[1]);
    expect(restoredAt2000.slots[2]).toBe(uninterruptedAt2000.slots[2]);
    expect(restoredAt2000.slots[3]).toBe(uninterruptedAt2000.slots[3]);
    expect(restoredAt2000.slots[4]).toBe(uninterruptedAt2000.slots[4]);
    expect(restoredAt2000.root).toBe(uninterruptedAt2000.root);

    // Sanity-check that real simulation activity happened (not a degenerate no-op)
    const finalState = splitB.getState();
    expect(finalState.tick).toBe(2000);
    expect(finalState.activeUnits).toBeGreaterThan(500);
    expect(finalState.wallsBuilt).toBeGreaterThan(20);
    expect(finalState.wallsDestroyed).toBeGreaterThan(0);
  });

  it('matches tick-600 rewind-and-branch (branchId=1) against clean tick-0 replay', () => {
    const seed = 0x2026cafe;
    const config = STANDARD_CONFIG;
    const cx = config.width >> 1;
    const cy = config.height >> 1;

    const timeline = new Timeline<SwarmCommand>({ maxSnapshots: 16 });
    const sim = createSwarmSim();
    sim.init(seed, config);
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    // Branch 0 command history across 0..1000
    const branch0Commands: SwarmCommand[] = [
      createSpawnSwarmCmd(1, 1, 1, 250, -1, -1, UNIT_KIND_SWARMER),
      createPlaceWallCmd(40, 2, 1, cx - 3, cy - 3),
      createPlaceWallCmd(40, 3, 1, cx - 2, cy - 3),
      createPlaceWallCmd(40, 4, 1, cx - 1, cy - 3),
      createSpawnSwarmCmd(320, 5, 2, 180, cx + 10, cy, UNIT_KIND_SWARMER),
      createPlaceWallCmd(520, 6, 1, cx + 3, cy - 1),
      createPlaceWallCmd(520, 7, 1, cx + 3, cy),
      createPlaceWallCmd(520, 8, 1, cx + 3, cy + 1),
      createSpawnSwarmCmd(580, 9, 1, 90, cx - 9, cy + 2, UNIT_KIND_BREAKER),
      // Future commands (> 600) that will be pruned when branching at tick 600
      createPlaceWallCmd(640, 10, 1, cx, cy + 4),
      createSpawnSwarmCmd(750, 11, 2, 300, -1, -1, UNIT_KIND_SWARMER),
      createRemoveWallCmd(900, 12, 1, cx + 3, cy),
    ];
    for (const cmd of branch0Commands) {
      expect(timeline.acceptCommand(0, cmd)).toBe(true);
    }

    // Save snapshots every 250 ticks (250, 500, 750, 1000) so tick 600 tests snapshot(500) + delta(501..600)
    runTicks(sim, 1, 1000, timeline, 250);
    const branch0HashAt1000 = sim.hash();

    // Rewind and branch at tick 600 -> branchId becomes 1
    const plan = timeline.branchAt(600);
    expect(plan.branchId).toBe(1);
    expect(timeline.branchId).toBe(1);
    expect(plan.baseSnapshot?.tick).toBe(500);
    expect(plan.replayFromTick).toBe(501);
    expect(plan.replayToTick).toBe(600);

    // Stale branch-0 packets must be rejected
    expect(
      timeline.acceptCommand(0, createSpawnSwarmCmd(605, 99, 1, 50)),
    ).toBe(false);

    // Restore base snapshot at tick 500, tag branchId=1, and replay delta 501..600
    expect(plan.baseSnapshot).not.toBeNull();
    if (plan.baseSnapshot !== null) {
      sim.deserialize(plan.baseSnapshot.bytes);
    }
    sim.setBranchId(plan.branchId);
    runTicks(sim, plan.replayFromTick, plan.replayToTick, timeline);
    expect(sim.getTick()).toBe(600);
    expect(sim.getBranchId()).toBe(1);

    // Issue divergent branch-1 commands after tick 600 and advance to tick 1200
    const branch1NewCommands: SwarmCommand[] = [
      createPlaceWallCmd(610, 20, 1, cx - 3, cy),
      createPlaceWallCmd(610, 21, 1, cx - 3, cy + 1),
      createSpawnSwarmCmd(650, 22, 2, 140, cx, cy - 10, UNIT_KIND_BREAKER),
      createRemoveWallCmd(820, 23, 1, cx - 3, cy - 3),
      createSpawnSwarmCmd(950, 24, 1, 200, -1, -1, UNIT_KIND_SWARMER),
    ];
    for (const cmd of branch1NewCommands) {
      expect(timeline.acceptCommand(1, cmd)).toBe(true);
    }
    runTicks(sim, 601, 1200, timeline, 250);
    const branchedHashAt1200 = sim.hash();

    // Clean replay from tick 0 using the flattened active-branch command log
    const cleanTimeline = new Timeline<SwarmCommand>();
    cleanTimeline.recordCommands(timeline.getAllCommands());
    const cleanReplay = createSwarmSim();
    cleanReplay.init(seed, config);
    runTicks(cleanReplay, 1, 1000, cleanTimeline);
    const cleanAt1000 = cleanReplay.hash();
    // Branch 1 must have actually diverged from Branch 0 by tick 1000
    expect(digestsEqual(branch0HashAt1000, cleanAt1000)).toBe(false);

    runTicks(cleanReplay, 1001, 1200, cleanTimeline);
    const cleanHashAt1200 = cleanReplay.hash();

    expect(firstDivergingDigestSlot(branchedHashAt1200, cleanHashAt1200)).toBeNull();
    expect(branchedHashAt1200).toEqual(cleanHashAt1200);
  });

  it('runs 5,000 units on 128x128 well under 50 ms/tick (target < 15 ms)', () => {
    const config: SwarmSimConfig = {
      ...LARGE_CONFIG,
      initialSwarmCount: 5000,
    };
    const sim = createSwarmSim();
    sim.init(0xbeef1234, config);

    // Place a short defensive wall arc so collision & flow routing are active
    const cx = config.width >> 1;
    const cy = config.height >> 1;
    const setupWalls: SwarmCommand[] = [];
    for (let dx = -5; dx <= 5; dx++) {
      setupWalls.push(createPlaceWallCmd(1, dx + 6, 1, cx + dx, cy - 5));
    }
    sim.step(1, setupWalls);
    expect(sim.getActiveUnits()).toBe(5000);

    // Warm up JIT
    const empty: readonly SwarmCommand[] = [];
    for (let t = 2; t <= 16; t++) {
      sim.step(t, empty);
    }

    const measuredTicks = 60;
    let maxTickMs = 0;
    const startMs = performance.now();
    for (let t = 17; t < 17 + measuredTicks; t++) {
      const t0 = performance.now();
      sim.step(t, empty);
      const dt = performance.now() - t0;
      if (dt > maxTickMs) {
        maxTickMs = dt;
      }
    }
    const elapsedMs = performance.now() - startMs;
    const avgMsPerTick = elapsedMs / measuredTicks;

    expect(sim.getActiveUnits()).toBe(5000);
    if (process.env.CI !== 'true') {
      expect(avgMsPerTick).toBeLessThan(15);
      expect(maxTickMs).toBeLessThan(50);
    }

    // Verify snapshot round-trip at 5,000 units is compact and exact
    const snapStart = performance.now();
    const bytes = sim.serialize();
    const restored = new SwarmSim();
    restored.deserialize(bytes);
    const roundTripMs = performance.now() - snapStart;

    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);
    expect(bytes.byteLength).toBeLessThan(320 * 1024);
    if (process.env.CI !== 'true') {
      expect(roundTripMs).toBeLessThan(50);
    }
  });

  it('breaches a completely sealed wall perimeter and recomputes flow cleanly', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: 2000,
      wallMaxHp: 60,
    };
    const sim = createSwarmSim();
    sim.init(0x4242, config);

    const cx = config.width >> 1;
    const cy = config.height >> 1;
    const cmds: SwarmCommand[] = [];
    let seq = 1;
    // Complete 7x7 sealed wall ring around the 3x3 Core
    for (let d = -3; d <= 3; d++) {
      cmds.push(createPlaceWallCmd(1, seq++, 1, cx + d, cy - 3));
      cmds.push(createPlaceWallCmd(1, seq++, 1, cx + d, cy + 3));
    }
    for (let d = -2; d <= 2; d++) {
      cmds.push(createPlaceWallCmd(1, seq++, 1, cx - 3, cy + d));
      cmds.push(createPlaceWallCmd(1, seq++, 1, cx + 3, cy + d));
    }
    cmds.push(createSpawnSwarmCmd(1, seq, 1, 60, cx - 5, cy, UNIT_KIND_BREAKER));
    sim.step(1, cmds);

    expect(sim.getState().wallsBuilt).toBe(24);
    expect(sim.getState().buildings[(cy - 3) * config.width + cx]).toBe(BUILDING_WALL);

    const empty: readonly SwarmCommand[] = [];
    for (let t = 2; t <= 160; t++) {
      sim.step(t, empty);
    }

    const st = sim.getState();
    expect(st.wallsDestroyed).toBeGreaterThan(0);

    // Snapshot immediately after breach must match flow field bit-for-bit
    const cloned = new SwarmSim();
    cloned.deserialize(sim.serialize());
    expect(firstDivergingDigestSlot(sim.hash(), cloned.hash())).toBeNull();
  });

  it('packs 24-byte render frames with dirty-versioned world deltas and swap-remove safety', () => {
    const sim = createSwarmSim();
    sim.init(0x7777, STANDARD_CONFIG);
    sim.setBranchId(3);

    sim.step(1, [createSpawnSwarmCmd(1, 1, 1, 10, 20, 20, UNIT_KIND_SWARMER)]);
    sim.step(2, []);

    const buf = new ArrayBuffer(STANDARD_CONFIG.maxUnits * UNIT_STRIDE_BYTES);
    const meta1 = sim.packRenderFrame(buf, 0);
    expect(meta1.tick).toBe(2);
    expect(meta1.branchId).toBe(3);
    expect(meta1.activeUnits).toBe(10);
    expect(meta1.worldDelta).not.toBeNull();
    expect(meta1.worldDelta?.worldVersion).toBe(meta1.worldVersion);

    // Unchanged worldVersion emits null worldDelta
    const meta2 = sim.packRenderFrame(buf, meta1.worldVersion);
    expect(meta2.worldDelta).toBeNull();

    // Verify packed words match SoA prev/curr coordinates
    const st = sim.getState();
    const view = new Int32Array(buf, 0, meta1.activeUnits * UNIT_STRIDE_I32);
    for (let i = 0; i < meta1.activeUnits; i++) {
      const base = i * UNIT_STRIDE_I32;
      expect(view[base]).toBe(st.prevX[i]);
      expect(view[base + 1]).toBe(st.prevY[i]);
      expect(view[base + 2]).toBe(st.currX[i]);
      expect(view[base + 3]).toBe(st.currY[i]);
    }

    // Verify swap-remove moves prevX/prevY together with currX/currY (zero interpolation ghost)
    const lastIdx = st.activeUnits - 1;
    const expectedPrevX = st.prevX[lastIdx];
    const expectedPrevY = st.prevY[lastIdx];
    const expectedCurrX = st.currX[lastIdx];
    const expectedCurrY = st.currY[lastIdx];
    removeUnitSwap(st, 2);
    expect(st.activeUnits).toBe(9);
    expect(st.prevX[2]).toBe(expectedPrevX);
    expect(st.prevY[2]).toBe(expectedPrevY);
    expect(st.currX[2]).toBe(expectedCurrX);
    expect(st.currY[2]).toBe(expectedCurrY);

    // Undersized buffer fails loudly
    expect(() => sim.packRenderFrame(new ArrayBuffer(16), 0)).toThrow(RangeError);

    // Clear units command resets active count cleanly
    sim.step(3, [createClearUnitsCmd(3, 1, 1)]);
    expect(sim.getActiveUnits()).toBe(0);
  });

  it('supports 192x192 stress preset and fails loudly on invalid snapshots', () => {
    const stressCfg = getPresetConfig(PRESET_STRESS);
    expect(stressCfg).toBe(STRESS_CONFIG);
    expect(stressCfg.width).toBe(192);
    expect(stressCfg.height).toBe(192);
    expect(stressCfg.maxUnits).toBe(16384);

    const sim = createSwarmSim();
    sim.init(0x9999, stressCfg);
    sim.step(1, [createSpawnSwarmCmd(1, 1, 1, 500)]);
    for (let t = 2; t <= 10; t++) {
      sim.step(t, []);
    }

    const bytes = sim.serialize();
    const copy = new SwarmSim();
    copy.deserialize(bytes);
    expect(firstDivergingDigestSlot(sim.hash(), copy.hash())).toBeNull();

    // Corrupt magic
    const badMagic = bytes.slice();
    badMagic[0] = (badMagic[0] ?? 0) ^ 0xff;
    expect(() => new SwarmSim().deserialize(badMagic)).toThrow(/magic/i);

    // Corrupt formatVersion
    const badFormat = bytes.slice();
    badFormat[4] = 99;
    expect(() => new SwarmSim().deserialize(badFormat)).toThrow(/formatVersion/i);

    // Truncated payload
    const truncated = bytes.slice(0, bytes.byteLength - 10);
    expect(() => new SwarmSim().deserialize(truncated)).toThrow(/length/i);
  });

  it('pre-validates all-zero PRNG and mismatched turret counts in deserialize() without mutating prior state', () => {
    // Prepare a snapshot containing a live Pulse turret
    const srcSim = createSwarmSim();
    srcSim.init(0x1234, STANDARD_CONFIG);
    const cx = STANDARD_CONFIG.width >> 1;
    const cy = STANDARD_CONFIG.height >> 1;
    const turretX = cx + 4;
    const turretY = cy;
    srcSim.step(1, [
      createPlaceBuildingCmd(1, 1, 1, turretX, turretY, BUILDING_TURRET_PULSE),
    ]);
    srcSim.step(2, []);
    expect(srcSim.getState().turretCount).toBe(1);
    const validSnap = srcSim.serialize();

    // Target sim holds distinct state that must remain untouched if deserialize() fails
    const existingSim = createSwarmSim();
    existingSim.init(0x55aa, STANDARD_CONFIG);
    existingSim.step(1, [createSpawnSwarmCmd(1, 1, 1, 25, cx - 6, cy, UNIT_KIND_SWARMER)]);
    existingSim.step(2, []);
    const hashBefore = existingSim.hash();
    const tickBefore = existingSim.getTick();
    const unitsBefore = existingSim.getActiveUnits();

    const { scalarBase, buildingsBase } = getSnapshotOffsets(validSnap);

    // 1. Corrupt all 4 PRNG words to 0 -> must reject with RangeError and preserve existingSim
    const zeroPrngSnap = validSnap.slice();
    const prngView = new DataView(
      zeroPrngSnap.buffer,
      zeroPrngSnap.byteOffset,
      zeroPrngSnap.byteLength,
    );
    for (let i = 0; i < 4; i++) {
      prngView.setUint32(scalarBase + (SNAPSHOT_PRNG_SCALAR_INDEX + i) * 4, 0, true);
    }
    expect(() => existingSim.deserialize(zeroPrngSnap)).toThrow(RangeError);
    expect(existingSim.hash()).toEqual(hashBefore);
    expect(existingSim.getTick()).toBe(tickBefore);
    expect(existingSim.getActiveUnits()).toBe(unitsBefore);

    // 2. Corrupt the turret tile in buildings payload to a Wall without changing byteLength
    //    -> pre-validation catches turretCount mismatch BEFORE mutating existingSim
    const badTurretSnap = validSnap.slice();
    const turretCell = turretY * STANDARD_CONFIG.width + turretX;
    expect(badTurretSnap[buildingsBase + turretCell]).toBe(BUILDING_TURRET_PULSE);
    badTurretSnap[buildingsBase + turretCell] = BUILDING_WALL;
    expect(() => existingSim.deserialize(badTurretSnap)).toThrow(/turretCount mismatch/i);
    expect(existingSim.hash()).toEqual(hashBefore);
    expect(existingSim.getTick()).toBe(tickBefore);
    expect(existingSim.getActiveUnits()).toBe(unitsBefore);
  });

  it('restores cross-dimension snapshots cleanly in both directions (128x128 <-> 192x192)', () => {
    const stdSim = createSwarmSim();
    stdSim.init(0xa11ce, STANDARD_CONFIG);
    stdSim.step(1, [createSpawnSwarmCmd(1, 1, 1, 80, -1, -1, UNIT_KIND_SWARMER)]);
    stdSim.step(2, []);
    const stdSnap = stdSim.serialize();
    const stdHash = stdSim.hash();

    const stressSim = createSwarmSim();
    stressSim.init(0xb0b, STRESS_CONFIG);
    stressSim.step(1, [createSpawnSwarmCmd(1, 1, 1, 120, -1, -1, UNIT_KIND_BREAKER)]);
    stressSim.step(2, []);
    const stressSnap = stressSim.serialize();
    const stressHash = stressSim.hash();

    // Deserialize 192x192 snapshot into an existing 128x128 sim instance
    stdSim.deserialize(stressSnap);
    expect(stdSim.getState().width).toBe(STRESS_CONFIG.width);
    expect(stdSim.getState().height).toBe(STRESS_CONFIG.height);
    expect(stdSim.getState().maxUnits).toBe(STRESS_CONFIG.maxUnits);
    expect(firstDivergingDigestSlot(stdSim.hash(), stressHash)).toBeNull();

    // Step both forward to verify derived flow/spatial/power buffers resized cleanly
    stdSim.step(3, []);
    stressSim.step(3, []);
    expect(firstDivergingDigestSlot(stdSim.hash(), stressSim.hash())).toBeNull();

    // Deserialize 128x128 snapshot back into the 192x192 sim instance
    stdSim.deserialize(stdSnap);
    expect(stdSim.getState().width).toBe(STANDARD_CONFIG.width);
    expect(stdSim.getState().height).toBe(STANDARD_CONFIG.height);
    expect(stdSim.getState().maxUnits).toBe(STANDARD_CONFIG.maxUnits);
    expect(firstDivergingDigestSlot(stdSim.hash(), stdHash)).toBeNull();
  });

  it('enforces createCompetitiveConfig debug-command blocking, unsigned >>> 0 command factories, and full 25-field config + seed hashing', () => {
    expect(STANDARD_CONFIG.rulesFlags).toBe(RULE_FLAG_ALLOW_DEBUG_COMMANDS);
    expect(LARGE_CONFIG.rulesFlags).toBe(RULE_FLAG_ALLOW_DEBUG_COMMANDS);
    expect(STRESS_CONFIG.rulesFlags).toBe(RULE_FLAG_ALLOW_DEBUG_COMMANDS);
    expect(STANDARD_CONFIG.playerCount).toBe(1);

    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, 4);
    expect(compCfg.rulesFlags).toBe(RULE_FLAG_NONE);
    expect(compCfg.playerCount).toBe(4);
    expect(() => createCompetitiveConfig(STANDARD_CONFIG, 0)).toThrow(RangeError);
    expect(() => createCompetitiveConfig(STANDARD_CONFIG, 9)).toThrow(RangeError);

    expect(isCommandAllowedInConfig(STANDARD_CONFIG, CMD_SPAWN_SWARM)).toBe(true);
    expect(isCommandAllowedInConfig(STANDARD_CONFIG, CMD_CLEAR_UNITS)).toBe(true);
    expect(isCommandAllowedInConfig(compCfg, CMD_PLACE_BUILDING)).toBe(true);
    expect(isCommandAllowedInConfig(compCfg, CMD_REMOVE_BUILDING)).toBe(true);
    expect(isCommandAllowedInConfig(compCfg, CMD_SPAWN_SWARM)).toBe(false);
    expect(isCommandAllowedInConfig(compCfg, CMD_CLEAR_UNITS)).toBe(false);

    // Command factories normalize high-bit unsigned tick/seq/playerId via >>> 0
    const highBitCmd = createPlaceWallCmd(0x80000005, 0xffffffff, 2, 10, 12);
    expect(highBitCmd.tick).toBe(0x80000005);
    expect(highBitCmd.seq).toBe(0xffffffff);
    expect(highBitCmd.playerId).toBe(2);

    // Competitive SwarmSim.step() rejects injected debug spawn/clear commands while allowing builds
    const sim = createSwarmSim();
    sim.init(0x7711, compCfg);
    const cx = compCfg.width >> 1;
    const cy = compCfg.height >> 1;
    sim.step(1, [
      createPlaceWallCmd(1, 0, 1, cx + 4, cy),
      createSpawnSwarmCmd(1, 1, 1, 200, -1, -1, UNIT_KIND_SWARMER),
    ]);
    expect(sim.getState().wallsBuilt).toBe(1);
    expect(sim.getActiveUnits()).toBe(0);

    // Every single SwarmSimConfig field + seed must alter SwarmSim.hash().root
    const baseSim = createSwarmSim();
    baseSim.init(101, STANDARD_CONFIG);
    const baseRoot = baseSim.hash().root;

    const diffSeedSim = createSwarmSim();
    diffSeedSim.init(102, STANDARD_CONFIG);
    expect(diffSeedSim.hash().root).not.toBe(baseRoot);

    const singleFieldVariants: readonly SwarmSimConfig[] = [
      { ...STANDARD_CONFIG, width: 84 },
      { ...STANDARD_CONFIG, height: 84 },
      { ...STANDARD_CONFIG, maxUnits: 4096 },
      { ...STANDARD_CONFIG, presetId: 7 },
      { ...STANDARD_CONFIG, coreHalfExtent: 2 },
      { ...STANDARD_CONFIG, startingCredits: 501 },
      { ...STANDARD_CONFIG, wallBuildCost: 11 },
      { ...STANDARD_CONFIG, wallRefundCredits: 6 },
      { ...STANDARD_CONFIG, wallMaxHp: 121 },
      { ...STANDARD_CONFIG, coreMaxHp: 5001 },
      { ...STANDARD_CONFIG, passiveIncomePerSec: 5 },
      { ...STANDARD_CONFIG, unitSpeedQ10: 155 },
      { ...STANDARD_CONFIG, unitMaxHp: 41 },
      { ...STANDARD_CONFIG, unitAttackDamage: 13 },
      { ...STANDARD_CONFIG, unitAttackCooldownTicks: 11 },
      { ...STANDARD_CONFIG, steeringKeepQ10: 700 },
      { ...STANDARD_CONFIG, separationRadiusQ10: 700 },
      { ...STANDARD_CONFIG, separationWeightQ10: 400 },
      { ...STANDARD_CONFIG, separationMaxNeighbors: 5 },
      { ...STANDARD_CONFIG, unitCollisionRadiusQ10: 200 },
      { ...STANDARD_CONFIG, initialSwarmCount: 1 },
      { ...STANDARD_CONFIG, waveDirectorEnabled: false },
      { ...STANDARD_CONFIG, mapLayoutId: MAP_LAYOUT_OPEN },
      { ...STANDARD_CONFIG, rulesFlags: RULE_FLAG_NONE },
      { ...STANDARD_CONFIG, playerCount: 2 },
    ];
    expect(singleFieldVariants.length).toBe(25);
    for (const variant of singleFieldVariants) {
      const s = createSwarmSim();
      s.init(101, variant);
      expect(s.hash().root).not.toBe(baseRoot);
    }
  });

  it('validates Snapshot v7 headers via 0-sim inspectSnapshotHeader and rejects 0-HP zombie units, invalid IDs, bad Core bounds/HP, and bad portalFrontMask without mutating state', () => {
    const srcSim = createSwarmSim();
    const comp4 = createCompetitiveConfig(STANDARD_CONFIG, 4);
    srcSim.init(0x3060, comp4);
    // Advance past Wave 2 Burst 1 (tick 600) so live units & portals exist in competitive mode
    for (let t = 1; t <= 605; t++) {
      srcSim.step(t, []);
    }
    expect(srcSim.getActiveUnits()).toBeGreaterThan(0);
    const validSnap = srcSim.serialize();

    const header = inspectSnapshotHeader(validSnap);
    expect(header.formatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(header.formatVersion).toBe(7);
    expect(header.seed).toBe(0x3060);
    expect(header.tick).toBe(605);
    expect(header.config).toEqual(comp4);
    expect(header.expectedByteLength).toBe(validSnap.byteLength);
    expect(header.activeUnits).toBe(srcSim.getActiveUnits());
    expect(header.portalCount).toBeGreaterThan(0);

    // Prepare target sim whose state must remain completely untouched across every failed deserialize()
    const targetSim = createSwarmSim();
    targetSim.init(0x9988, STANDARD_CONFIG);
    targetSim.step(1, [createSpawnSwarmCmd(1, 1, 1, 12)]);
    const hashBefore = targetSim.hash();
    const tickBefore = targetSim.getTick();

    const offsets = getSnapshotOffsets(validSnap);
    const assertRejectedWithoutMutation = (mutator: (buf: Uint8Array, view: DataView) => void): void => {
      const copy = validSnap.slice();
      const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
      mutator(copy, view);
      expect(() => targetSim.deserialize(copy)).toThrow();
      expect(targetSim.hash()).toEqual(hashBefore);
      expect(targetSim.getTick()).toBe(tickBefore);
    };

    // 1. 0-HP untargetable zombie unit (hp[0] = 0 while activeUnits > 0)
    assertRejectedWithoutMutation((_buf, view) => {
      const hpOff = offsets.unitsBase + offsets.activeUnits * 24;
      view.setUint16(hpOff, 0, true);
    });

    // 2. Out-of-bounds coreTileX (scalar index 27)
    assertRejectedWithoutMutation((_buf, view) => {
      view.setInt32(offsets.scalarBase + 27 * 4, 0, true);
    });

    // 3. Invalid coreHp > coreMaxHp (scalar index 34)
    assertRejectedWithoutMutation((_buf, view) => {
      view.setInt32(offsets.scalarBase + 34 * 4, comp4.coreMaxHp + 1, true);
    });

    // 4. Invalid tile ID (255)
    assertRejectedWithoutMutation((buf) => {
      buf[offsets.tilesBase] = 255;
    });

    // 5. Invalid building ID (250)
    assertRejectedWithoutMutation((buf) => {
      buf[offsets.buildingsBase] = 250;
    });

    // 6. Invalid unit kind ID (99)
    assertRejectedWithoutMutation((buf) => {
      const kindOff = offsets.unitsBase + offsets.activeUnits * 28;
      buf[kindOff] = 99;
    });

    // 7. Invalid portalFrontMask (0 and unknown bit 0x80)
    assertRejectedWithoutMutation((buf) => {
      const maskOff = offsets.portalsBase + offsets.portalCount * 8;
      buf[maskOff] = 0;
    });
    assertRejectedWithoutMutation((buf) => {
      const maskOff = offsets.portalsBase + offsets.portalCount * 8;
      buf[maskOff] = 0x80;
    });
  });

  it('scales wave bursts deterministically by playerCount (1P identity vs 2P/4P/8P) and preserves snapshot round-trip parity', () => {
    const seed = 0x52d00001;
    const burst0 = WAVE_SPAWN_BURSTS[0];
    expect(burst0).toBeDefined();
    if (burst0 === undefined) return;
    const baseBurst0Count = burst0.groups.reduce((acc, g) => acc + g.count, 0);

    const runToTick = (playerCount: number, endTick: number): SwarmSim => {
      const sim = createSwarmSim();
      const cfg = createCompetitiveConfig(STANDARD_CONFIG, playerCount);
      sim.init(seed, cfg);
      for (let t = 1; t <= endTick; t++) {
        sim.step(t, []);
      }
      return sim;
    };

    // Burst 0 at tick 600 spawns exact scaled group counts across 1P, 2P, 4P, and 8P
    const sim1 = runToTick(1, burst0.triggerTick);
    const sim2 = runToTick(2, burst0.triggerTick);
    const sim4 = runToTick(4, burst0.triggerTick);
    const sim8 = runToTick(8, burst0.triggerTick);

    expect(sim1.getState().totalSpawned).toBe(baseBurst0Count);
    expect(sim2.getState().totalSpawned).toBe(scaleWaveGroupCount(baseBurst0Count, 2));
    expect(sim4.getState().totalSpawned).toBe(scaleWaveGroupCount(baseBurst0Count, 4));
    expect(sim8.getState().totalSpawned).toBe(scaleWaveGroupCount(baseBurst0Count, 8));
    expect(sim2.getState().totalSpawned).toBeGreaterThan(sim1.getState().totalSpawned);
    expect(sim4.getState().totalSpawned).toBeGreaterThan(sim2.getState().totalSpawned);
    expect(sim8.getState().totalSpawned).toBeGreaterThan(sim4.getState().totalSpawned);

    // 4P and 8P snapshot round-trip across multiple wave bursts matches uninterrupted runs bit-for-bit
    for (const playerCount of [4, 8] as const) {
      const cfg = createCompetitiveConfig(STANDARD_CONFIG, playerCount);
      const uninterrupted = createSwarmSim();
      uninterrupted.init(seed, cfg);
      for (let t = 1; t <= 1500; t++) {
        uninterrupted.step(t, []);
      }

      const splitA = createSwarmSim();
      splitA.init(seed, cfg);
      for (let t = 1; t <= 750; t++) {
        splitA.step(t, []);
      }
      const snapBytes = splitA.serialize();

      const splitB = new SwarmSim();
      splitB.deserialize(snapBytes);
      expect(firstDivergingDigestSlot(splitA.hash(), splitB.hash())).toBeNull();

      for (let t = 751; t <= 1500; t++) {
        splitB.step(t, []);
      }
      expect(firstDivergingDigestSlot(uninterrupted.hash(), splitB.hash())).toBeNull();
      expect(digestsEqual(uninterrupted.hash(), splitB.hash())).toBe(true);
      expect(splitB.getState().totalSpawned).toBe(uninterrupted.getState().totalSpawned);
    }
  });

  it('passes one-call runDeterminismCheck() and replayBugBundle() peer-drift diagnosis on SwarmSim', () => {
    const seed = 0x51a4c0de;
    const config = STANDARD_CONFIG;
    const commands = buildCommandSchedule(config);

    const detResult = runDeterminismCheck({
      createSim: createSwarmSim,
      seed,
      config,
      totalTicks: 600,
      commands,
      snapshotTicks: [300],
      digestSlotLabels: SWARM_DIGEST_SLOT_LABELS,
    });
    expect(detResult.ok).toBe(true);
    expect(detResult.checkedInPlaceRoundTrip).toBe(false);
    expect(detResult.snapshotTicksChecked).toEqual([300]);

    const cfgBytes = writeSwarmConfigLE(config);
    const streamBytes = encodeReplayCommandStream(
      commands.filter((c) => c.tick <= 600),
      config,
    );
    const canonical = detResult.finalHashes;
    const driftedPeer = {
      root: (canonical.root ^ 0x0000cafe) >>> 0,
      slots: [
        canonical.slots[0],
        canonical.slots[1],
        (canonical.slots[2] ^ 0x0000cafe) >>> 0,
        canonical.slots[3],
        canonical.slots[4],
      ] as const,
    };

    const replayDiag = replayBugBundle({
      bundle: {
        roomId: 'pylon-repro-check',
        simVersion: SIM_VERSION,
        seed,
        configHex: bytesToHex(cfgBytes),
        branchId: 0,
        currentTick: 600,
        replayStreamHex: bytesToHex(streamBytes),
        desync: {
          branchId: 0,
          tick: 600,
          slotA: 1,
          slotB: 2,
          subsystem: 'economy',
          hashesA: canonical,
          hashesB: driftedPeer,
        },
      },
      createSim: createSwarmSim,
      decodeConfig: (bytes) => readSwarmConfigLE(bytes, 0),
      decodeReplayCommandStream,
      digestSlotLabels: SWARM_DIGEST_SLOT_LABELS,
    });
    expect(replayDiag.verdict).toBe('slotB_drifted');
    expect(replayDiag.driftedSlots).toEqual([2]);
    expect(replayDiag.driftedSubsystem).toBe('economy');
    expect(digestsEqual(replayDiag.finalHashes, canonical)).toBe(true);
  });
});
