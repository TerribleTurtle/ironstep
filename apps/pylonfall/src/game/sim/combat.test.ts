import { describe, expect, it } from 'vitest';
import { tileCenterQ10 } from '@terribleturtles/ironstep/sim';
import { firstDivergingDigestSlot, digestsEqual } from '@terribleturtles/ironstep/sim';
import { FX_STRIDE_I32, Q10_SCALE, UNIT_STRIDE_BYTES } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_DEFS,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  COMBAT_TUNING,
  FX_KIND_ARC,
  FX_KIND_MORTAR,
  FX_KIND_PULSE,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  STANDARD_CONFIG,
  TILE_OPEN,
  TURRET_BUILDING_IDS,
  TURRET_DEFS,
  UNIT_DEFS,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_BREAKER,
  UNIT_KIND_IDS,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  computeTurretHitDamage,
  computeUnitMeleeDamage,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getBuildingDef,
  getTurretDef,
  getUnitDef,
} from './config.ts';
import type { SwarmCommand, SwarmSimConfig } from './config.ts';
import { rebuildTopology, spawnUnit } from './state.ts';
import { SwarmSim, createSwarmSim } from './swarmSim.ts';

const COMBAT_FIXTURES = {
  seed: 0x21b0c0de,
  playerId: 1,
  highCredits: 10000,
  corridorHalfY: 10,
  corridorMinX: -24,
  corridorMaxX: 28,
  remotePylon1X: 5,
  remotePylon2X: 15,
  remoteTurretX: 22,
  nearTurretOffsetX: 4,
  targetOffsetTiles: 3,
  splashClusterCount: 6,
  arcChainUnitCount: 4,
  slowCompareTicks: 25,
  runnerFlankPylonOffsetY: -5,
  runnerSpawnOffsetX: 8,
  runnerFlankMaxTicks: 240,
  paritySplitTick: 250,
  parityFinalTick: 600,
} as const;

function createCombatConfig(): SwarmSimConfig {
  return {
    ...STANDARD_CONFIG,
    startingCredits: COMBAT_FIXTURES.highCredits,
  };
}

function clearOpenArena(sim: SwarmSim): { readonly cx: number; readonly cy: number } {
  const st = sim.getState();
  const cx = st.coreTileX;
  const cy = st.coreTileY;
  for (let dy = -COMBAT_FIXTURES.corridorHalfY; dy <= COMBAT_FIXTURES.corridorHalfY; dy++) {
    for (let dx = COMBAT_FIXTURES.corridorMinX; dx <= COMBAT_FIXTURES.corridorMaxX; dx++) {
      const tx = cx + dx;
      const ty = cy + dy;
      if (tx >= 1 && tx < st.width - 1 && ty >= 1 && ty < st.height - 1) {
        st.tiles[ty * st.width + tx] = TILE_OPEN;
      }
    }
  }
  rebuildTopology(st);
  return { cx, cy };
}

describe('Wave 2.1b combat registries, turret targeting, effects, flanking & determinism', () => {
  it('defines exhaustive TURRET_DEFS and UNIT_DEFS registries with consistent helpers', () => {
    for (const turretId of TURRET_BUILDING_IDS) {
      const bDef = getBuildingDef(turretId);
      const tDef = getTurretDef(turretId);
      expect(bDef.id).toBe(turretId);
      expect(bDef.isTurret).toBe(true);
      expect(bDef.requiresPower).toBe(true);
      expect(bDef.placeable).toBe(true);
      expect(tDef).toBe(TURRET_DEFS[turretId]);
      expect(tDef?.rangeTiles).toBeGreaterThan(0);
      expect(tDef?.rangeQ10).toBe((tDef?.rangeTiles ?? 0) * Q10_SCALE);
      expect(tDef?.fireIntervalTicks).toBeGreaterThan(0);
      expect(tDef?.damage).toBeGreaterThan(0);
    }

    expect(getTurretDef(BUILDING_WALL)).toBeNull();
    expect(getTurretDef(BUILDING_PYLON)).toBeNull();

    for (const unitId of UNIT_KIND_IDS) {
      const uDef = getUnitDef(unitId);
      expect(uDef).toBe(UNIT_DEFS[unitId]);
      expect(uDef.maxHp).toBeGreaterThan(0);
      expect(uDef.speedQ10).toBeGreaterThan(0);
      expect(uDef.attackDamage).toBeGreaterThan(0);
    }

    // Distinct archetype roles
    expect(UNIT_DEFS[UNIT_KIND_BREAKER].armor).toBeGreaterThan(0);
    expect(UNIT_DEFS[UNIT_KIND_BREAKER].wallDamageScaleQ10).toBeGreaterThan(Q10_SCALE);
    expect(UNIT_DEFS[UNIT_KIND_RUNNER].targetsPylons).toBe(true);
    expect(UNIT_DEFS[UNIT_KIND_RUNNER].pylonDamageScaleQ10).toBeGreaterThan(Q10_SCALE);
    expect(UNIT_DEFS[UNIT_KIND_RUNNER].speedQ10).toBeGreaterThan(
      UNIT_DEFS[UNIT_KIND_SWARMER].speedQ10,
    );
    expect(UNIT_DEFS[UNIT_KIND_SWARMER].speedQ10).toBeGreaterThan(
      UNIT_DEFS[UNIT_KIND_BREAKER].speedQ10,
    );
  });

  it('gates turret fire strictly by BFS power and capacitor drain buffer while emitting compact FX', () => {
    const config = createCombatConfig();
    const sim = createSwarmSim();
    sim.init(COMBAT_FIXTURES.seed, config);
    const { cx, cy } = clearOpenArena(sim);
    const width = config.width;

    const pylon1X = cx + COMBAT_FIXTURES.remotePylon1X;
    const pylon2X = cx + COMBAT_FIXTURES.remotePylon2X;
    const turretX = cx + COMBAT_FIXTURES.remoteTurretX;
    const turretCell = cy * width + turretX;
    const renderBuf = new ArrayBuffer(config.maxUnits * UNIT_STRIDE_BYTES);

    // 1. Place remote Pulse turret out of Core range (unpowered) and spawn a Swarmer right next to it
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, COMBAT_FIXTURES.playerId, turretX, cy, BUILDING_TURRET_PULSE),
    ]);
    expect(sim.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_UNPOWERED);

    const enemyIdx = spawnUnit(
      sim.getState(),
      tileCenterQ10(turretX + COMBAT_FIXTURES.targetOffsetTiles),
      tileCenterQ10(cy),
      UNIT_KIND_SWARMER,
      UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
    );
    expect(enemyIdx).toBe(0);

    sim.step(2, []);
    const unpoweredFrame = sim.packRenderFrame(renderBuf, sim.getState().worldVersion);
    expect(sim.getState().hp[0]).toBe(UNIT_DEFS[UNIT_KIND_SWARMER].maxHp);
    expect(unpoweredFrame.fxEvents).toBeNull();

    // 2. Connect Relay Pylons -> turret powers up and fires on the same tick!
    const creditsBeforeConnect = sim.getState().credits;
    sim.step(3, [
      createPlaceBuildingCmd(3, 2, COMBAT_FIXTURES.playerId, pylon1X, cy, BUILDING_PYLON),
      createPlaceBuildingCmd(3, 3, COMBAT_FIXTURES.playerId, pylon2X, cy, BUILDING_PYLON),
    ]);
    expect(sim.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_POWERED);
    const expectedDmg = computeTurretHitDamage(
      TURRET_DEFS[BUILDING_TURRET_PULSE].damage,
      TURRET_DEFS[BUILDING_TURRET_PULSE].armorPierce,
      UNIT_DEFS[UNIT_KIND_SWARMER].armor,
    );
    expect(sim.getState().hp[0]).toBe(UNIT_DEFS[UNIT_KIND_SWARMER].maxHp - expectedDmg);

    const shotFrame = sim.packRenderFrame(renderBuf, sim.getState().worldVersion);
    expect(shotFrame.worldDelta).toBeNull();
    expect(shotFrame.fxEvents).not.toBeNull();
    expect(shotFrame.fxEvents?.length).toBe(FX_STRIDE_I32);
    expect(shotFrame.fxEvents?.[0]).toBe(FX_KIND_PULSE);

    // 3. Sever Pylon 1 -> turret enters DRAINING and continues firing until capacitor expires
    sim.step(4, [createRemoveBuildingCmd(4, 4, COMBAT_FIXTURES.playerId, pylon1X, cy)]);
    expect(sim.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_DRAINING);

    const pulseInterval = TURRET_DEFS[BUILDING_TURRET_PULSE].fireIntervalTicks;
    let tick = 4;
    for (let i = 0; i < pulseInterval * 3; i++) {
      tick++;
      sim.step(tick, []);
    }
    // Swarmer must have been killed while turret was draining its capacitor, awarding kill bounty
    expect(sim.getState().totalKilled).toBe(1);
    expect(sim.getState().activeUnits).toBe(0);
    expect(sim.getState().credits).toBeGreaterThan(
      creditsBeforeConnect -
        BUILDING_DEFS[BUILDING_PYLON].buildCost * 2 +
        BUILDING_DEFS[BUILDING_PYLON].refundCredits,
    );

    // 4. Exhaust remaining capacitor -> turret goes UNPOWERED and refuses to shoot a new enemy
    const capTicks = BUILDING_DEFS[BUILDING_TURRET_PULSE].capacitorTicks;
    for (let i = 0; i < capTicks; i++) {
      tick++;
      sim.step(tick, []);
    }
    expect(sim.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_UNPOWERED);

    spawnUnit(
      sim.getState(),
      tileCenterQ10(turretX + COMBAT_FIXTURES.targetOffsetTiles),
      tileCenterQ10(cy),
      UNIT_KIND_SWARMER,
      UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
    );
    tick++;
    sim.step(tick, []);
    expect(sim.getState().hp[0]).toBe(UNIT_DEFS[UNIT_KIND_SWARMER].maxHp);
    expect(sim.getState().fxCount).toBe(0);
  });

  it('enforces armor/pierce priority (Gatling vs Laser), Mortar AoE splash, and Arc chain + slow', () => {
    const config = createCombatConfig();

    // --- A. Armor vs Pierce & Laser 'armored' target priority ---
    const gatlingSim = createSwarmSim();
    gatlingSim.init(COMBAT_FIXTURES.seed, config);
    const gArena = clearOpenArena(gatlingSim);
    const gTurretX = gArena.cx + COMBAT_FIXTURES.nearTurretOffsetX;
    gatlingSim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        COMBAT_FIXTURES.playerId,
        gTurretX,
        gArena.cy,
        BUILDING_TURRET_GATLING,
      ),
    ]);
    spawnUnit(
      gatlingSim.getState(),
      tileCenterQ10(gTurretX + COMBAT_FIXTURES.targetOffsetTiles),
      tileCenterQ10(gArena.cy),
      UNIT_KIND_BREAKER,
      UNIT_DEFS[UNIT_KIND_BREAKER].maxHp,
    );
    gatlingSim.step(2, []);
    // Gatling (9 dmg, 0 pierce) vs Breaker (10 armor) -> minHitDamage (1)
    expect(gatlingSim.getState().hp[0]).toBe(
      UNIT_DEFS[UNIT_KIND_BREAKER].maxHp - COMBAT_TUNING.minHitDamage,
    );

    const laserSim = createSwarmSim();
    laserSim.init(COMBAT_FIXTURES.seed, config);
    const lArena = clearOpenArena(laserSim);
    const lTurretX = lArena.cx + COMBAT_FIXTURES.nearTurretOffsetX;
    laserSim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        COMBAT_FIXTURES.playerId,
        lTurretX,
        lArena.cy,
        BUILDING_TURRET_LASER,
      ),
    ]);
    // Spawn a closer unarmored Swarmer (dist 2) AND a farther Armored Breaker (dist 4)
    spawnUnit(
      laserSim.getState(),
      tileCenterQ10(lTurretX + 2),
      tileCenterQ10(lArena.cy),
      UNIT_KIND_SWARMER,
      UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
    );
    spawnUnit(
      laserSim.getState(),
      tileCenterQ10(lTurretX + 4),
      tileCenterQ10(lArena.cy),
      UNIT_KIND_BREAKER,
      UNIT_DEFS[UNIT_KIND_BREAKER].maxHp,
    );
    laserSim.step(2, []);
    // Laser must prioritize the Armored Breaker and pierce all 10 armor for full 56 dmg!
    expect(laserSim.getState().hp[0]).toBe(UNIT_DEFS[UNIT_KIND_SWARMER].maxHp);
    expect(laserSim.getState().hp[1]).toBe(
      UNIT_DEFS[UNIT_KIND_BREAKER].maxHp - TURRET_DEFS[BUILDING_TURRET_LASER].damage,
    );

    // --- B. Mortar AoE Splash ---
    const mortarSim = createSwarmSim();
    mortarSim.init(COMBAT_FIXTURES.seed, config);
    const mArena = clearOpenArena(mortarSim);
    const mTurretX = mArena.cx + COMBAT_FIXTURES.nearTurretOffsetX;
    mortarSim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        COMBAT_FIXTURES.playerId,
        mTurretX,
        mArena.cy,
        BUILDING_TURRET_MORTAR,
      ),
    ]);
    const clusterX = tileCenterQ10(mTurretX + 5);
    const clusterY = tileCenterQ10(mArena.cy);
    for (let i = 0; i < COMBAT_FIXTURES.splashClusterCount; i++) {
      spawnUnit(
        mortarSim.getState(),
        clusterX + i * 128,
        clusterY,
        UNIT_KIND_SWARMER,
        UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
      );
    }
    mortarSim.step(2, []);
    const mortarDmg = TURRET_DEFS[BUILDING_TURRET_MORTAR].damage;
    for (let i = 0; i < COMBAT_FIXTURES.splashClusterCount; i++) {
      expect(mortarSim.getState().hp[i]).toBe(
        UNIT_DEFS[UNIT_KIND_SWARMER].maxHp - mortarDmg,
      );
    }
    const renderBuf = new ArrayBuffer(config.maxUnits * UNIT_STRIDE_BYTES);
    const mortarMeta = mortarSim.packRenderFrame(renderBuf, mortarSim.getState().worldVersion);
    expect(mortarMeta.fxEvents?.[0]).toBe(FX_KIND_MORTAR);
    expect((mortarMeta.fxEvents?.[5] ?? 0) & 0xffff).toBe(
      TURRET_DEFS[BUILDING_TURRET_MORTAR].splashRadiusQ10,
    );

    // --- C. Arc Chain Lightning + Slow Speed Reduction ---
    const arcSim = createSwarmSim();
    arcSim.init(COMBAT_FIXTURES.seed, config);
    const aArena = clearOpenArena(arcSim);
    const aTurretX = aArena.cx + COMBAT_FIXTURES.nearTurretOffsetX;
    arcSim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        COMBAT_FIXTURES.playerId,
        aTurretX,
        aArena.cy,
        BUILDING_TURRET_ARC,
      ),
    ]);
    for (let i = 0; i < COMBAT_FIXTURES.arcChainUnitCount; i++) {
      spawnUnit(
        arcSim.getState(),
        tileCenterQ10(aTurretX + 3 + i),
        tileCenterQ10(aArena.cy),
        UNIT_KIND_SWARMER,
        UNIT_DEFS[UNIT_KIND_SWARMER].maxHp,
      );
    }
    arcSim.step(2, []);
    const arcState = arcSim.getState();
    const expectedChains = 1 + TURRET_DEFS[BUILDING_TURRET_ARC].chainCount;
    expect(arcState.fxCount).toBe(expectedChains);
    expect(arcState.fxBuffer[0]).toBe(FX_KIND_ARC);
    for (let i = 0; i < COMBAT_FIXTURES.arcChainUnitCount; i++) {
      expect(arcState.hp[i]).toBe(
        UNIT_DEFS[UNIT_KIND_SWARMER].maxHp - TURRET_DEFS[BUILDING_TURRET_ARC].damage,
      );
      expect(arcState.slowTicks[i]).toBe(TURRET_DEFS[BUILDING_TURRET_ARC].slowDurationTicks);
      expect((arcState.flags[i] ?? 0) & UNIT_FLAG_SLOWED).toBe(UNIT_FLAG_SLOWED);
    }

    // Verify slow physically reduces distance traveled over slowCompareTicks vs an unslowed control unit
    const slowedSim = createSwarmSim();
    slowedSim.init(COMBAT_FIXTURES.seed, config);
    const sArena = clearOpenArena(slowedSim);
    const startX = tileCenterQ10(sArena.cx + 15);
    const startY = tileCenterQ10(sArena.cy);
    spawnUnit(slowedSim.getState(), startX, startY, UNIT_KIND_SWARMER, 40);
    slowedSim.getState().slowTicks[0] = TURRET_DEFS[BUILDING_TURRET_ARC].slowDurationTicks;

    const controlSim = createSwarmSim();
    controlSim.init(COMBAT_FIXTURES.seed, config);
    clearOpenArena(controlSim);
    spawnUnit(controlSim.getState(), startX, startY, UNIT_KIND_SWARMER, 40);

    for (let t = 1; t <= COMBAT_FIXTURES.slowCompareTicks; t++) {
      slowedSim.step(t, []);
      controlSim.step(t, []);
    }
    const slowedTravel = startX - (slowedSim.getState().currX[0] ?? startX);
    const controlTravel = startX - (controlSim.getState().currX[0] ?? startX);
    expect(slowedTravel).toBeGreaterThan(0);
    expect(slowedTravel).toBeLessThan(Math.floor(controlTravel * 0.65));
  });

  it('routes Runners to flank and destroy exposed Relay Pylons, then pivot to Core, while Breakers deal bonus wall damage', () => {
    const config = createCombatConfig();
    const sim = createSwarmSim();
    sim.init(COMBAT_FIXTURES.seed, config);
    const { cx, cy } = clearOpenArena(sim);
    const width = config.width;

    const pylonX = cx;
    const pylonY = cy + COMBAT_FIXTURES.runnerFlankPylonOffsetY;
    const pylonCell = pylonY * width + pylonX;

    // Place an exposed Relay Pylon north of Core and spawn Runners northeast of Core
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, COMBAT_FIXTURES.playerId, pylonX, pylonY, BUILDING_PYLON),
      createSpawnSwarmCmd(
        1,
        2,
        COMBAT_FIXTURES.playerId,
        8,
        cx + COMBAT_FIXTURES.runnerSpawnOffsetX,
        cy + COMBAT_FIXTURES.runnerFlankPylonOffsetY + 2,
        UNIT_KIND_RUNNER,
      ),
    ]);
    expect(sim.getState().hasPylonFlowField).toBe(true);
    expect(sim.getState().buildings[pylonCell]).toBe(BUILDING_PYLON);

    const coreHpBefore = sim.getState().coreHp;
    let pylonDestroyedTick = -1;
    for (let t = 2; t <= COMBAT_FIXTURES.runnerFlankMaxTicks; t++) {
      sim.step(t, []);
      if (sim.getState().buildings[pylonCell] === BUILDING_NONE) {
        pylonDestroyedTick = t;
        break;
      }
    }

    // Runners flanked and destroyed the exposed Pylon without touching the Core first
    expect(pylonDestroyedTick).toBeGreaterThan(1);
    expect(sim.getState().coreHp).toBe(coreHpBefore);
    expect(sim.getState().hasPylonFlowField).toBe(false);

    // After all Pylons fall, surviving Runners pivot toward the Core and damage it
    for (let t = pylonDestroyedTick + 1; t <= pylonDestroyedTick + 140; t++) {
      sim.step(t, []);
    }
    expect(sim.getState().coreHp).toBeLessThan(coreHpBefore);

    // Verify Breaker bonus wall melee damage helper
    const breakerWallDmg = computeUnitMeleeDamage(
      UNIT_DEFS[UNIT_KIND_BREAKER].attackDamage,
      UNIT_DEFS[UNIT_KIND_BREAKER],
      BUILDING_DEFS[BUILDING_WALL],
    );
    const swarmerWallDmg = computeUnitMeleeDamage(
      UNIT_DEFS[UNIT_KIND_SWARMER].attackDamage,
      UNIT_DEFS[UNIT_KIND_SWARMER],
      BUILDING_DEFS[BUILDING_WALL],
    );
    expect(breakerWallDmg).toBe(33);
    expect(breakerWallDmg).toBeGreaterThan(UNIT_DEFS[UNIT_KIND_BREAKER].attackDamage);
    expect(breakerWallDmg).toBeGreaterThan(swarmerWallDmg * 2);
  });

  it('maintains bit-for-bit snapshot parity across all 5 turrets, 3 enemy archetypes, slow ticks, and pylon flanking', () => {
    const config = createCombatConfig();
    const cx = config.width >> 1;
    const cy = config.height >> 1;

    const commandsByTick = new Map<number, SwarmCommand[]>();
    const addCmd = (cmd: SwarmCommand): void => {
      const list = commandsByTick.get(cmd.tick) ?? [];
      list.push(cmd);
      commandsByTick.set(cmd.tick, list);
    };

    let seq = 1;
    // Tick 1: Build Relay Pylons, Walls, and all 5 Turret archetypes around Core
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + 6, cy, BUILDING_PYLON));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx - 6, cy, BUILDING_PYLON));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + 4, cy - 2, BUILDING_TURRET_PULSE));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + 4, cy + 2, BUILDING_TURRET_GATLING));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx - 4, cy - 2, BUILDING_TURRET_MORTAR));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx - 4, cy + 2, BUILDING_TURRET_LASER));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx, cy - 5, BUILDING_TURRET_ARC));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + 5, cy - 1, BUILDING_WALL));
    addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + 5, cy + 1, BUILDING_WALL));
    // Reinforce under Candidate v7 combined-arms tuning so Core survives past the tick-250 split
    const reinforcements: readonly (readonly [number, number, typeof BUILDING_TURRET_PULSE | typeof BUILDING_TURRET_GATLING | typeof BUILDING_TURRET_MORTAR | typeof BUILDING_TURRET_LASER | typeof BUILDING_TURRET_ARC])[] = [
      [4, 0, BUILDING_TURRET_MORTAR],
      [3, -3, BUILDING_TURRET_GATLING],
      [-4, 0, BUILDING_TURRET_LASER],
      [-3, -3, BUILDING_TURRET_LASER],
      [-2, -4, BUILDING_TURRET_PULSE],
      [2, -4, BUILDING_TURRET_GATLING],
      [3, 3, BUILDING_TURRET_LASER],
      [-3, 3, BUILDING_TURRET_MORTAR],
      [0, 4, BUILDING_TURRET_GATLING],
      [2, 4, BUILDING_TURRET_PULSE],
      [-2, 4, BUILDING_TURRET_ARC],
    ];
    for (const [dx, dy, id] of reinforcements) {
      addCmd(createPlaceBuildingCmd(1, seq++, COMBAT_FIXTURES.playerId, cx + dx, cy + dy, id));
    }

    // Mixed archetype waves before & after the snapshot split at tick 250
    addCmd(createSpawnSwarmCmd(10, seq++, COMBAT_FIXTURES.playerId, 60, cx + 11, cy, UNIT_KIND_SWARMER));
    addCmd(createSpawnSwarmCmd(20, seq++, COMBAT_FIXTURES.playerId, 16, cx - 11, cy, UNIT_KIND_BREAKER));
    addCmd(createSpawnSwarmCmd(30, seq++, COMBAT_FIXTURES.playerId, 24, cx, cy - 12, UNIT_KIND_RUNNER));
    addCmd(createSpawnSwarmCmd(180, seq++, COMBAT_FIXTURES.playerId, 50, cx + 10, cy + 3, UNIT_KIND_SWARMER));
    addCmd(createSpawnSwarmCmd(220, seq++, COMBAT_FIXTURES.playerId, 18, cx - 10, cy + 2, UNIT_KIND_BREAKER));
    addCmd(createSpawnSwarmCmd(240, seq++, COMBAT_FIXTURES.playerId, 20, cx + 9, cy - 6, UNIT_KIND_RUNNER));

    // Sever one pylon right before snapshot to test mid-drain turret combat + snapshot round-trip
    addCmd(createRemoveBuildingCmd(245, seq++, COMBAT_FIXTURES.playerId, cx + 6, cy));

    // Post-snapshot combat waves
    addCmd(createSpawnSwarmCmd(280, seq++, COMBAT_FIXTURES.playerId, 55, cx - 11, cy - 3, UNIT_KIND_SWARMER));
    addCmd(createSpawnSwarmCmd(340, seq++, COMBAT_FIXTURES.playerId, 20, cx + 11, cy, UNIT_KIND_BREAKER));
    addCmd(createSpawnSwarmCmd(400, seq, COMBAT_FIXTURES.playerId, 24, cx - 9, cy + 6, UNIT_KIND_RUNNER));

    // Run uninterrupted 0 -> 600
    const uninterrupted = createSwarmSim();
    uninterrupted.init(COMBAT_FIXTURES.seed, config);
    clearOpenArena(uninterrupted);
    for (let t = 1; t <= COMBAT_FIXTURES.parityFinalTick; t++) {
      uninterrupted.step(t, commandsByTick.get(t) ?? []);
    }
    const uninterruptedHash = uninterrupted.hash();

    // Run split 0 -> 250 -> serialize -> deserialize -> 251 -> 600
    const splitA = createSwarmSim();
    splitA.init(COMBAT_FIXTURES.seed, config);
    clearOpenArena(splitA);
    for (let t = 1; t <= COMBAT_FIXTURES.paritySplitTick; t++) {
      splitA.step(t, commandsByTick.get(t) ?? []);
    }
    const snapBytes = splitA.serialize();

    const splitB = new SwarmSim();
    splitB.deserialize(snapBytes);
    expect(firstDivergingDigestSlot(splitA.hash(), splitB.hash())).toBeNull();
    expect(digestsEqual(splitA.hash(), splitB.hash())).toBe(true);

    for (
      let t = COMBAT_FIXTURES.paritySplitTick + 1;
      t <= COMBAT_FIXTURES.parityFinalTick;
      t++
    ) {
      splitB.step(t, commandsByTick.get(t) ?? []);
    }
    const restoredHash = splitB.hash();

    expect(firstDivergingDigestSlot(uninterruptedHash, restoredHash)).toBeNull();
    expect(digestsEqual(uninterruptedHash, restoredHash)).toBe(true);
    expect(splitB.getState().totalKilled).toBeGreaterThan(40);
  });
});
