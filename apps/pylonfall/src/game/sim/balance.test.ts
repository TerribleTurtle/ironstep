import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createLocalReproBundle,
  replayBugBundle,
} from '@terribleturtles/ironstep/runtime';
import type { LocalReproBundle } from '@terribleturtles/ironstep/runtime';
import {
  Q10_SCALE,
  digestsEqual,
  isqrt,
  tileCenterQ10,
} from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  decodeReplayCommandStream,
  encodeReplayCommandStream,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from './codec.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  COOP_ECONOMY_CONFIG,
  COOP_WAVE_SCALE_Q10,
  LARGE_CONFIG,
  MATCH_CONFIG,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  MIN_PLAYER_COUNT,
  POWER_STATE_UNPOWERED,
  SIM_TICK_HZ,
  SIM_VERSION,
  STANDARD_CONFIG,
  STRESS_CONFIG,
  SWARM_DIGEST_SLOT_LABELS,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TURRET_DEFS,
  UNIT_DEFS,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  WAVE_SPAWN_BURSTS,
  computeTurretHitDamage,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  getBuildingBuildCost,
  getCoopPassiveIncomePerSec,
  getCoopStartingCredits,
  getCoopWaveScaleQ10,
  scaleWaveGroupCount,
} from './config.ts';
import type { PlaceableBuildingId, SwarmCommand, SwarmSimConfig } from './config.ts';
import { formatWaveBurstForecast } from './hudFormat.ts';
import { evaluateBuildingPlacement } from './placement.ts';
import { rebuildTopology, spawnUnit } from './state.ts';
import { SwarmSim, createSwarmSim } from './swarmSim.ts';

const BALANCE_FIXTURES = {
  seed: 0x30b00001,
  seedStride: 0x9e3779b1,
  reachabilitySeedCount: 8,
  playerId: 1,
  highCredits: 10_000,
  corridorHalfWidth: 2,
  corridorLength: 34,
  turretOffsetX: 4,
  turretOffsetY: 1,
  breakerSpawnOffsetX: 12,
  breakerClusterCounts: [1, 4, 8] as const,
  singleBreakerMaxTtkTicks: 26,
  eightBreakerMaxLaserTicks: 380,
  corridorMaxTicks: 900,
  starterMinPaybackSec: 12,
  starterMaxPaybackSec: 15,
  richPocketTileCount: 4,
  richPocketPylonCount: 2,
  richPocketMinPaybackSec: 8,
  richPocketMaxPaybackSec: 11,
  decoyOffsetX: 32,
  decoyOffsetY: 0,
  runnerSpawnOffsetX: 8,
  runnerTrackTicks: 40,
  bridgePylonOffsetX: 5,
  outerPylonOffsetX: 15,
  standardRichOreMaxPylonHops: 2,
  largeRichOreMaxPylonHops: 3,
  largeExpectedPortalInset: 11,
  stressExpectedPortalInset: 19,
  climaxBreakerTicks: [4960, 5140] as const,
  climaxSwarmerTick: 5340,
  soloCumulativeBurstUnits: 3542,
  maxCoop8PScaleQ10: 2304,
  maxCoop8PCumulativeBurstUnits: 7969,
} as const;

function prepareCorridorSim(config: SwarmSimConfig): SwarmSim {
  const sim = createSwarmSim();
  sim.init(BALANCE_FIXTURES.seed, config);
  const st = sim.getState();
  const cx = st.coreTileX;
  const cy = st.coreTileY;
  const wallDy = BALANCE_FIXTURES.corridorHalfWidth + 1;

  st.tiles.fill(TILE_CLIFF);
  for (let dy = -st.config.coreHalfExtent; dy <= st.config.coreHalfExtent; dy++) {
    for (let dx = -st.config.coreHalfExtent; dx <= st.config.coreHalfExtent; dx++) {
      st.tiles[(cy + dy) * st.width + (cx + dx)] = TILE_OPEN;
    }
  }
  for (let dx = 1; dx <= BALANCE_FIXTURES.corridorLength; dx++) {
    for (
      let dy = -BALANCE_FIXTURES.corridorHalfWidth;
      dy <= BALANCE_FIXTURES.corridorHalfWidth;
      dy++
    ) {
      st.tiles[(cy + dy) * st.width + (cx + dx)] = TILE_OPEN;
    }
    st.tiles[(cy - wallDy) * st.width + (cx + dx)] = TILE_CLIFF;
    st.tiles[(cy + wallDy) * st.width + (cx + dx)] = TILE_CLIFF;
  }
  rebuildTopology(st);
  return sim;
}

describe('Wave G1 Candidate B balance invariants', () => {
  it('preserves Laser anti-armor dominance over Mortar against 18-armor Breakers while keeping Mortar AoE effective vs Swarmers', () => {
    const laser = TURRET_DEFS[BUILDING_TURRET_LASER];
    const mortar = TURRET_DEFS[BUILDING_TURRET_MORTAR];
    const breaker = UNIT_DEFS[UNIT_KIND_BREAKER];
    const swarmer = UNIT_DEFS[UNIT_KIND_SWARMER];

    const laserBreakerDmg = computeTurretHitDamage(laser.damage, laser.armorPierce, breaker.armor);
    const mortarBreakerDmg = computeTurretHitDamage(
      mortar.damage,
      mortar.armorPierce,
      breaker.armor,
    );
    const mortarSwarmerDmg = computeTurretHitDamage(
      mortar.damage,
      mortar.armorPierce,
      swarmer.armor,
    );

    expect(laserBreakerDmg).toBe(115);
    expect(mortarBreakerDmg).toBe(2);
    expect(mortarSwarmerDmg).toBe(20);
    expect(Math.ceil(breaker.maxHp / laserBreakerDmg)).toBe(2);
    expect(Math.ceil(swarmer.maxHp / mortarSwarmerDmg)).toBe(2);

    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: BALANCE_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };

    const runDuel = (
      turretId: typeof BUILDING_TURRET_LASER | typeof BUILDING_TURRET_MORTAR,
      count: number,
    ): { readonly clearedTick: number; readonly coreDamage: number } => {
      const sim = prepareCorridorSim(config);
      const st = sim.getState();
      const cx = st.coreTileX;
      const cy = st.coreTileY;

      sim.step(1, [
        createPlaceBuildingCmd(
          1,
          1,
          BALANCE_FIXTURES.playerId,
          cx + BALANCE_FIXTURES.turretOffsetX,
          cy + BALANCE_FIXTURES.turretOffsetY,
          turretId,
        ),
      ]);

      for (let i = 0; i < count; i++) {
        spawnUnit(
          st,
          tileCenterQ10(cx + BALANCE_FIXTURES.breakerSpawnOffsetX + Math.trunc(i / 2)),
          tileCenterQ10(cy - (i % 2)),
          UNIT_KIND_BREAKER,
          breaker.maxHp,
        );
      }

      for (let t = 2; t <= BALANCE_FIXTURES.corridorMaxTicks; t++) {
        sim.step(t, []);
        if (st.activeUnits === 0) {
          return { clearedTick: t, coreDamage: st.coreDamageTaken };
        }
        if (st.coreHp === 0) {
          return { clearedTick: -1, coreDamage: st.coreDamageTaken };
        }
      }
      return { clearedTick: -1, coreDamage: st.coreDamageTaken };
    };

    const singleLaser = runDuel(BUILDING_TURRET_LASER, BALANCE_FIXTURES.breakerClusterCounts[0]);
    const singleMortar = runDuel(BUILDING_TURRET_MORTAR, BALANCE_FIXTURES.breakerClusterCounts[0]);
    expect(singleLaser.clearedTick).toBeGreaterThan(0);
    expect(singleLaser.clearedTick).toBeLessThanOrEqual(BALANCE_FIXTURES.singleBreakerMaxTtkTicks);
    expect(singleLaser.coreDamage).toBe(0);
    expect(singleMortar.clearedTick).toBe(-1);

    const fourLaser = runDuel(BUILDING_TURRET_LASER, BALANCE_FIXTURES.breakerClusterCounts[1]);
    const fourMortar = runDuel(BUILDING_TURRET_MORTAR, BALANCE_FIXTURES.breakerClusterCounts[1]);
    expect(fourLaser.clearedTick).toBeGreaterThan(0);
    expect(fourLaser.coreDamage).toBeLessThan(fourMortar.coreDamage);
    expect(fourMortar.clearedTick).toBe(-1);

    const eightLaser = runDuel(BUILDING_TURRET_LASER, BALANCE_FIXTURES.breakerClusterCounts[2]);
    const eightMortar = runDuel(BUILDING_TURRET_MORTAR, BALANCE_FIXTURES.breakerClusterCounts[2]);
    expect(eightLaser.clearedTick).toBeGreaterThan(0);
    expect(eightLaser.clearedTick).toBeLessThanOrEqual(BALANCE_FIXTURES.eightBreakerMaxLaserTicks);
    expect(eightLaser.coreDamage).toBeLessThan(config.coreMaxHp);
    expect(eightMortar.clearedTick).toBe(-1);
    expect(eightMortar.coreDamage).toBe(config.coreMaxHp);
  });

  it('enforces Candidate B starter/rich payback, Core 5-tile reach, and reachable defended + outer Rich Ore pockets', () => {
    const extractorCost = BUILDING_DEFS[BUILDING_EXTRACTOR].buildCost;
    const pylonCost = BUILDING_DEFS[BUILDING_PYLON].buildCost;
    const starterIncome = TILE_DEFS[TILE_ORE].extractorIncomePerSec;
    const richIncome = TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;

    const starterPaybackSec = extractorCost / starterIncome;
    expect(starterPaybackSec).toBeCloseTo(80 / 6, 5);
    expect(starterPaybackSec).toBeGreaterThanOrEqual(BALANCE_FIXTURES.starterMinPaybackSec);
    expect(starterPaybackSec).toBeLessThanOrEqual(BALANCE_FIXTURES.starterMaxPaybackSec);

    const richPocketCost =
      extractorCost * BALANCE_FIXTURES.richPocketTileCount +
      pylonCost * BALANCE_FIXTURES.richPocketPylonCount;
    const richPocketIncome = richIncome * BALANCE_FIXTURES.richPocketTileCount;
    const richPaybackSec = richPocketCost / richPocketIncome;
    expect(richPocketIncome).toBe(40);
    expect(richPaybackSec).toBeGreaterThanOrEqual(BALANCE_FIXTURES.richPocketMinPaybackSec);
    expect(richPaybackSec).toBeLessThanOrEqual(BALANCE_FIXTURES.richPocketMaxPaybackSec);

    // Simulate actual credit payback from a 2x2 Rich-Ore pocket linked by 2 Relay Pylons
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: BALANCE_FIXTURES.highCredits,
      passiveIncomePerSec: 0,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(BALANCE_FIXTURES.seed, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    const oreCoords: readonly (readonly [number, number])[] = [
      [cx + 16, cy],
      [cx + 17, cy],
      [cx + 16, cy + 1],
      [cx + 17, cy + 1],
    ];
    for (const [tx, ty] of oreCoords) {
      st.tiles[ty * st.width + tx] = TILE_ORE_RICH;
    }
    st.tiles[cy * st.width + (cx + 5)] = TILE_OPEN;
    st.tiles[cy * st.width + (cx + 15)] = TILE_OPEN;
    rebuildTopology(st);

    let seq = 1;
    sim.step(1, [
      createPlaceBuildingCmd(1, seq++, BALANCE_FIXTURES.playerId, cx + 5, cy, BUILDING_PYLON),
      createPlaceBuildingCmd(1, seq++, BALANCE_FIXTURES.playerId, cx + 15, cy, BUILDING_PYLON),
      ...oreCoords.map(([tx, ty]) =>
        createPlaceBuildingCmd(1, seq++, BALANCE_FIXTURES.playerId, tx, ty, BUILDING_EXTRACTOR),
      ),
    ]);
    expect(st.incomePerSec).toBe(richPocketIncome);
    const creditsAfterBuild = st.credits;
    expect(creditsAfterBuild).toBe(BALANCE_FIXTURES.highCredits - richPocketCost);

    const expectedPaybackTicks = Math.ceil(richPaybackSec) * SIM_TICK_HZ;
    for (let t = 2; t <= expectedPaybackTicks + 1; t++) {
      sim.step(t, []);
    }
    expect(st.credits).toBeGreaterThanOrEqual(BALANCE_FIXTURES.highCredits);

    // Every Rich-Ore tile on 80x80 (<=2 hops) and 128x128 (<=3 hops) lies strictly outside Core reach (5)
    const coreRelay = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
    const pylonRelay = BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles;
    const presetReachCases = [
      {
        cfg: STANDARD_CONFIG,
        maxReach: coreRelay + pylonRelay * BALANCE_FIXTURES.standardRichOreMaxPylonHops,
      },
      {
        cfg: LARGE_CONFIG,
        maxReach: coreRelay + pylonRelay * BALANCE_FIXTURES.largeRichOreMaxPylonHops,
      },
    ] as const;
    for (const { cfg: presetCfg, maxReach } of presetReachCases) {
      for (let s = 0; s < BALANCE_FIXTURES.reachabilitySeedCount; s++) {
        const seed = (BALANCE_FIXTURES.seed + Math.imul(s, BALANCE_FIXTURES.seedStride)) >>> 0;
        const mapSim = createSwarmSim();
        mapSim.init(seed, presetCfg);
        const mapSt = mapSim.getState();
        for (let ty = 0; ty < mapSt.height; ty++) {
          for (let tx = 0; tx < mapSt.width; tx++) {
            if (mapSt.tiles[ty * mapSt.width + tx] !== TILE_ORE_RICH) continue;
            const dx = tx - mapSt.coreTileX;
            const dy = ty - mapSt.coreTileY;
            const dSq = dx * dx + dy * dy;
            expect(dSq).toBeGreaterThan(coreRelay * coreRelay);
            expect(dSq).toBeLessThanOrEqual(maxReach * maxReach);
          }
        }
      }
    }
  });

  it('ignores unpowered decoy pylons in pylonFlowField, drops severed relays, and keeps Runners aimed at Core', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: BALANCE_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = prepareCorridorSim(config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;
    const decoyX = cx + BALANCE_FIXTURES.decoyOffsetX;
    const decoyY = cy + BALANCE_FIXTURES.decoyOffsetY;

    // Unpowered decoy placed far past Core relay reach (25 > 12)
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, BALANCE_FIXTURES.playerId, decoyX, decoyY, BUILDING_PYLON),
    ]);
    const decoyCell = decoyY * st.width + decoyX;
    expect(st.buildings[decoyCell]).toBe(BUILDING_PYLON);
    expect(st.buildingConnected[decoyCell]).toBe(0);
    expect(st.buildingPowerState[decoyCell]).toBe(POWER_STATE_UNPOWERED);
    expect(st.hasPylonFlowField).toBe(false);
    expect(st.pylonGoalCells.length).toBe(0);

    // Snapshot round-trip preserves decoy immunity
    const restored = new SwarmSim();
    restored.deserialize(sim.serialize());
    expect(restored.getState().hasPylonFlowField).toBe(false);
    expect(restored.getState().pylonGoalCells.length).toBe(0);

    // Runner spawned between Core and decoy must move WEST toward Core, never EAST toward decoy
    const runnerIdx = spawnUnit(
      st,
      tileCenterQ10(cx + BALANCE_FIXTURES.runnerSpawnOffsetX),
      tileCenterQ10(cy),
      UNIT_KIND_RUNNER,
      UNIT_DEFS[UNIT_KIND_RUNNER].maxHp,
    );
    const startX = st.currX[runnerIdx] ?? 0;
    for (let t = 2; t <= BALANCE_FIXTURES.runnerTrackTicks; t++) {
      sim.step(t, []);
    }
    expect(st.currX[runnerIdx] ?? startX).toBeLessThan(startX);

    // Powered pylon chain enables pylonFlowField; severing the bridge drops the outer pylon goal
    const bridgeX = cx + BALANCE_FIXTURES.bridgePylonOffsetX;
    const outerX = cx + BALANCE_FIXTURES.outerPylonOffsetX;
    sim.step(BALANCE_FIXTURES.runnerTrackTicks + 1, [
      createPlaceBuildingCmd(
        BALANCE_FIXTURES.runnerTrackTicks + 1,
        1,
        BALANCE_FIXTURES.playerId,
        bridgeX,
        cy,
        BUILDING_PYLON,
      ),
      createPlaceBuildingCmd(
        BALANCE_FIXTURES.runnerTrackTicks + 1,
        2,
        BALANCE_FIXTURES.playerId,
        outerX,
        cy,
        BUILDING_PYLON,
      ),
    ]);
    expect(st.hasPylonFlowField).toBe(true);
    expect(st.pylonGoalCells.length).toBe(2);

    sim.step(BALANCE_FIXTURES.runnerTrackTicks + 2, [
      createRemoveBuildingCmd(
        BALANCE_FIXTURES.runnerTrackTicks + 2,
        1,
        BALANCE_FIXTURES.playerId,
        bridgeX,
        cy,
      ),
    ]);
    expect(st.buildingConnected[cy * st.width + outerX]).toBe(0);
    expect(st.hasPylonFlowField).toBe(false);
    expect(st.pylonGoalCells.length).toBe(0);
  });

  it('guarantees 100% Climax portal-to-Core reachability on 128x128 (LARGE_CONFIG) and 192x192 (STRESS_CONFIG) before tick 6000', () => {
    const burstTicks = new Set(WAVE_SPAWN_BURSTS.map((b) => b.triggerTick));
    for (const tick of BALANCE_FIXTURES.climaxBreakerTicks) {
      expect(burstTicks.has(tick)).toBe(true);
    }
    expect(burstTicks.has(BALANCE_FIXTURES.climaxSwarmerTick)).toBe(true);

    const checkPresetReachability = (
      baseCfg: SwarmSimConfig,
      expectedInset: number,
      seedCount: number,
    ): void => {
      const config: SwarmSimConfig = {
        ...baseCfg,
        waveDirectorEnabled: false,
      };
      const checkArrival = (
        seed: number,
        portalIdx: number,
        spawnTick: number,
        unitKind: typeof UNIT_KIND_BREAKER | typeof UNIT_KIND_SWARMER,
      ): boolean => {
        const sim = createSwarmSim();
        sim.init(seed, config);
        const st = sim.getState();
        const px = st.portalCoords[portalIdx * 2] ?? 0;
        const py = st.portalCoords[portalIdx * 2 + 1] ?? 0;
        const distToBorder = Math.min(px, py, st.width - 1 - px, st.height - 1 - py);
        expect(distToBorder).toBe(expectedInset);

        spawnUnit(st, tileCenterQ10(px), tileCenterQ10(py), unitKind, UNIT_DEFS[unitKind].maxHp);
        for (let t = spawnTick + 1; t <= MATCH_CONFIG.durationTicks; t++) {
          sim.step(t, []);
          if (st.coreDamageTaken > 0) {
            return true;
          }
        }
        return false;
      };

      let breakerB1Reached = 0;
      let breakerB2Reached = 0;
      let swarmerB3Reached = 0;
      const totalPortals = seedCount * 4;

      for (let s = 0; s < seedCount; s++) {
        const seed = (BALANCE_FIXTURES.seed + Math.imul(s, BALANCE_FIXTURES.seedStride)) >>> 0;
        for (let p = 0; p < 4; p++) {
          if (checkArrival(seed, p, BALANCE_FIXTURES.climaxBreakerTicks[0], UNIT_KIND_BREAKER)) {
            breakerB1Reached++;
          }
          if (checkArrival(seed, p, BALANCE_FIXTURES.climaxBreakerTicks[1], UNIT_KIND_BREAKER)) {
            breakerB2Reached++;
          }
          if (checkArrival(seed, p, BALANCE_FIXTURES.climaxSwarmerTick, UNIT_KIND_SWARMER)) {
            swarmerB3Reached++;
          }
        }
      }

      expect(breakerB1Reached).toBe(totalPortals);
      expect(breakerB2Reached).toBe(totalPortals);
      expect(swarmerB3Reached).toBe(totalPortals);
    };

    checkPresetReachability(
      LARGE_CONFIG,
      BALANCE_FIXTURES.largeExpectedPortalInset,
      BALANCE_FIXTURES.reachabilitySeedCount,
    );
    checkPresetReachability(
      STRESS_CONFIG,
      BALANCE_FIXTURES.stressExpectedPortalInset,
      4,
    );
  });

  it('scales co-op startingCredits and passiveIncomePerSec linearly by playerCount inside createCompetitiveConfig()', () => {
    for (let p: number = MIN_PLAYER_COUNT; p <= MAX_PLAYER_COUNT; p++) {
      const cfg = createCompetitiveConfig(STANDARD_CONFIG, p);
      const expectedStart =
        COOP_ECONOMY_CONFIG.baseStartingCredits +
        COOP_ECONOMY_CONFIG.startingCreditsPerExtraPlayer * (p - 1);
      const expectedPassive =
        COOP_ECONOMY_CONFIG.basePassiveIncomePerSec +
        COOP_ECONOMY_CONFIG.passiveIncomePerExtraPlayer * (p - 1);
      expect(cfg.startingCredits).toBe(expectedStart);
      expect(cfg.passiveIncomePerSec).toBe(expectedPassive);
      expect(getCoopStartingCredits(p)).toBe(expectedStart);
      expect(getCoopPassiveIncomePerSec(p)).toBe(expectedPassive);
      // Idempotence when re-wrapping an existing competitive config
      expect(createCompetitiveConfig(cfg)).toEqual(cfg);
    }
  });

  it('enforces sub-linear Q10 co-op wave scaling (1P identity, <= 2.25x at 8P under maxUnits) shared with burst forecasts', () => {
    expect(COOP_WAVE_SCALE_Q10[1]).toBe(Q10_SCALE);
    expect(COOP_WAVE_SCALE_Q10[8]).toBeLessThanOrEqual(BALANCE_FIXTURES.maxCoop8PScaleQ10);

    // Strictly increasing and strictly concave (sub-linear marginal increments) across 1..8P
    let prevScale = getCoopWaveScaleQ10(MIN_PLAYER_COUNT);
    let prevDelta = Number.POSITIVE_INFINITY;
    for (let p = MIN_PLAYER_COUNT + 1; p <= MAX_PLAYER_COUNT; p++) {
      const scale = getCoopWaveScaleQ10(p);
      const delta = scale - prevScale;
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBeLessThan(prevDelta);
      prevScale = scale;
      prevDelta = delta;
    }

    // Defensive clamping for out-of-range and non-finite inputs
    expect(getCoopWaveScaleQ10(0)).toBe(COOP_WAVE_SCALE_Q10[1]);
    expect(getCoopWaveScaleQ10(-5)).toBe(COOP_WAVE_SCALE_Q10[1]);
    expect(getCoopWaveScaleQ10(Number.NaN)).toBe(COOP_WAVE_SCALE_Q10[1]);
    expect(getCoopWaveScaleQ10(9)).toBe(COOP_WAVE_SCALE_Q10[8]);
    expect(getCoopWaveScaleQ10(99)).toBe(COOP_WAVE_SCALE_Q10[8]);

    // Zero/negative counts stay 0; 1P is exact identity; positive counts stay >= 1
    expect(scaleWaveGroupCount(0, 4)).toBe(0);
    expect(scaleWaveGroupCount(-10, 4)).toBe(0);
    expect(scaleWaveGroupCount(1, 1)).toBe(1);
    expect(scaleWaveGroupCount(32, 1)).toBe(32);

    // Cumulative 5-minute scheduled spawns stay monotonic and safely below STANDARD_CONFIG.maxUnits (8192)
    let prevTotal = 0;
    for (let p: number = MIN_PLAYER_COUNT; p <= MAX_PLAYER_COUNT; p++) {
      let cumulative = 0;
      for (const burst of WAVE_SPAWN_BURSTS) {
        for (const group of burst.groups) {
          const scaled = scaleWaveGroupCount(group.count, p);
          if (p === 1) {
            expect(scaled).toBe(group.count);
          } else {
            expect(scaled).toBeGreaterThanOrEqual(group.count);
          }
          cumulative += scaled;
        }
      }
      if (p === 1) {
        expect(cumulative).toBe(BALANCE_FIXTURES.soloCumulativeBurstUnits);
      } else {
        expect(cumulative).toBeGreaterThan(prevTotal);
      }
      if (p === MAX_PLAYER_COUNT) {
        expect(cumulative).toBeLessThanOrEqual(BALANCE_FIXTURES.maxCoop8PCumulativeBurstUnits);
        expect(cumulative).toBeLessThan(STANDARD_CONFIG.maxUnits);
      }
      prevTotal = cumulative;
    }

    // formatWaveBurstForecast shares scaleWaveGroupCount for solo (default & explicit) and co-op
    const burst0 = WAVE_SPAWN_BURSTS[0];
    const burst2 = WAVE_SPAWN_BURSTS[2];
    expect(burst0).toBeDefined();
    expect(burst2).toBeDefined();
    if (burst0 !== undefined) {
      expect(formatWaveBurstForecast(burst0, 300)).toBe('IN 0:15 · NORTH · 32 Swarmers');
      expect(formatWaveBurstForecast(burst0, 300, 1)).toBe('IN 0:15 · NORTH · 32 Swarmers');
      expect(formatWaveBurstForecast(burst0, 300, 2)).toBe(
        `IN 0:15 · NORTH · ${scaleWaveGroupCount(32, 2)} Swarmers`,
      );
      expect(formatWaveBurstForecast(burst0, 300, 8)).toBe(
        `IN 0:15 · NORTH · ${scaleWaveGroupCount(32, 8)} Swarmers`,
      );
    }
    if (burst2 !== undefined) {
      const s = scaleWaveGroupCount(60, 4);
      const b = scaleWaveGroupCount(4, 4);
      const r = scaleWaveGroupCount(18, 4);
      expect(formatWaveBurstForecast(burst2, 200, 4)).toBe(
        `IN 0:10 · SOUTH · ${s} Swarmers + ${b} Breakers + ${r} Runners`,
      );
    }
  });
});

type BeginnerBotProfile = 'afk' | 'imperfect_beginner' | 'expanding_novice';

interface PylonFallBotRunResult {
  readonly seed: number;
  readonly profile: BeginnerBotProfile;
  readonly config: SwarmSimConfig;
  readonly commands: readonly SwarmCommand[];
  readonly hashes: StateDigest;
  readonly finalTick: number;
  readonly matchStatus: number;
  readonly wave: number;
  readonly survivedTicks: number;
  readonly coreHp: number;
  readonly totalKilled: number;
  readonly peakIncomePerSec: number;
  readonly placedCount: number;
  readonly pylonsLost: number;
}

function dumpPylonFallBotReproBundle(
  run: PylonFallBotRunResult,
  reason: string,
  explicitDir?: string,
): { readonly filePath: string; readonly bundle: LocalReproBundle } {
  const dir =
    explicitDir !== undefined
      ? resolve(explicitDir)
      : process.env['IRONSTEP_REPRO_DIR'] !== undefined &&
          process.env['IRONSTEP_REPRO_DIR'].trim().length > 0
        ? resolve(process.env['IRONSTEP_REPRO_DIR'].trim())
        : join(tmpdir(), 'ironstep-repro-dumps');
  mkdirSync(dir, { recursive: true });

  const bundle = createLocalReproBundle({
    simVersion: SIM_VERSION,
    seed: run.seed,
    config: run.config,
    currentTick: run.finalTick,
    commands: run.commands,
    hashes: run.hashes,
    encodeConfig: (cfg) => writeSwarmConfigLE(cfg),
    encodeReplayCommandStream,
    roomId: `pylonfall-bot-${run.profile}-${run.seed}`,
    label: `pylonfall-bot-sweep:${run.profile}`,
    metadata: {
      profile: run.profile,
      wave: run.wave,
      survivedTicks: run.survivedTicks,
      totalKilled: run.totalKilled,
      peakIncomePerSec: run.peakIncomePerSec,
      reason: reason.slice(0, 240),
    },
  });
  const filePath = join(
    dir,
    `pylonfall-bot-${run.profile}-seed${run.seed}-${Date.now()}.repro.json`,
  );
  writeFileSync(filePath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  return { filePath, bundle };
}

function withPylonFallBotReproDump(
  run: PylonFallBotRunResult,
  assertFn: () => void,
): void {
  try {
    assertFn();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const { filePath } = dumpPylonFallBotReproBundle(run, msg);
    console.error(`[REPRO] Pylon Fall bot-sweep failure dumped to ${filePath}`);
    throw new Error(`${msg}\n[REPRO BUNDLE]: ${filePath}`, { cause: err });
  }
}

const BEGINNER_SWEEP_FIXTURES = {
  seeds: [1337, 2026, 4242, 7777, 9001, 12345] as const,
  afkSeeds: [1337, 4242, 9001] as const,
  expandingSeeds: [1337, 2026, 4242, 7777] as const,
  ringOffsets: [
    [4, 0],
    [-4, 0],
    [0, 4],
    [0, -4],
    [4, 2],
    [-4, -2],
    [2, 4],
    [-2, -4],
    [4, -2],
    [-4, 2],
    [-2, 4],
    [2, -4],
    [6, 0],
    [-6, 0],
    [0, 6],
    [0, -6],
    [5, 3],
    [-5, -3],
    [3, 5],
    [-3, -5],
    [5, -3],
    [-5, 3],
    [-3, 5],
    [3, -5],
    [7, 1],
    [-7, -1],
    [1, 7],
    [-1, -7],
    [7, -1],
    [-7, 1],
    [-1, 7],
    [1, -7],
  ] as const,
  pylonOffsets: [
    [5, 0],
    [-5, 0],
    [0, 5],
    [0, -5],
  ] as const,
  wallOffsets: [
    [6, 1],
    [6, -1],
    [-6, 1],
    [-6, -1],
    [1, 6],
    [-1, 6],
    [1, -6],
    [-1, -6],
  ] as const,
  beginnerTurretCycle: [
    BUILDING_TURRET_PULSE,
    BUILDING_TURRET_GATLING,
    BUILDING_TURRET_PULSE,
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_GATLING,
  ] as const,
  beginnerLateTurretCycle: [
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_PULSE,
    BUILDING_TURRET_LASER,
    BUILDING_TURRET_ARC,
    BUILDING_TURRET_GATLING,
  ] as const,
  expandingEarlyCycle: [
    BUILDING_TURRET_PULSE,
    BUILDING_TURRET_GATLING,
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_ARC,
  ] as const,
  expandingMidCycle: [
    BUILDING_TURRET_LASER,
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_LASER,
    BUILDING_TURRET_ARC,
    BUILDING_TURRET_GATLING,
  ] as const,
} as const;

function runPylonFallBeginnerBot(
  seed: number,
  profile: BeginnerBotProfile,
): PylonFallBotRunResult {
  const config = createCompetitiveConfig(STANDARD_CONFIG, 1);
  const sim = createSwarmSim();
  sim.init(seed, config);
  const st = sim.getState();
  const cx = st.coreTileX;
  const cy = st.coreTileY;

  // Locate nearby starter ore tiles (within 6 tiles of Core) and nearest Rich Ore pocket
  const starterOreCoords: Array<readonly [number, number]> = [];
  const richOreCoords: Array<readonly [number, number, number]> = [];
  for (let ty = 0; ty < st.height; ty++) {
    for (let tx = 0; tx < st.width; tx++) {
      const tile = st.tiles[ty * st.width + tx];
      const dx = tx - cx;
      const dy = ty - cy;
      const dSq = dx * dx + dy * dy;
      if (tile === TILE_ORE && dSq <= 36) {
        starterOreCoords.push([tx, ty]);
      } else if (tile === TILE_ORE_RICH) {
        richOreCoords.push([tx, ty, dSq]);
      }
    }
  }
  richOreCoords.sort((a, b) => a[2] - b[2]);
  const primaryRichTarget = richOreCoords[0];
  const richPocketCoords: Array<readonly [number, number]> = [];
  const expansionPylonSpots: Array<readonly [number, number]> = [];
  if (primaryRichTarget !== undefined) {
    const [rx, ry] = primaryRichTarget;
    for (const [tx, ty] of richOreCoords) {
      const ddx = tx - rx;
      const ddy = ty - ry;
      if (ddx * ddx + ddy * ddy <= 16) {
        richPocketCoords.push([tx, ty]);
      }
    }
    // Plan 2-hop relay path from Core (reach 5) -> Hop 1 (reach 12) -> Hop 2 near Rich Ore
    const dist = isqrt((rx - cx) * (rx - cx) + (ry - cy) * (ry - cy));
    if (dist > 5) {
      const step1Dist = Math.min(5, dist - 1);
      const h1x = cx + Math.trunc(((rx - cx) * step1Dist) / dist);
      const h1y = cy + Math.trunc(((ry - cy) * step1Dist) / dist);
      expansionPylonSpots.push([h1x, h1y]);
      if (dist > 15) {
        const step2Dist = Math.min(15, dist - 2);
        const h2x = cx + Math.trunc(((rx - cx) * step2Dist) / dist);
        const h2y = cy + Math.trunc(((ry - cy) * step2Dist) / dist);
        expansionPylonSpots.push([h2x, h2y]);
      }
    }
  }

  let seq = 1;
  let placedCount = 0;
  let turretCursor = 0;
  let ringCursor = 0;
  let wallCursor = 0;
  let lastPylonActionTick = -200;
  const recordedCommands: SwarmCommand[] = [];

  const tryPlace = (
    tick: number,
    tx: number,
    ty: number,
    buildingId: PlaceableBuildingId,
    requirePowered: boolean,
  ): SwarmCommand | null => {
    const evalRes = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      st.coreTileX,
      st.coreTileY,
      st.coreHp,
      st.credits,
      st.config,
      tx,
      ty,
      buildingId,
    );
    if (!evalRes.valid) return null;
    if (requirePowered && !evalRes.willBePowered) return null;
    placedCount++;
    return createPlaceBuildingCmd(tick, seq++, BALANCE_FIXTURES.playerId, tx, ty, buildingId);
  };

  const tryPlaceNear = (
    tick: number,
    baseX: number,
    baseY: number,
    buildingId: PlaceableBuildingId,
    requirePowered: boolean,
  ): SwarmCommand | null => {
    const offsets = [
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [-1, -1],
      [1, -1],
      [-1, 1],
    ] as const;
    for (const [ox, oy] of offsets) {
      const cmd = tryPlace(tick, baseX + ox, baseY + oy, buildingId, requirePowered);
      if (cmd !== null) return cmd;
    }
    return null;
  };

  const firstActionTick = profile === 'imperfect_beginner' ? 100 : 40;
  const actionCadenceTicks = profile === 'imperfect_beginner' ? 40 : 20;
  const maxExtractors = profile === 'imperfect_beginner' ? 3 : starterOreCoords.length;
  const pylonRebuildCooldown = profile === 'imperfect_beginner' ? 140 : 40;

  for (let tick = 1; tick <= MATCH_CONFIG.durationTicks; tick++) {
    const cmds: SwarmCommand[] = [];

    if (
      profile !== 'afk' &&
      tick >= firstActionTick &&
      (tick - firstActionTick) % actionCadenceTicks === 0
    ) {
      // Imperfect beginner hesitates / reads HUD on every 5th action window
      const hesitates =
        profile === 'imperfect_beginner' &&
        Math.trunc((tick - firstActionTick) / actionCadenceTicks) % 5 === 4;

      if (!hesitates) {
        let acted = false;

        // 1. Build starter extractors (imperfect beginner caps at 3/4 and ignores outer rich ore)
        let builtExtractors = 0;
        for (let i = 0; i < starterOreCoords.length; i++) {
          const coord = starterOreCoords[i];
          if (coord === undefined) continue;
          const cell = coord[1] * st.width + coord[0];
          if (st.buildings[cell] === BUILDING_EXTRACTOR) {
            builtExtractors++;
          }
        }
        if (
          builtExtractors < maxExtractors &&
          st.credits >= getBuildingBuildCost(st.config, BUILDING_EXTRACTOR)
        ) {
          for (let i = 0; i < starterOreCoords.length; i++) {
            const coord = starterOreCoords[i];
            if (coord === undefined) continue;
            const cmd = tryPlace(tick, coord[0], coord[1], BUILDING_EXTRACTOR, true);
            if (cmd !== null) {
              cmds.push(cmd);
              acted = true;
              break;
            }
          }
        }

        // 1b. Expanding novice relays to a Rich Ore pocket after opening defenses are up
        if (!acted && profile === 'expanding_novice' && tick >= 200) {
          for (const [px, py] of expansionPylonSpots) {
            // Skip spot if a pylon already exists in its 3x3 neighborhood
            let hasNearbyPylon = false;
            for (let oy = -1; oy <= 1 && !hasNearbyPylon; oy++) {
              for (let ox = -1; ox <= 1; ox++) {
                const tx = px + ox;
                const ty = py + oy;
                if (
                  tx >= 0 &&
                  tx < st.width &&
                  ty >= 0 &&
                  ty < st.height &&
                  st.buildings[ty * st.width + tx] === BUILDING_PYLON
                ) {
                  hasNearbyPylon = true;
                  break;
                }
              }
            }
            if (!hasNearbyPylon && st.credits >= getBuildingBuildCost(st.config, BUILDING_PYLON)) {
              const cmd = tryPlaceNear(tick, px, py, BUILDING_PYLON, true);
              if (cmd !== null) {
                cmds.push(cmd);
                acted = true;
                break;
              }
            }
          }
          if (!acted && st.credits >= getBuildingBuildCost(st.config, BUILDING_EXTRACTOR)) {
            for (const [rx, ry] of richPocketCoords) {
              const cmd = tryPlace(tick, rx, ry, BUILDING_EXTRACTOR, true);
              if (cmd !== null) {
                cmds.push(cmd);
                acted = true;
                break;
              }
            }
          }
        }

        // 2. Maintain cardinal Relay Pylons (with slow reaction delay for imperfect beginner)
        if (
          !acted &&
          tick - lastPylonActionTick >= pylonRebuildCooldown &&
          st.credits >= getBuildingBuildCost(st.config, BUILDING_PYLON)
        ) {
          for (let i = 0; i < BEGINNER_SWEEP_FIXTURES.pylonOffsets.length; i++) {
            const off = BEGINNER_SWEEP_FIXTURES.pylonOffsets[i];
            if (off === undefined) continue;
            const tx = cx + off[0];
            const ty = cy + off[1];
            const cell = ty * st.width + tx;
            if (st.buildings[cell] !== BUILDING_NONE) continue;
            const cmd = tryPlace(tick, tx, ty, BUILDING_PYLON, true);
            if (cmd !== null) {
              cmds.push(cmd);
              lastPylonActionTick = tick;
              acted = true;
              break;
            }
          }
        }

        // 3. Occasional outer wall buffer
        if (
          !acted &&
          tick >= 400 &&
          wallCursor < BEGINNER_SWEEP_FIXTURES.wallOffsets.length &&
          st.credits >= getBuildingBuildCost(st.config, BUILDING_WALL) &&
          turretCursor % 4 === 3
        ) {
          const off = BEGINNER_SWEEP_FIXTURES.wallOffsets[wallCursor++];
          if (off !== undefined) {
            const cmd = tryPlace(tick, cx + off[0], cy + off[1], BUILDING_WALL, false);
            if (cmd !== null) {
              cmds.push(cmd);
              acted = true;
            }
          }
        }

        // 4. Place defense turret around the Core ring
        if (!acted) {
          const cycle =
            profile === 'imperfect_beginner'
              ? tick >= 2400
                ? BEGINNER_SWEEP_FIXTURES.beginnerLateTurretCycle
                : BEGINNER_SWEEP_FIXTURES.beginnerTurretCycle
              : tick >= 1400
                ? BEGINNER_SWEEP_FIXTURES.expandingMidCycle
                : BEGINNER_SWEEP_FIXTURES.expandingEarlyCycle;
          const desiredTurret = cycle[turretCursor % cycle.length] ?? BUILDING_TURRET_PULSE;
          if (st.credits >= getBuildingBuildCost(st.config, desiredTurret)) {
            const totalSlots = BEGINNER_SWEEP_FIXTURES.ringOffsets.length;
            for (let attempt = 0; attempt < totalSlots; attempt++) {
              const idx = (ringCursor + attempt) % totalSlots;
              const off = BEGINNER_SWEEP_FIXTURES.ringOffsets[idx];
              if (off === undefined) continue;
              const cmd = tryPlace(tick, cx + off[0], cy + off[1], desiredTurret, true);
              if (cmd !== null) {
                cmds.push(cmd);
                ringCursor = (idx + 1) % totalSlots;
                turretCursor++;
                break;
              }
            }
          }
        }
      }
    }

    for (let i = 0; i < cmds.length; i += 1) {
      const c = cmds[i];
      if (c !== undefined) {
        recordedCommands.push(c);
      }
    }
    sim.step(tick, cmds);
    if (st.matchStatus === MATCH_STATUS_DEFEAT || st.matchStatus === MATCH_STATUS_VICTORY) {
      break;
    }
  }

  return {
    seed,
    profile,
    config,
    commands: recordedCommands,
    hashes: sim.hash(),
    finalTick: st.tick,
    matchStatus: st.matchStatus,
    wave: st.wave,
    survivedTicks: st.matchEndTick > 0 ? st.matchEndTick : st.tick,
    coreHp: st.coreHp,
    totalKilled: st.totalKilled,
    peakIncomePerSec: st.peakIncomePerSec,
    placedCount,
    pylonsLost: st.pylonsLost,
  };
}

describe('Step 1e: Pylon Fall automated beginner playtest proxy sweeps', () => {
  it('defeats zero-build AFK players deterministically while sparing the 0:30 Calm opener', () => {
    for (const seed of BEGINNER_SWEEP_FIXTURES.afkSeeds) {
      const res = runPylonFallBeginnerBot(seed, 'afk');
      withPylonFallBotReproDump(res, () => {
        expect(res.matchStatus, `AFK seed ${seed} should lose`).toBe(MATCH_STATUS_DEFEAT);
        expect(res.coreHp).toBe(0);
        expect(res.survivedTicks).toBeGreaterThan(600);
        expect(res.survivedTicks).toBeLessThan(MATCH_CONFIG.durationTicks);
        expect(res.totalKilled).toBe(0);
      });
    }
  });

  it(
    'gives imperfect beginners a fair multi-wave runway across seeds without instant Wave 2 wipes',
    () => {
      const runs = BEGINNER_SWEEP_FIXTURES.seeds.map((seed) =>
        runPylonFallBeginnerBot(seed, 'imperfect_beginner'),
      );
      for (const res of runs) {
        withPylonFallBotReproDump(res, () => {
          expect(
            res.peakIncomePerSec,
            `beginner seed ${res.seed} should power starter extractors`,
          ).toBeGreaterThanOrEqual(STANDARD_CONFIG.passiveIncomePerSec + 12);
          expect(res.placedCount, `beginner seed ${res.seed} placed count`).toBeGreaterThanOrEqual(8);
          expect(
            res.wave,
            `beginner seed ${res.seed} wiped too early at tick ${res.survivedTicks} (wave ${res.wave}, kills=${res.totalKilled})`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            res.survivedTicks,
            `beginner seed ${res.seed} survived ticks`,
          ).toBeGreaterThanOrEqual(2400);
          expect(
            res.totalKilled,
            `beginner seed ${res.seed} kills`,
          ).toBeGreaterThanOrEqual(200);
          // Imperfect starter-only play should still feel genuine pressure (not lossless auto-win)
          expect(
            res.coreHp < STANDARD_CONFIG.coreMaxHp || res.matchStatus === MATCH_STATUS_DEFEAT,
            `beginner seed ${res.seed} should face real wave pressure`,
          ).toBe(true);
        });
      }
    },
    30_000,
  );

  it(
    'rewards expanding to Rich Ore and mixing Laser/Arc counters with higher income & deeper progression than starter-only play',
    () => {
      for (const seed of BEGINNER_SWEEP_FIXTURES.expandingSeeds) {
        const beginner = runPylonFallBeginnerBot(seed, 'imperfect_beginner');
        const expanding = runPylonFallBeginnerBot(seed, 'expanding_novice');
        withPylonFallBotReproDump(expanding, () => {
          expect(
            expanding.peakIncomePerSec,
            `seed ${seed} expanding peakIncome (${expanding.peakIncomePerSec}) should beat starter-only beginner (${beginner.peakIncomePerSec})`,
          ).toBeGreaterThan(beginner.peakIncomePerSec);
          expect(
            expanding.survivedTicks,
            `seed ${seed} expanding survival (${expanding.survivedTicks}) should meet or beat beginner (${beginner.survivedTicks})`,
          ).toBeGreaterThanOrEqual(beginner.survivedTicks);
          expect(
            expanding.totalKilled,
            `seed ${seed} expanding kills (${expanding.totalKilled}) should beat beginner (${beginner.totalKilled})`,
          ).toBeGreaterThan(beginner.totalKilled);
        });
      }
    },
    30_000,
  );

  it('dumps a replayBugBundle()-verified JSON repro artifact on bot-sweep failure', () => {
    const run = runPylonFallBeginnerBot(1337, 'afk');
    const tempDir = mkdtempSync(join(tmpdir(), 'pf-bot-repro-'));
    try {
      const { filePath, bundle } = dumpPylonFallBotReproBundle(
        run,
        'synthetic-bot-failure',
        tempDir,
      );
      const rawText = readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      expect(parsed).toEqual(bundle);

      const replayed = replayBugBundle({
        bundle,
        createSim: createSwarmSim,
        decodeConfig: (bytes) => readSwarmConfigLE(bytes, 0),
        decodeReplayCommandStream,
        digestSlotLabels: SWARM_DIGEST_SLOT_LABELS,
      });
      expect(replayed.replayedTick).toBe(run.finalTick);
      expect(digestsEqual(replayed.finalHashes, run.hashes)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
