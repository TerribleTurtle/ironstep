import { describe, expect, it } from 'vitest';
import { firstDivergingDigestSlot, digestsEqual } from '@terribleturtles/ironstep/sim';
import { FX_STRIDE_I32, UNIT_STRIDE_BYTES } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  COMBAT_TUNING,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_KILL_POP,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SPAWN_FRONT_EDGES,
  STANDARD_CONFIG,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE_RICH,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  WAVE_PHASE_COUNT,
  WAVE_PHASE_DEFS,
  WAVE_SPAWN_BURSTS,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getNextWavePhaseStartTick,
  getWavePhaseById,
  getWavePhaseForTick,
} from './config.ts';
import type { PlaceableBuildingId, SwarmCommand, SwarmSimConfig } from './config.ts';
import { formatMatchClock } from './hudFormat.ts';
import { pushFxEvent, rebuildTopology, resetTickFx } from './state.ts';
import { SwarmSim, createSwarmSim } from './swarmSim.ts';

interface DefensePlacement {
  readonly dx: number;
  readonly dy: number;
  readonly id: PlaceableBuildingId;
}

const MATCH_FIXTURES = {
  seed: 0x21c0cafe,
  defeatSeed: 0x21c0dead,
  playerId: 1,
  fortressCredits: 15000,
  defeatCoreHp: 300,
  defeatSwarmCount: 160,
  defeatSpawnOffsetX: 6,
  defeatSnapshotTick: 10,
  defeatMaxTicks: 400,
  postDefeatExtraTicks: 1000,
  arenaClearRadius: 12,
  checkpoints: [1500, 3000, 4800] as const,
  expectedPhaseKeys: ['calm', 'scout', 'armored', 'probe', 'climax'] as const,
  expectedClockSamples: [
    [0, '0:00'],
    [900, '0:45'],
    [2700, '2:15'],
    [4500, '3:45'],
    [5400, '4:30'],
    [6000, '5:00'],
  ] as const,
  minKillsFullMatch: 800,
  fullMatchTimeoutMs: 30_000,
  reinforceTick: 2600,
  pylonRebuildTick: 4400,
  pylonRebuildDelayTicks: 20,
  rebuildTileDx: 7,
  rebuildTileDy: -1,
  snapshotPrefixBytes: 20,
  matchStatusScalarIndex: 39,
  scalarByteStride: 4,
  corruptMatchStatus: 99,
  twoFrontEdgeCount: 2,
  allFrontEdgeCount: 4,
  defenseLayout: [
    // Inner Relay Pylon ring (distance 5 from Core = exact Core relayRangeTiles)
    { dx: 5, dy: 0, id: BUILDING_PYLON },
    { dx: -5, dy: 0, id: BUILDING_PYLON },
    { dx: 0, dy: 5, id: BUILDING_PYLON },
    { dx: 0, dy: -5, id: BUILDING_PYLON },
    // Mixed turret battery covering all 4 quadrants (within Core/Pylon power range)
    { dx: 4, dy: -2, id: BUILDING_TURRET_MORTAR },
    { dx: 4, dy: 2, id: BUILDING_TURRET_MORTAR },
    { dx: -4, dy: -2, id: BUILDING_TURRET_MORTAR },
    { dx: -4, dy: 2, id: BUILDING_TURRET_MORTAR },
    { dx: 2, dy: -4, id: BUILDING_TURRET_MORTAR },
    { dx: -2, dy: -4, id: BUILDING_TURRET_MORTAR },
    { dx: 2, dy: 4, id: BUILDING_TURRET_MORTAR },
    { dx: -2, dy: 4, id: BUILDING_TURRET_MORTAR },
    { dx: 5, dy: -3, id: BUILDING_TURRET_LASER },
    { dx: 5, dy: 3, id: BUILDING_TURRET_LASER },
    { dx: -5, dy: -3, id: BUILDING_TURRET_LASER },
    { dx: -5, dy: 3, id: BUILDING_TURRET_LASER },
    { dx: 3, dy: -5, id: BUILDING_TURRET_LASER },
    { dx: -3, dy: 5, id: BUILDING_TURRET_LASER },
    { dx: 6, dy: 0, id: BUILDING_TURRET_GATLING },
    { dx: -6, dy: 0, id: BUILDING_TURRET_GATLING },
    { dx: 0, dy: 6, id: BUILDING_TURRET_GATLING },
    { dx: 0, dy: -6, id: BUILDING_TURRET_GATLING },
    { dx: 4, dy: -4, id: BUILDING_TURRET_ARC },
    { dx: -4, dy: -4, id: BUILDING_TURRET_ARC },
    { dx: 4, dy: 4, id: BUILDING_TURRET_ARC },
    { dx: -4, dy: 4, id: BUILDING_TURRET_ARC },
    { dx: 3, dy: -2, id: BUILDING_TURRET_PULSE },
    { dx: -3, dy: 2, id: BUILDING_TURRET_PULSE },
    { dx: 2, dy: 3, id: BUILDING_TURRET_PULSE },
    { dx: -2, dy: -3, id: BUILDING_TURRET_PULSE },
    // Protective corner walls
    { dx: 7, dy: -1, id: BUILDING_WALL },
    { dx: 7, dy: 1, id: BUILDING_WALL },
    { dx: -7, dy: -1, id: BUILDING_WALL },
    { dx: -7, dy: 1, id: BUILDING_WALL },
    { dx: -1, dy: 7, id: BUILDING_WALL },
    { dx: 1, dy: 7, id: BUILDING_WALL },
    { dx: -1, dy: -7, id: BUILDING_WALL },
    { dx: 1, dy: -7, id: BUILDING_WALL },
  ] satisfies readonly DefensePlacement[],
  reinforceLayout: [
    { dx: 6, dy: -4, id: BUILDING_TURRET_MORTAR },
    { dx: -6, dy: 4, id: BUILDING_TURRET_MORTAR },
    { dx: 6, dy: 2, id: BUILDING_TURRET_MORTAR },
    { dx: -6, dy: -2, id: BUILDING_TURRET_MORTAR },
    { dx: 2, dy: -6, id: BUILDING_TURRET_MORTAR },
    { dx: -2, dy: 6, id: BUILDING_TURRET_MORTAR },
    { dx: 6, dy: 4, id: BUILDING_TURRET_LASER },
    { dx: -6, dy: -4, id: BUILDING_TURRET_LASER },
    { dx: 4, dy: -6, id: BUILDING_TURRET_LASER },
    { dx: -4, dy: 6, id: BUILDING_TURRET_LASER },
    { dx: 4, dy: 6, id: BUILDING_TURRET_LASER },
    { dx: -4, dy: -6, id: BUILDING_TURRET_LASER },
    { dx: 7, dy: -3, id: BUILDING_TURRET_LASER },
    { dx: -7, dy: 3, id: BUILDING_TURRET_LASER },
    { dx: 3, dy: 7, id: BUILDING_TURRET_LASER },
    { dx: -3, dy: -7, id: BUILDING_TURRET_LASER },
    { dx: 7, dy: 3, id: BUILDING_TURRET_LASER },
    { dx: -7, dy: -3, id: BUILDING_TURRET_LASER },
    { dx: -3, dy: 7, id: BUILDING_TURRET_LASER },
    { dx: 3, dy: -7, id: BUILDING_TURRET_LASER },
    { dx: 6, dy: -2, id: BUILDING_TURRET_GATLING },
    { dx: -6, dy: 2, id: BUILDING_TURRET_GATLING },
    { dx: 2, dy: 6, id: BUILDING_TURRET_GATLING },
    { dx: -2, dy: -6, id: BUILDING_TURRET_GATLING },
    { dx: 8, dy: 0, id: BUILDING_TURRET_GATLING },
    { dx: -8, dy: 0, id: BUILDING_TURRET_GATLING },
    { dx: 0, dy: 8, id: BUILDING_TURRET_GATLING },
    { dx: 0, dy: -8, id: BUILDING_TURRET_GATLING },
    { dx: 5, dy: -5, id: BUILDING_TURRET_ARC },
    { dx: -5, dy: 5, id: BUILDING_TURRET_ARC },
    { dx: 5, dy: 5, id: BUILDING_TURRET_ARC },
    { dx: -5, dy: -5, id: BUILDING_TURRET_ARC },
    { dx: 8, dy: -2, id: BUILDING_TURRET_LASER },
    { dx: -8, dy: 2, id: BUILDING_TURRET_LASER },
    { dx: 8, dy: 2, id: BUILDING_TURRET_LASER },
    { dx: -8, dy: -2, id: BUILDING_TURRET_LASER },
    { dx: 2, dy: -8, id: BUILDING_TURRET_LASER },
    { dx: -2, dy: 8, id: BUILDING_TURRET_LASER },
    { dx: -2, dy: -8, id: BUILDING_TURRET_LASER },
    { dx: 2, dy: 8, id: BUILDING_TURRET_LASER },
    { dx: 7, dy: -5, id: BUILDING_TURRET_MORTAR },
    { dx: -7, dy: 5, id: BUILDING_TURRET_MORTAR },
    { dx: 7, dy: 5, id: BUILDING_TURRET_MORTAR },
    { dx: -7, dy: -5, id: BUILDING_TURRET_MORTAR },
  ] satisfies readonly DefensePlacement[],
} as const;

function clearCoreRing(sim: SwarmSim): void {
  const st = sim.getState();
  const cx = st.coreTileX;
  const cy = st.coreTileY;
  const r = MATCH_FIXTURES.arenaClearRadius;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const tx = cx + dx;
      const ty = cy + dy;
      if (tx >= 1 && tx < st.width - 1 && ty >= 1 && ty < st.height - 1) {
        st.tiles[ty * st.width + tx] = TILE_OPEN;
      }
    }
  }
  rebuildTopology(st);
}

function buildFullMatchCommands(config: SwarmSimConfig): Map<number, SwarmCommand[]> {
  const cx = config.width >> 1;
  const cy = config.height >> 1;
  const byTick = new Map<number, SwarmCommand[]>();
  const add = (cmd: SwarmCommand): void => {
    const list = byTick.get(cmd.tick) ?? [];
    list.push(cmd);
    byTick.set(cmd.tick, list);
  };

  let seq = 1;
  for (const item of MATCH_FIXTURES.defenseLayout) {
    add(
      createPlaceBuildingCmd(
        1,
        seq++,
        MATCH_FIXTURES.playerId,
        cx + item.dx,
        cy + item.dy,
        item.id,
      ),
    );
  }

  for (const item of MATCH_FIXTURES.reinforceLayout) {
    add(
      createPlaceBuildingCmd(
        MATCH_FIXTURES.reinforceTick,
        seq++,
        MATCH_FIXTURES.playerId,
        cx + item.dx,
        cy + item.dy,
        item.id,
      ),
    );
  }

  // Test mid-match topology mutation (remove & replace a wall) before Two-Front Probe
  add(
    createRemoveBuildingCmd(
      MATCH_FIXTURES.pylonRebuildTick,
      seq++,
      MATCH_FIXTURES.playerId,
      cx + MATCH_FIXTURES.rebuildTileDx,
      cy + MATCH_FIXTURES.rebuildTileDy,
    ),
  );
  add(
    createPlaceBuildingCmd(
      MATCH_FIXTURES.pylonRebuildTick + MATCH_FIXTURES.pylonRebuildDelayTicks,
      seq,
      MATCH_FIXTURES.playerId,
      cx + MATCH_FIXTURES.rebuildTileDx,
      cy + MATCH_FIXTURES.rebuildTileDy,
      BUILDING_TURRET_ARC,
    ),
  );

  return byTick;
}

describe('Wave 2.1c declarative 5-minute Wave Director & match loop', () => {
  it('defines a contiguous 6,000-tick Calm -> Scout -> Armored -> Two-Front Probe -> Climax wave table', () => {
    expect(WAVE_PHASE_COUNT).toBe(MATCH_FIXTURES.expectedPhaseKeys.length);
    expect(WAVE_PHASE_DEFS.map((p) => p.key)).toEqual(MATCH_FIXTURES.expectedPhaseKeys);
    expect(WAVE_PHASE_DEFS[0].startTick).toBe(0);
    expect(WAVE_PHASE_DEFS[0].bursts.length).toBe(0);
    expect(WAVE_PHASE_DEFS[WAVE_PHASE_COUNT - 1]?.endTick).toBe(
      MATCH_CONFIG.durationTicks,
    );

    for (let i = 0; i < WAVE_PHASE_DEFS.length; i++) {
      const phase = WAVE_PHASE_DEFS[i];
      expect(phase).toBeDefined();
      if (phase === undefined) continue;
      expect(getWavePhaseById(phase.id)).toBe(phase);
      expect(getWavePhaseForTick(phase.startTick)).toBe(phase);
      if (i > 0) {
        const prev = WAVE_PHASE_DEFS[i - 1];
        expect(phase.startTick).toBe(prev?.endTick);
        expect(phase.bursts.length).toBeGreaterThan(0);
      }
      for (const burst of phase.bursts) {
        expect(burst.phaseId).toBe(phase.id);
        expect(burst.triggerTick).toBeGreaterThanOrEqual(phase.startTick);
        expect(burst.triggerTick).toBeLessThan(phase.endTick);
        expect(burst.groups.length).toBeGreaterThan(0);
      }
    }

    // Two-Front Probe explicitly uses 2-edge fronts; Climax uses all 4 fronts
    const probePhase = WAVE_PHASE_DEFS[3];
    const climaxPhase = WAVE_PHASE_DEFS[4];
    for (const b of probePhase.bursts) {
      expect(SPAWN_FRONT_EDGES[b.front].length).toBe(MATCH_FIXTURES.twoFrontEdgeCount);
    }
    for (const b of climaxPhase.bursts) {
      expect(SPAWN_FRONT_EDGES[b.front].length).toBe(MATCH_FIXTURES.allFrontEdgeCount);
    }

    // Flattened schedule is monotonic in triggerTick and includes all 3 enemy archetypes
    const seenKinds = new Set<number>();
    let prevTrigger = -1;
    for (const burst of WAVE_SPAWN_BURSTS) {
      expect(burst.triggerTick).toBeGreaterThanOrEqual(prevTrigger);
      prevTrigger = burst.triggerTick;
      for (const g of burst.groups) {
        expect(g.count).toBeGreaterThan(0);
        seenKinds.add(g.unitKind);
      }
    }
    expect(seenKinds.has(UNIT_KIND_SWARMER)).toBe(true);
    expect(seenKinds.has(UNIT_KIND_BREAKER)).toBe(true);
    expect(seenKinds.has(UNIT_KIND_RUNNER)).toBe(true);

    expect(getNextWavePhaseStartTick(0)).toBe(WAVE_PHASE_DEFS[1].startTick);
    expect(getNextWavePhaseStartTick(WAVE_PHASE_DEFS[4].startTick)).toBe(
      MATCH_CONFIG.durationTicks,
    );

    for (const [ticks, expectedStr] of MATCH_FIXTURES.expectedClockSamples) {
      expect(formatMatchClock(ticks)).toBe(expectedStr);
    }
  });

  it(
    'matches uninterrupted 0->6000 full-match victory run against multi-checkpoint snapshot round-trips across all 5 subsystems',
    () => {
      const config: SwarmSimConfig = {
        ...STANDARD_CONFIG,
        startingCredits: MATCH_FIXTURES.fortressCredits,
        waveDirectorEnabled: true,
      };
      const commandsByTick = buildFullMatchCommands(config);

      const uninterrupted = createSwarmSim();
      uninterrupted.init(MATCH_FIXTURES.seed, config);
      clearCoreRing(uninterrupted);

      const split = createSwarmSim();
      split.init(MATCH_FIXTURES.seed, config);
      clearCoreRing(split);

      const checkpointSet = new Set<number>(MATCH_FIXTURES.checkpoints);
      const endTick = MATCH_CONFIG.durationTicks;

      for (let t = 1; t <= endTick; t++) {
        const cmds = commandsByTick.get(t) ?? [];
        uninterrupted.step(t, cmds);
        split.step(t, cmds);

        if (checkpointSet.has(t)) {
          const snapBytes = split.serialize();
          const restored = new SwarmSim();
          restored.deserialize(snapBytes);

          expect(firstDivergingDigestSlot(uninterrupted.hash(), restored.hash())).toBeNull();
          expect(digestsEqual(uninterrupted.hash(), restored.hash())).toBe(true);
          expect(restored.getState().wave).toBe(getWavePhaseForTick(t).id);
          expect(restored.getState().matchStatus).toBe(MATCH_STATUS_ACTIVE);

          // Continue the split branch from the freshly deserialized snapshot
          split.deserialize(snapBytes);
        }
      }

      const uninterruptedFinalHash = uninterrupted.hash();
      const splitFinalHash = split.hash();
      expect(firstDivergingDigestSlot(uninterruptedFinalHash, splitFinalHash)).toBeNull();
      expect(digestsEqual(uninterruptedFinalHash, splitFinalHash)).toBe(true);

      const finalState = split.getState();
      expect(finalState.tick).toBe(endTick);
      expect(finalState.wave).toBe(WAVE_PHASE_COUNT);
      expect(finalState.nextWaveBurstIndex).toBe(WAVE_SPAWN_BURSTS.length);
      expect(finalState.coreHp).toBeGreaterThan(0);
      expect(finalState.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(finalState.matchEndTick).toBe(endTick);
      expect(finalState.totalKilled).toBeGreaterThan(MATCH_FIXTURES.minKillsFullMatch);

      // Verify post-victory snapshot & render-frame HUD telemetry parity
      const postVictoryCopy = new SwarmSim();
      postVictoryCopy.deserialize(split.serialize());
      expect(firstDivergingDigestSlot(splitFinalHash, postVictoryCopy.hash())).toBeNull();
      expect(postVictoryCopy.getState().matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(postVictoryCopy.getState().matchEndTick).toBe(endTick);

      const renderBuf = new ArrayBuffer(config.maxUnits * UNIT_STRIDE_BYTES);
      const meta = postVictoryCopy.packRenderFrame(renderBuf, 0);
      expect(meta.hud?.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(meta.hud?.matchEndTick).toBe(endTick);
      expect(meta.hud?.wave).toBe(WAVE_PHASE_COUNT);
      expect(meta.hud?.waveCount).toBe(WAVE_PHASE_COUNT);
      expect(meta.hud?.matchDurationTicks).toBe(endTick);
    },
    MATCH_FIXTURES.fullMatchTimeoutMs,
  );

  it('transitions deterministically to DEFEAT when Core falls, halts further wave spawns, and restores ACTIVE on pre-defeat snapshot rewind', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      coreMaxHp: MATCH_FIXTURES.defeatCoreHp,
      waveDirectorEnabled: true,
    };

    const sim = createSwarmSim();
    sim.init(MATCH_FIXTURES.defeatSeed, config);
    clearCoreRing(sim);

    const cx = sim.getState().coreTileX;
    const cy = sim.getState().coreTileY;
    sim.step(1, [
      createSpawnSwarmCmd(
        1,
        1,
        MATCH_FIXTURES.playerId,
        MATCH_FIXTURES.defeatSwarmCount,
        cx + MATCH_FIXTURES.defeatSpawnOffsetX,
        cy,
        UNIT_KIND_SWARMER,
      ),
    ]);

    let preDefeatSnap: Uint8Array | null = null;
    let defeatTick = -1;
    for (let t = 2; t <= MATCH_FIXTURES.defeatMaxTicks; t++) {
      sim.step(t, []);
      if (t === MATCH_FIXTURES.defeatSnapshotTick) {
        expect(sim.getState().matchStatus).toBe(MATCH_STATUS_ACTIVE);
        preDefeatSnap = sim.serialize();
      }
      if (sim.getState().matchStatus === MATCH_STATUS_DEFEAT) {
        defeatTick = t;
        break;
      }
    }

    expect(preDefeatSnap).not.toBeNull();
    expect(defeatTick).toBeGreaterThan(MATCH_FIXTURES.defeatSnapshotTick);
    expect(sim.getState().coreHp).toBe(0);
    expect(sim.getState().matchEndTick).toBe(defeatTick);

    // Stepping past Wave 2 Scout trigger tick after Defeat must NOT fire wave bursts
    const spawnedAtDefeat = sim.getState().totalSpawned;
    const burstIndexAtDefeat = sim.getState().nextWaveBurstIndex;
    for (let t = defeatTick + 1; t <= defeatTick + MATCH_FIXTURES.postDefeatExtraTicks; t++) {
      sim.step(t, []);
    }
    expect(sim.getState().matchStatus).toBe(MATCH_STATUS_DEFEAT);
    expect(sim.getState().matchEndTick).toBe(defeatTick);
    expect(sim.getState().totalSpawned).toBe(spawnedAtDefeat);
    expect(sim.getState().nextWaveBurstIndex).toBe(burstIndexAtDefeat);

    // Defeat snapshot round-trip parity
    const defeatBytes = sim.serialize();
    const restoredDefeat = new SwarmSim();
    restoredDefeat.deserialize(defeatBytes);
    expect(firstDivergingDigestSlot(sim.hash(), restoredDefeat.hash())).toBeNull();
    expect(restoredDefeat.getState().matchStatus).toBe(MATCH_STATUS_DEFEAT);
    expect(restoredDefeat.getState().matchEndTick).toBe(defeatTick);

    // Rewinding to pre-defeat snapshot cleanly restores ACTIVE match status
    if (preDefeatSnap !== null) {
      const rewound = new SwarmSim();
      rewound.deserialize(preDefeatSnap);
      expect(rewound.getState().matchStatus).toBe(MATCH_STATUS_ACTIVE);
      expect(rewound.getState().matchEndTick).toBe(0);
      expect(rewound.getState().coreHp).toBeGreaterThan(0);
    }

    // Corrupt matchStatus scalar in snapshot fails loudly
    const badStatus = defeatBytes.slice();
    const view = new DataView(badStatus.buffer, badStatus.byteOffset, badStatus.byteLength);
    const matchStatusOffset =
      MATCH_FIXTURES.snapshotPrefixBytes +
      MATCH_FIXTURES.matchStatusScalarIndex * MATCH_FIXTURES.scalarByteStride;
    view.setUint32(matchStatusOffset, MATCH_FIXTURES.corruptMatchStatus, true);
    expect(() => new SwarmSim().deserialize(badStatus)).toThrow(/matchStatus/i);
  });

  it('enforces priority-budgeted combat FX and wires v5 scorecard metrics (peakIncomePerSec, coreDamageTaken, pylonsLost)', () => {
    const sim = createSwarmSim();
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: 2000,
      coreMaxHp: 200,
      waveDirectorEnabled: true,
    };
    sim.init(0x22c001, config);
    clearCoreRing(sim);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    // 1. Priority FX budgeting: flooding BUILDING_HIT and turret shots never starves reserved critical alerts
    resetTickFx(st);
    for (let i = 0; i < COMBAT_TUNING.maxFxEventsPerTick * 2; i++) {
      pushFxEvent(st, FX_KIND_BUILDING_HIT, 0, 0, 0, 0, 0);
    }
    expect(st.fxBuildingHitCount).toBe(COMBAT_TUNING.maxBuildingHitFxPerTick);

    for (let i = 0; i < COMBAT_TUNING.maxFxEventsPerTick * 2; i++) {
      pushFxEvent(st, FX_KIND_PULSE, 0, 0, 0, 0, 0);
    }
    expect(st.fxTurretCount).toBe(COMBAT_TUNING.maxTurretFxPerTick);

    for (let i = 0; i < 64; i++) {
      pushFxEvent(st, FX_KIND_KILL_POP, 0, 0, 0, 0, 0);
      pushFxEvent(st, FX_KIND_BUILDING_DESTROYED, 0, 0, 0, 0, 0);
    }
    expect(st.fxKillPopCount).toBe(COMBAT_TUNING.maxKillPopFxPerTick);
    expect(st.fxBuildingDestroyedCount).toBe(COMBAT_TUNING.maxBuildingDestroyedFxPerTick);
    expect(st.fxCount).toBeLessThanOrEqual(
      COMBAT_TUNING.maxFxEventsPerTick - COMBAT_TUNING.reservedCriticalFxSlots,
    );

    // Critical alerts still fit cleanly inside reserved slots even when non-critical categories are saturated
    expect(pushFxEvent(st, FX_KIND_CORE_HIT, 1, 2, 3, 4, 5)).toBe(true);
    expect(pushFxEvent(st, FX_KIND_PYLON_SEVERED, 1, 2, 3, 4, 5)).toBe(true);
    expect(pushFxEvent(st, FX_KIND_WAVE_BURST, 1, 2, 3, 4, 5)).toBe(true);
    expect(st.fxCriticalCount).toBe(3);

    // 2. peakIncomePerSec retains historical high-water mark even after Extractor removal
    const oreX = cx + 4;
    const oreY = cy;
    st.tiles[oreY * st.width + oreX] = TILE_ORE_RICH;
    rebuildTopology(st);

    sim.step(1, [
      createPlaceBuildingCmd(1, 1, MATCH_FIXTURES.playerId, oreX, oreY, BUILDING_EXTRACTOR),
    ]);
    const expectedPeak =
      config.passiveIncomePerSec + TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;
    expect(st.incomePerSec).toBe(expectedPeak);
    expect(st.peakIncomePerSec).toBe(expectedPeak);

    sim.step(2, [createRemoveBuildingCmd(2, 1, MATCH_FIXTURES.playerId, oreX, oreY)]);
    expect(st.incomePerSec).toBe(config.passiveIncomePerSec);
    expect(st.peakIncomePerSec).toBe(expectedPeak);

    // 3. Player-erased pylon does NOT increment pylonsLost; enemy-destroyed pylon DOES + emits FX_KIND_PYLON_SEVERED
    const pylonX = cx + 5;
    const pylonY = cy;
    sim.step(3, [
      createPlaceBuildingCmd(3, 1, MATCH_FIXTURES.playerId, pylonX, pylonY, BUILDING_PYLON),
    ]);
    sim.step(4, [createRemoveBuildingCmd(4, 1, MATCH_FIXTURES.playerId, pylonX, pylonY)]);
    expect(st.pylonsLost).toBe(0);

    sim.step(5, [
      createPlaceBuildingCmd(5, 1, MATCH_FIXTURES.playerId, pylonX, pylonY, BUILDING_PYLON),
      createPlaceBuildingCmd(5, 2, MATCH_FIXTURES.playerId, cx - 4, cy, BUILDING_TURRET_LASER),
      createSpawnSwarmCmd(5, 3, MATCH_FIXTURES.playerId, 30, pylonX + 1, pylonY, UNIT_KIND_RUNNER),
      createSpawnSwarmCmd(5, 4, MATCH_FIXTURES.playerId, 10, cx - 6, cy, UNIT_KIND_SWARMER),
    ]);

    let sawKillPop = false;
    let sawPylonSevered = false;
    let sawCoreHit = false;
    const renderBuf = new ArrayBuffer(config.maxUnits * UNIT_STRIDE_BYTES);

    for (let t = 6; t <= 220; t++) {
      sim.step(t, []);
      const meta = sim.packRenderFrame(renderBuf, 0);
      const fx = meta.fxEvents;
      if (fx !== null && fx !== undefined) {
        for (let off = 0; off + FX_STRIDE_I32 <= fx.length; off += FX_STRIDE_I32) {
          const k = fx[off];
          if (k === FX_KIND_KILL_POP) sawKillPop = true;
          if (k === FX_KIND_PYLON_SEVERED) sawPylonSevered = true;
          if (k === FX_KIND_CORE_HIT) sawCoreHit = true;
        }
      }
      if (st.matchStatus === MATCH_STATUS_DEFEAT) break;
    }

    expect(sawKillPop).toBe(true);
    expect(sawPylonSevered).toBe(true);
    expect(sawCoreHit).toBe(true);
    expect(st.pylonsLost).toBeGreaterThanOrEqual(1);
    expect(st.coreDamageTaken).toBe(config.coreMaxHp);

    // 4. Snapshot v5 round-trip preserves all 3 scorecard metrics identically
    const snap = sim.serialize();
    const restored = new SwarmSim();
    restored.deserialize(snap);
    expect(firstDivergingDigestSlot(sim.hash(), restored.hash())).toBeNull();
    expect(restored.getState().peakIncomePerSec).toBe(expectedPeak);
    expect(restored.getState().pylonsLost).toBe(st.pylonsLost);
    expect(restored.getState().coreDamageTaken).toBe(config.coreMaxHp);

    // 5. Wave burst emits FX_KIND_WAVE_BURST at triggerTick 600
    const burstSim = createSwarmSim();
    burstSim.init(0x22c002, STANDARD_CONFIG);
    const firstBurstTick = WAVE_SPAWN_BURSTS[0]?.triggerTick ?? 600;
    let sawWaveBurst = false;
    for (let t = 1; t <= firstBurstTick; t++) {
      burstSim.step(t, []);
    }
    const burstMeta = burstSim.packRenderFrame(renderBuf, 0);
    const bFx = burstMeta.fxEvents;
    if (bFx !== null && bFx !== undefined) {
      for (let off = 0; off + FX_STRIDE_I32 <= bFx.length; off += FX_STRIDE_I32) {
        if (bFx[off] === FX_KIND_WAVE_BURST) sawWaveBurst = true;
      }
    }
    expect(sawWaveBurst).toBe(true);
  });
});
