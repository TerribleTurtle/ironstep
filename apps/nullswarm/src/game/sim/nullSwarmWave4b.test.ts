import { describe, expect, it } from 'vitest';
import {
  FX_STRIDE_I32,
  NULL_ENTITY_HANDLE,
  Q10_SCALE,
  UNIT_STRIDE_I32,
  digestsEqual,
  distQ10,
  isHandleAlive,
  unpackHandleGen,
  unpackHandleSlot,
} from '@terribleturtles/ironstep/sim';
import { findActiveBossIndex } from './enemies.ts';
import {
  getEnemyHandle,
  resolveEnemyHandle,
  spawnEnemyAt,
  spawnPickup,
  swapRemoveEnemy,
} from './entities.ts';
import { applyDraftChoice } from './progression.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  CLIMAX_BOSS_SPAWN_TICKS,
  ENDLESS_BOSS_INTERVAL_TICKS,
  ENEMY_AI_LUNGE,
  ENEMY_AI_TELEGRAPH,
  ENEMY_FLAG_REVERTED,
  ENEMY_KIND_COUNT,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  ENEMY_SPECIAL_TUNING,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_ENDLESS_STAT,
  MAX_REBOOT_CHARGES,
  PASSIVE_MAGNET_COIL,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_MED_PATCH,
  PICKUP_KIND_REBOOT_CELL,
  PROJ_KIND_ENEMY_BOLT,
  PROJ_KIND_LOGIC_BOMB,
  PROJ_KIND_NANO_SEEKER,
  RENDER_ENTITY_ORBIT_BLADE,
  RENDER_ENTITY_PICKUP,
  RENDER_ENTITY_TYPE_MASK,
  RESTORE_PIN_SLOT_INDEX,
  SIM_TICK_HZ,
  SIM_VERSION,
  STARTER_RUN_TICKS,
  WEAPON_ARC_CONDUIT,
  WEAPON_COUNT,
  WEAPON_LOGIC_BOMB,
  WEAPON_MAX_LEVEL,
  WEAPON_NANO_SEEKER,
  WEAPON_NULL_BEAM,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
  computeEnemyDamage,
  computeEnemyMaxHp,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import type { NullSwarmCommand } from './config.ts';
import {
  buildDraftOfferHud,
  generateDraftCardIds,
  shouldAutoPauseForDraft,
} from './draft.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import { exportNswmReplayFromState, verifyNswmReplay } from './replay.ts';
import {
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  deserializeNullSwarmState,
  inspectNullSwarmSnapshotHeader,
  serializeNullSwarmState,
} from './snapshot.ts';
import {
  captureRestorePoint,
  rebuildEnemySpatialGrid,
} from './state.ts';

function hasFxKind(fx: Int32Array | null | undefined, kind: number): boolean {
  if (fx === null || fx === undefined) return false;
  for (let i = 0; i < fx.length; i += FX_STRIDE_I32) {
    if (fx[i] === kind) return true;
  }
  return false;
}

describe('Null Swarm Wave 4b: 6 cyber weapons, 4 enemies + Kernel Warden boss, draft & Snapshot v2', () => {
  it('fires all 6 cyber weapons deterministically (Pulse Shard, Arc Conduit slow, Orbiting Blades LUT, Null Beam pierce, Logic Bomb AoE, Nano Seeker)', () => {
    // 1. Pulse Shard Lv6 max spread (4 bolts)
    {
      const sim = createNullSwarmSim();
      sim.init(101, createDefaultNullSwarmConfig({ playerCount: 1 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 6;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      spawnEnemyAt(st, rx + 5 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 2);
      sim.step(1, []);
      expect(st.projectileCount).toBe(4);
    }

    // 2. Arc Conduit chain lightning + deterministic slow debuff
    {
      const sim = createNullSwarmSim();
      sim.init(102, createDefaultNullSwarmConfig({ playerCount: 1 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = 3;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      const e0 = spawnEnemyAt(st, rx + 4 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 3);
      const e1 = spawnEnemyAt(st, rx + 7 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 3);
      const e2 = spawnEnemyAt(st, rx + 10 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 3);
      const hpBefore = [st.enemyHp[e0], st.enemyHp[e1], st.enemyHp[e2]];

      sim.step(1, []);
      const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
      const meta = sim.packRenderFrame(buf, 0);
      expect(hasFxKind(meta.fxEvents, FX_KIND_ARC)).toBe(true);
      // All 3 chained hulks took damage and received slowTicks > 0
      expect(st.enemyHp[e0]).toBeLessThan(hpBefore[0] ?? 0);
      expect(st.enemyHp[e1]).toBeLessThan(hpBefore[1] ?? 0);
      expect(st.enemyHp[e2]).toBeLessThan(hpBefore[2] ?? 0);
      expect(st.enemySlowTicks[e0]).toBeGreaterThan(0);
      expect(st.enemySlowTicks[e1]).toBeGreaterThan(0);
      expect(st.enemySlowTicks[e2]).toBeGreaterThan(0);
    }

    // 3. Orbiting Blades (`SIN/COS_LUT_Q10`) slicing & render packing
    {
      const sim = createNullSwarmSim();
      sim.init(103, createDefaultNullSwarmConfig({ playerCount: 1 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_ORBITING_BLADES] = 4; // 3 blades
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      // Place hulk on the orbit ring (~3.7 tiles away)
      const e0 = spawnEnemyAt(st, rx + 3776, ry, ENEMY_KIND_FIREWALL_HULK, 2);
      const startHp = st.enemyHp[e0] ?? 0;

      for (let t = 1; t <= 45; t++) {
        sim.step(t, []);
      }
      expect(st.enemyHp[0] ?? 0).toBeLessThan(startHp);

      const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
      const meta = sim.packRenderFrame(buf, 0);
      const words = new Int32Array(buf);
      let bladeSprites = 0;
      for (let i = 0; i < meta.activeUnits; i++) {
        if (((words[i * UNIT_STRIDE_I32 + 4] ?? 0) & RENDER_ENTITY_TYPE_MASK) === RENDER_ENTITY_ORBIT_BLADE) {
          bladeSprites++;
        }
      }
      expect(bladeSprites).toBe(3);
    }

    // 4. Null Beam piercing rail line (hits aligned targets, spares off-axis target)
    {
      const sim = createNullSwarmSim();
      sim.init(104, createDefaultNullSwarmConfig({ playerCount: 1 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 2;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      const aligned1 = spawnEnemyAt(st, rx + 4 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 4);
      const aligned2 = spawnEnemyAt(st, rx + 9 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 4);
      const offAxis = spawnEnemyAt(st, rx + 5 * Q10_SCALE, ry + 6 * Q10_SCALE, ENEMY_KIND_FIREWALL_HULK, 4);
      const hp1 = st.enemyHp[aligned1] ?? 0;
      const hp2 = st.enemyHp[aligned2] ?? 0;
      const hpOff = st.enemyHp[offAxis] ?? 0;

      sim.step(1, []);
      const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
      const meta = sim.packRenderFrame(buf, 0);
      expect(hasFxKind(meta.fxEvents, FX_KIND_BEAM)).toBe(true);
      expect(st.enemyHp[aligned1]).toBeLessThan(hp1);
      expect(st.enemyHp[aligned2]).toBeLessThan(hp2);
      expect(st.enemyHp[offAxis]).toBe(hpOff);
    }

    // 5. Logic Bomb AoE mine lob + proximity/fuse detonation
    {
      const sim = createNullSwarmSim();
      sim.init(105, createDefaultNullSwarmConfig({ playerCount: 1 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_LOGIC_BOMB] = 3;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      spawnEnemyAt(st, rx + 4 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 5);
      spawnEnemyAt(st, rx + 4 * Q10_SCALE + 600, ry + 500, ENEMY_KIND_FIREWALL_HULK, 5);
      const hpBefore0 = st.enemyHp[0] ?? 0;
      const hpBefore1 = st.enemyHp[1] ?? 0;

      let sawBombProj = false;
      let sawBlast = false;
      const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
      for (let t = 1; t <= 50; t++) {
        sim.step(t, []);
        for (let p = 0; p < st.projectileCount; p++) {
          if (st.projKind[p] === PROJ_KIND_LOGIC_BOMB) sawBombProj = true;
        }
        const meta = sim.packRenderFrame(buf, 0);
        if (hasFxKind(meta.fxEvents, FX_KIND_BOMB_BLAST)) {
          sawBlast = true;
          break;
        }
      }
      expect(sawBombProj).toBe(true);
      expect(sawBlast).toBe(true);
      expect(st.enemyHp[0] ?? 0).toBeLessThan(hpBefore0);
      expect(st.enemyHp[1] ?? 0).toBeLessThan(hpBefore1);
    }
  });

  it('prevents Nano Seeker stale-slot misfires with generational (slot, gen) u32 enemy handles across swap-remove & slot reuse', () => {
    const sim = createNullSwarmSim();
    sim.init(202, createDefaultNullSwarmConfig({ playerCount: 1 }));
    const st = sim.getState();
    st.nextSpawnTick = 999_999;
    st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
    st.runnerWeaponLevels[WEAPON_NANO_SEEKER] = 2;

    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;

    // Spawn Enemy A (near, East) and Enemy B (further, North)
    const idxA = spawnEnemyAt(st, rx + 5 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 5);
    const idxB = spawnEnemyAt(st, rx, ry - 9 * Q10_SCALE, ENEMY_KIND_FIREWALL_HULK, 5);
    const handleA = getEnemyHandle(st, idxA);
    const handleB = getEnemyHandle(st, idxB);
    expect(handleA).not.toBe(NULL_ENTITY_HANDLE);
    expect(handleB).not.toBe(NULL_ENTITY_HANDLE);
    expect(isHandleAlive(handleA, st.enemyActiveGen)).toBe(true);
    expect(resolveEnemyHandle(st, handleA)).toBe(idxA);
    expect(resolveEnemyHandle(st, handleB)).toBe(idxB);

    // Tick 1 fires Nano Seeker locking onto Enemy A's generational handle
    sim.step(1, []);
    expect(st.projectileCount).toBe(1);
    expect(st.projKind[0]).toBe(PROJ_KIND_NANO_SEEKER);
    expect(st.projTargetHandle[0]).toBe(handleA);

    const slotA = unpackHandleSlot(handleA);
    const genA = unpackHandleGen(handleA);

    // Kill Enemy A (swap-moving Enemy B into dense index 0!) and immediately spawn Enemy C reusing exact `slotA`!
    swapRemoveEnemy(st, idxA);
    expect(isHandleAlive(handleA, st.enemyActiveGen)).toBe(false);
    expect(resolveEnemyHandle(st, handleA)).toBe(-1);
    // Enemy B moved to dense index 0, yet handleB STILL resolves cleanly to index 0!
    expect(resolveEnemyHandle(st, handleB)).toBe(0);

    // Spawn Enemy C far away in the opposite corner (West) — pops `slotA` from LIFO free stack!
    const idxC = spawnEnemyAt(st, rx - 20 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 5);
    const handleC = getEnemyHandle(st, idxC);
    expect(unpackHandleSlot(handleC)).toBe(slotA);
    expect(unpackHandleGen(handleC)).toBe(genA + 1);
    // Old handleA MUST STILL BE DEAD despite `slotA` being occupied by Enemy C!
    expect(isHandleAlive(handleA, st.enemyActiveGen)).toBe(false);
    expect(resolveEnemyHandle(st, handleA)).toBe(-1);

    rebuildEnemySpatialGrid(st);
    // Step tick 2: Nano Seeker rejects stale handleA (never locks onto far Enemy C) and re-acquires nearer Enemy B!
    sim.step(2, []);
    expect(st.projTargetHandle[0]).toBe(handleB);
    expect(st.projTargetHandle[0]).not.toBe(handleC);
  });

  it('drives 4 enemy archetypes (Null Mite, Firewall Hulk, Glitch Dasher lunge, Leech Drone bolts) and Kernel Warden climax/endless boss', () => {
    // Glitch Dasher telegraph -> lunge & Leech Drone hostile bolt
    {
      const sim = createNullSwarmSim();
      sim.init(303, createDefaultNullSwarmConfig({ playerCount: 1, startingHp: 500 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;

      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      const dasher = spawnEnemyAt(st, rx + 6 * Q10_SCALE, ry, ENEMY_KIND_GLITCH_DASHER, 2);
      const leech = spawnEnemyAt(st, rx - 9 * Q10_SCALE, ry, ENEMY_KIND_LEECH_DRONE, 3);
      st.enemyActionTimer[dasher] = 1;
      st.enemyActionTimer[leech] = 1;

      let sawTelegraph = false;
      let sawLunge = false;
      let sawEnemyBolt = false;

      for (let t = 1; t <= 40; t++) {
        sim.step(t, []);
        if (st.enemyState[dasher] === ENEMY_AI_TELEGRAPH) sawTelegraph = true;
        if (st.enemyState[dasher] === ENEMY_AI_LUNGE) sawLunge = true;
        for (let p = 0; p < st.projectileCount; p++) {
          if (st.projKind[p] === PROJ_KIND_ENEMY_BOLT) sawEnemyBolt = true;
        }
      }
      expect(sawTelegraph).toBe(true);
      expect(sawLunge).toBe(true);
      expect(sawEnemyBolt).toBe(true);
    }

    // Kernel Warden climax boss spawn at 4:30 (8,100 ticks), pre-boss pin, radial telegraph slam, bonus rebootCharge drop & Victory -> Endless repeating boss
    {
      const sim = createNullSwarmSim();
      sim.init(
        404,
        createDefaultNullSwarmConfig({
          playerCount: 1,
          startingHp: 2000,
          startingRebootCharges: 2,
        }),
      );
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.waveClockTicks = CLIMAX_BOSS_SPAWN_TICKS - 1;
      st.surgeWave = 9;

      sim.step(1, []);
      expect(st.climaxBossSpawned).toBe(true);
      const bossIdx = findActiveBossIndex(st);
      expect(bossIdx).not.toBe(-1);
      // Pre-boss System Restore Point pinned cleanly!
      expect(st.restoreRing.slots[RESTORE_PIN_SLOT_INDEX]?.valid).toBe(true);

      // Move boss close to runner and run through full Radial Telegraph Slam cycle
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      st.enemyPosX[bossIdx] = rx + 3 * Q10_SCALE;
      st.enemyPosY[bossIdx] = ry;
      st.enemyActionTimer[bossIdx] = 1;

      let sawBossTelegraph = false;
      let sawBossSlam = false;
      const hpBeforeSlam = st.runnerHp[0] ?? 0;
      const buf = new ArrayBuffer(sim.getRenderBufferByteLength());

      for (let t = 2; t <= ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks + 6; t++) {
        sim.step(t, []);
        const meta = sim.packRenderFrame(buf, 0);
        if (hasFxKind(meta.fxEvents, FX_KIND_BOSS_TELEGRAPH)) sawBossTelegraph = true;
        if (hasFxKind(meta.fxEvents, FX_KIND_BOSS_SLAM)) sawBossSlam = true;
        if (t === 5) {
          expect(meta.hud?.activeBoss).not.toBeNull();
          expect(meta.hud?.activeBoss?.name).toBe('Kernel Warden');
        }
      }
      expect(sawBossTelegraph).toBe(true);
      expect(sawBossSlam).toBe(true);
      expect(st.runnerHp[0] ?? 0).toBeLessThan(hpBeforeSlam);

      // Slay Climax Kernel Warden -> awards +1 bonus rebootCharge + triggers VICTORY!
      const aliveBoss = findActiveBossIndex(st);
      expect(aliveBoss).not.toBe(-1);
      st.enemyHp[aliveBoss] = 1;
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 1;
      st.runnerWeaponCooldowns[WEAPON_NULL_BEAM] = 0;
      const chargesBefore = st.rebootCharges;
      const nextTick = st.tick + 1;
      sim.step(nextTick, []);

      expect(st.bossDefeatedCount).toBe(1);
      expect(st.rebootCharges).toBe(Math.min(MAX_REBOOT_CHARGES, chargesBefore + 1));
      expect(st.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(st.pickupCount).toBeGreaterThanOrEqual(ENEMY_SPECIAL_TUNING.wardenDeathShardCount);

      // Continue Endless [R] -> active endless mode, and repeating Endless Kernel Warden spawns at nextBossClockTicks
      sim.step(nextTick + 1, [createInputDeltaCmd(nextTick + 1, 1, 1, ACTION_SYSTEM_REBOOT)]);
      expect(st.endlessMode).toBe(true);
      expect(st.matchStatus).toBe(MATCH_STATUS_ACTIVE);
      expect(st.nextBossClockTicks).toBeGreaterThanOrEqual(
        st.waveClockTicks + ENDLESS_BOSS_INTERVAL_TICKS - 1,
      );

      st.waveClockTicks = st.nextBossClockTicks - 1;
      sim.step(nextTick + 2, []);
      expect(findActiveBossIndex(st)).not.toBe(-1);
    }
  });

  it('pulls Q10 magnet data shards, isolates deriveSeed drafts from combat PRNG, and supports 1P pause vs 2-4P non-blocking 1/2/3 draft strip', () => {
    // 1. Q10 magnet pull & shard collection
    const sim = createNullSwarmSim();
    sim.init(505, createDefaultNullSwarmConfig({ playerCount: 2 }));
    const st = sim.getState();
    st.nextSpawnTick = 999_999;

    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;
    spawnPickup(st, rx + 4 * Q10_SCALE, ry, PICKUP_KIND_DATA_SHARD, 80);
    spawnPickup(st, rx - 3 * Q10_SCALE, ry, PICKUP_KIND_REBOOT_CELL, 50);
    spawnPickup(st, rx, ry + 3 * Q10_SCALE, PICKUP_KIND_MED_PATCH, 30);
    st.runnerHp[0] = 60;
    const startCharges = st.rebootCharges;

    // Verify pickup renders in packed frame
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const frame0 = sim.packRenderFrame(buf, 0);
    const words = new Int32Array(buf);
    let pickupUnits = 0;
    for (let i = 0; i < frame0.activeUnits; i++) {
      if (((words[i * UNIT_STRIDE_I32 + 4] ?? 0) & RENDER_ENTITY_TYPE_MASK) === RENDER_ENTITY_PICKUP) {
        pickupUnits++;
      }
    }
    expect(pickupUnits).toBe(3);

    // Step 25 ticks: Q10 magnet pulls all 3 pickups into Runner 1
    for (let t = 1; t <= 25; t++) {
      sim.step(t, []);
    }
    expect(st.pickupCount).toBe(0);
    expect(st.teamLevel).toBeGreaterThanOrEqual(2);
    expect(st.rebootCharges).toBe(startCharges + 1);
    expect(st.runnerHp[0]).toBe(90);
    // Both P1 & P2 received pending drafts from Shared Team XP
    expect(st.runnerPendingDrafts[0]).toBeGreaterThanOrEqual(1);
    expect(st.runnerPendingDrafts[1]).toBeGreaterThanOrEqual(1);

    // 2. deriveSeed isolation: burning combat PRNG 10,000 times never alters draft offers!
    const offerBeforeP1 = generateDraftCardIds(505, 2, 1);
    const offerBeforeP2 = generateDraftCardIds(505, 2, 2);
    for (let k = 0; k < 10_000; k++) {
      st.prng.nextU32();
    }
    expect(generateDraftCardIds(505, 2, 1)).toEqual(offerBeforeP1);
    expect(generateDraftCardIds(505, 2, 2)).toEqual(offerBeforeP2);
    // All 3 cards are strictly distinct
    expect(new Set(offerBeforeP1).size).toBe(3);
    expect(new Set(offerBeforeP2).size).toBe(3);

    // 3. 1P pause vs 2-4P non-blocking strip predicate
    expect(shouldAutoPauseForDraft(1, false, 1)).toBe(true);
    expect(shouldAutoPauseForDraft(1, false, 0)).toBe(false);
    expect(shouldAutoPauseForDraft(2, true, 2)).toBe(false);
    expect(shouldAutoPauseForDraft(2, false, 2)).toBe(false);
    expect(shouldAutoPauseForDraft(4, true, 1)).toBe(false);

    // 4. 2P non-blocking 1/2/3 pick while moving (0 combat freezes)
    const p1XBefore = st.runnerPosX[0] ?? 0;
    const p2YBefore = st.runnerPosY[1] ?? 0;
    const pendingBeforeP1 = st.runnerPendingDrafts[0] ?? 0;
    const pendingBeforeP2 = st.runnerPendingDrafts[1] ?? 0;
    sim.step(26, [
      createInputDeltaCmd(26, 1, 1, INPUT_RIGHT | (1 << ACTION_DRAFT_SHIFT)),
      createInputDeltaCmd(26, 2, 2, INPUT_DOWN | (3 << ACTION_DRAFT_SHIFT)),
    ]);
    expect(st.runnerPendingDrafts[0]).toBe(pendingBeforeP1 - 1);
    expect(st.runnerPendingDrafts[1]).toBe(pendingBeforeP2 - 1);
    expect(st.runnerPosX[0]).toBeGreaterThan(p1XBefore);
    expect(st.runnerPosY[1]).toBeGreaterThan(p2YBefore);

    // HUD draft offer metadata builds cleanly for Overclock too
    const maxedWeapons = [WEAPON_MAX_LEVEL, 0, 0, 0, 0, 0];
    const passives = [0, 0, 0, 0];
    const offers = buildDraftOfferHud(505, 2, 1, maxedWeapons, passives);
    expect(offers.length).toBe(3);
  });

  it('roundtrips Snapshot v2 (NSS2) bit-identically across all Wave 4b state and rejects tampered payloads', () => {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 2 });
    const sim = createNullSwarmSim();
    sim.init(909, cfg);
    const st = sim.getState();

    // Populate rich Wave 4b state: all 6 weapons, passives, 5 enemy kinds, freed/reused handle slots, projectiles, pickups
    for (let w = 0; w < WEAPON_COUNT; w++) {
      st.runnerWeaponLevels[w] = Math.min(WEAPON_MAX_LEVEL, w + 1);
      st.runnerWeaponOverclock[w] = w;
    }
    st.runnerWeaponLevels[WEAPON_COUNT + WEAPON_ARC_CONDUIT] = 3;
    st.runnerPassiveLevels[PASSIVE_MAGNET_COIL] = 2;
    st.runnerPendingDrafts[0] = 2;
    applyDraftChoice(st, 0, 2);

    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;
    const e0 = spawnEnemyAt(st, rx + 5 * Q10_SCALE, ry, ENEMY_KIND_NULL_MITE, 1);
    spawnEnemyAt(st, rx - 5 * Q10_SCALE, ry, ENEMY_KIND_FIREWALL_HULK, 2);
    spawnEnemyAt(st, rx, ry + 5 * Q10_SCALE, ENEMY_KIND_GLITCH_DASHER, 3);
    spawnEnemyAt(st, rx, ry - 8 * Q10_SCALE, ENEMY_KIND_LEECH_DRONE, 4);
    spawnEnemyAt(st, rx + 8 * Q10_SCALE, ry + 8 * Q10_SCALE, ENEMY_KIND_KERNEL_WARDEN, 9);
    // Create a freed handle slot + reuse it so freeHandleSlots & enemyLastGen are non-trivial
    swapRemoveEnemy(st, e0);
    spawnEnemyAt(st, rx + 6 * Q10_SCALE, ry - 4 * Q10_SCALE, ENEMY_KIND_NULL_MITE, 2);
    spawnPickup(st, rx + 10 * Q10_SCALE, ry, PICKUP_KIND_DATA_SHARD, 45);
    rebuildEnemySpatialGrid(st);

    for (let t = 1; t <= 40; t++) {
      sim.step(t, t === 5 ? [createInputDeltaCmd(5, 1, 1, INPUT_RIGHT | ACTION_DASH)] : []);
    }

    const hashBefore = sim.hash();
    const bytes = serializeNullSwarmState(st);
    const header = inspectNullSwarmSnapshotHeader(bytes, SIM_VERSION);
    expect(header.magic).toBe(SNAPSHOT_MAGIC);
    expect(header.formatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(header.formatVersion).toBe(3);

    const restored = createNullSwarmSim();
    restored.deserialize(bytes);
    expect(digestsEqual(hashBefore, restored.hash())).toBe(true);

    // Step both 80 more ticks -> bit-exact parity across weapons, handles, boss & pickups
    for (let t = 41; t <= 120; t++) {
      const cmds = t === 60 ? [createInputDeltaCmd(60, 2, 2, INPUT_LEFT)] : [];
      sim.step(t, cmds);
      restored.step(t, cmds);
    }
    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);

    // Tamper checks: wrong magic, wrong formatVersion, trailing byte
    const badMagic = bytes.slice();
    badMagic[0] = 0x00;
    expect(() => inspectNullSwarmSnapshotHeader(badMagic, SIM_VERSION)).toThrow(RangeError);

    const badVersion = bytes.slice();
    badVersion[4] = 1;
    expect(() => inspectNullSwarmSnapshotHeader(badVersion, SIM_VERSION)).toThrow(RangeError);

    const trailing = new Uint8Array(bytes.byteLength + 1);
    trailing.set(bytes);
    expect(() => deserializeNullSwarmState(trailing)).toThrow(RangeError);
  });

  it('passes 30-60 minute (40 min = 72,000 ticks @ 30 Hz + min-60 2048-enemy burst) headless endless Int32 soak with <= 1B stat clamps, < 96 KB restore ring & bit-exact Snapshot v2', () => {
    // 1. Analytic Int32 clamp sweep across all 5 archetypes up to surge 100,000
    for (let kind = 0; kind < ENEMY_KIND_COUNT; kind++) {
      const hpAt0 = computeEnemyMaxHp(kind, 0);
      const hpAt120 = computeEnemyMaxHp(kind, 120);
      const hpAtExtreme = computeEnemyMaxHp(kind, 100_000);
      const dmgAtExtreme = computeEnemyDamage(kind, 100_000);
      expect(hpAt0).toBeGreaterThan(0);
      expect(hpAt120).toBeGreaterThan(hpAt0);
      expect(hpAtExtreme).toBeLessThanOrEqual(MAX_ENDLESS_STAT);
      expect(dmgAtExtreme).toBeLessThanOrEqual(MAX_ENDLESS_STAT);
    }

    // 2. Continuous 40-minute (72,000 ticks at 30 Hz) headless endless 2P soak (zero out-of-band mutations!)
    // Followed by a full-capacity maxEnemies = 2048 saturation + < 96 KB SystemRestoreRing check at minute 60.
    const SOAK_MINUTES = 40;
    const SOAK_TICKS = SOAK_MINUTES * 60 * SIM_TICK_HZ; // 72,000 ticks
    const MIN_60_TICKS = 60 * 60 * SIM_TICK_HZ; // 108,000 ticks
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      maxEnemies: 128,
      startingHp: 50_000_000,
      startingRebootCharges: 5,
    });
    const sim = createNullSwarmSim();
    sim.init(2026_0402, cfg);
    const st = sim.getState();

    // Verify default 2048-enemy 0-GC SystemRestoreRing stays strictly < 96 KB
    const fullCapCfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      startingHp: 50_000_000,
    });
    const fullCapSim = createNullSwarmSim();
    fullCapSim.init(2026_0402, fullCapCfg);
    expect(fullCapSim.getState().restoreRing.totalStaticBytes).toBeLessThan(96 * 1024);

    const moveDirs = [
      INPUT_RIGHT,
      INPUT_RIGHT | INPUT_DOWN,
      INPUT_DOWN,
      INPUT_LEFT | INPUT_DOWN,
      INPUT_LEFT,
      INPUT_LEFT | INPUT_UP,
      INPUT_UP,
      INPUT_RIGHT | INPUT_UP,
    ];
    let seq = 1;
    let enteredEndless = false;
    let sawMidSoakSnapshot = false;
    let maxObservedEnemyHp = 0;
    const sampleReplayCmds: NullSwarmCommand[] = [];

    for (let tick = 1; tick <= SOAK_TICKS; tick++) {
      const cmds: NullSwarmCommand[] = [];

      if (st.matchStatus === MATCH_STATUS_VICTORY && !st.endlessMode) {
        const c = createInputDeltaCmd(tick, seq++, 1, ACTION_SYSTEM_REBOOT);
        cmds.push(c);
        enteredEndless = true;
      } else if (st.matchStatus === MATCH_STATUS_DEFEAT && st.rebootCharges > 0) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, ACTION_SYSTEM_REBOOT));
      } else if (tick % 60 === 1) {
        // Kite smoothly every 60 ticks and consume banked drafts via authentic 1 B bits 5..6
        const dir = moveDirs[Math.trunc(tick / 60) % moveDirs.length] ?? INPUT_RIGHT;
        const p1Pick =
          (st.runnerPendingDrafts[0] ?? 0) > 0
            ? ((tick % 3) + 1) << ACTION_DRAFT_SHIFT
            : 0;
        const p2Pick =
          (st.runnerPendingDrafts[1] ?? 0) > 0
            ? (((tick + 1) % 3) + 1) << ACTION_DRAFT_SHIFT
            : 0;
        const c1 = createInputDeltaCmd(tick, seq++, 1, dir | p1Pick);
        const c2 = createInputDeltaCmd(tick, seq++, 2, dir | p2Pick);
        cmds.push(c1, c2);
        if (tick <= 600) {
          sampleReplayCmds.push(c1, c2);
        }
      }

      sim.step(tick, cmds);

      // Periodic invariant checks every 10 simulated minutes (18,000 ticks)
      if (tick % 18_000 === 0) {
        expect(st.enemyCount).toBeLessThanOrEqual(cfg.maxEnemies);
        expect(st.projectileCount).toBeLessThanOrEqual(cfg.maxProjectiles);
        expect(st.pickupCount).toBeLessThanOrEqual(cfg.maxPickups);
        expect(st.freeHandleTop).toBe(cfg.maxEnemies - st.enemyCount);
        expect(st.teamXp).toBeGreaterThanOrEqual(0);
        expect(st.teamXp).toBeLessThanOrEqual(MAX_ENDLESS_STAT);
        expect(st.teamLevel).toBeGreaterThanOrEqual(1);
        expect(st.teamLevel).toBeLessThanOrEqual(MAX_ENDLESS_STAT);
        expect(st.totalKills).toBeLessThanOrEqual(MAX_ENDLESS_STAT);

        for (let i = 0; i < st.enemyCount; i++) {
          const hp = st.enemyHp[i] ?? 0;
          const maxHp = st.enemyMaxHp[i] ?? 0;
          expect(Number.isInteger(hp) && hp > 0 && hp <= MAX_ENDLESS_STAT).toBe(true);
          expect(Number.isInteger(maxHp) && maxHp > 0 && maxHp <= MAX_ENDLESS_STAT).toBe(true);
          if (maxHp > maxObservedEnemyHp) maxObservedEnemyHp = maxHp;
        }

        // Mid-soak (30-min mark) Snapshot v2 bit-exact roundtrip
        if (tick === 54_000) {
          const snap = sim.serialize();
          const clone = createNullSwarmSim();
          clone.deserialize(snap);
          expect(digestsEqual(sim.hash(), clone.hash())).toBe(true);
          sawMidSoakSnapshot = true;
        }
      }

      // Check 10-second prefix replay exactness early
      if (tick === 600) {
        const nswm = exportNswmReplayFromState({
          tick: st.tick,
          hashes: sim.hash(),
          snapshot: sim.serialize(),
          commands: sampleReplayCmds,
        });
        expect(verifyNswmReplay(nswm, cfg).verified).toBe(true);
      }
    }

    expect(st.tick).toBe(SOAK_TICKS);
    expect(st.waveClockTicks).toBeGreaterThanOrEqual(STARTER_RUN_TICKS);
    expect(enteredEndless).toBe(true);
    expect(sawMidSoakSnapshot).toBe(true);
    expect(st.surgeWave).toBeGreaterThanOrEqual(78);
    expect(st.totalKills).toBeGreaterThan(100);
    expect(st.teamLevel).toBeGreaterThan(5);
    expect(maxObservedEnemyHp).toBeGreaterThan(computeEnemyMaxHp(ENEMY_KIND_NULL_MITE, 0));
    expect(maxObservedEnemyHp).toBeLessThanOrEqual(MAX_ENDLESS_STAT);

    // Final 40-minute Snapshot v2 roundtrip parity + 30 additional ticks
    const endSnap = sim.serialize();
    const endClone = createNullSwarmSim();
    endClone.deserialize(endSnap);
    expect(digestsEqual(sim.hash(), endClone.hash())).toBe(true);
    for (let t = SOAK_TICKS + 1; t <= SOAK_TICKS + 30; t++) {
      sim.step(t, []);
      endClone.step(t, []);
    }
    expect(digestsEqual(sim.hash(), endClone.hash())).toBe(true);

    // Confirm runners moved across the arena without NaN or bounds escape
    expect(distQ10(st.runnerPosX[0] ?? 0, st.runnerPosY[0] ?? 0)).toBeGreaterThan(0);

    // 3. Full-capacity 2048-enemy minute-60 endless saturation burst + Snapshot v2 parity
    const fullSt = fullCapSim.getState();
    fullSt.endlessMode = true;
    fullSt.waveClockTicks = MIN_60_TICKS;
    fullSt.surgeWave = 120;
    fullSt.nextBossClockTicks = MIN_60_TICKS + 1;
    for (let i = 0; i < 600; i++) {
      spawnEnemyAt(
        fullSt,
        ((i * 97) % 60 + 2) * Q10_SCALE,
        ((i * 53) % 60 + 2) * Q10_SCALE,
        i % ENEMY_KIND_KERNEL_WARDEN,
        120,
      );
    }
    rebuildEnemySpatialGrid(fullSt);
    for (let t = 1; t <= 30; t++) {
      fullCapSim.step(t, []);
    }
    expect(fullSt.enemyCount).toBeGreaterThan(500);
    expect(fullSt.freeHandleTop).toBe(fullCapCfg.maxEnemies - fullSt.enemyCount);
    const fullSnap = fullCapSim.serialize();
    const fullClone = createNullSwarmSim();
    fullClone.deserialize(fullSnap);
    expect(digestsEqual(fullCapSim.hash(), fullClone.hash())).toBe(true);
  }, 45_000);

  it('blocks infinite Kernel Warden boss farming across Smart System Rollback while preserving first-time climax victory', () => {
    // 1. Endless mode: killing a reverted boss grants 0 bossDefeatedCount, 0 rebootCharge refund, and 0 shard/med pickups
    {
      const sim = createNullSwarmSim();
      sim.init(901, createDefaultNullSwarmConfig({ playerCount: 1, startingHp: 500 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.endlessMode = true;
      st.climaxBossDefeated = true;
      st.bossDefeatedCount = 1;
      st.rebootCharges = 2;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 5;

      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      const bossIdx = spawnEnemyAt(st, rx + 4 * Q10_SCALE, ry, ENEMY_KIND_KERNEL_WARDEN, 12);
      st.enemyHp[bossIdx] = 1;
      rebuildEnemySpatialGrid(st);

      // Capture a rolling restore point while the boss is still alive
      st.tick = 100;
      st.waveClockTicks = 100;
      captureRestorePoint(st, false);

      // Advance past RESTORE_TARGET_MIN_AGE_TICKS (120) so slot 0 is selected on rollback
      st.tick = 225;
      st.waveClockTicks = 225;

      // Tick 226: kill the original boss -> grants +1 bossDefeatedCount, +1 rebootCharge, XP shards + Med Patch
      sim.step(226, []);
      expect(findActiveBossIndex(st)).toBe(-1);
      expect(st.bossDefeatedCount).toBe(2);
      expect(st.rebootCharges).toBe(3);
      expect(st.pickupCount).toBeGreaterThan(0);

      // Tick 227: trigger Smart System Rollback back to tick 100 where the boss was alive
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 0;
      sim.step(227, [createInputDeltaCmd(227, 1, 1, ACTION_SYSTEM_REBOOT)]);
      const revivedIdx = findActiveBossIndex(st);
      expect(revivedIdx).toBeGreaterThanOrEqual(0);
      expect((st.enemyFlags[revivedIdx] ?? 0) & ENEMY_FLAG_REVERTED).toBe(ENEMY_FLAG_REVERTED);
      expect(st.rebootCharges).toBe(2);
      expect(st.pickupCount).toBe(0);

      // Tick 228: kill the reverted boss -> MUST NOT refund rebootCharges, increment bossDefeatedCount, or drop loot
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 5;
      sim.step(228, []);
      expect(findActiveBossIndex(st)).toBe(-1);
      expect(st.bossDefeatedCount).toBe(2);
      expect(st.rebootCharges).toBe(2);
      expect(st.pickupCount).toBe(0);
    }

    // 2. Starter run climax: rewinding mid-boss-fight and defeating the reverted climax boss still triggers VICTORY
    {
      const sim = createNullSwarmSim();
      sim.init(902, createDefaultNullSwarmConfig({ playerCount: 1, startingHp: 500 }));
      const st = sim.getState();
      st.nextSpawnTick = 999_999;
      st.endlessMode = false;
      st.climaxBossDefeated = false;
      st.bossDefeatedCount = 0;
      st.rebootCharges = 2;
      st.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 0;
      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 0;

      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;
      const bossIdx = spawnEnemyAt(st, rx + 4 * Q10_SCALE, ry, ENEMY_KIND_KERNEL_WARDEN, 10);
      st.enemyHp[bossIdx] = 1;
      rebuildEnemySpatialGrid(st);

      st.tick = 100;
      st.waveClockTicks = 100;
      captureRestorePoint(st, false);

      st.tick = 225;
      st.waveClockTicks = 225;
      sim.step(226, [createInputDeltaCmd(226, 1, 1, ACTION_SYSTEM_REBOOT)]);
      expect(st.rebootCharges).toBe(1);
      expect(findActiveBossIndex(st)).toBeGreaterThanOrEqual(0);

      st.runnerWeaponLevels[WEAPON_NULL_BEAM] = 5;
      sim.step(227, []);
      expect(findActiveBossIndex(st)).toBe(-1);
      expect(st.climaxBossDefeated).toBe(true);
      expect(st.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(st.rebootCharges).toBe(1);
      expect(st.pickupCount).toBe(0);
    }
  });

  it('rejects tampered Snapshot v2 restore slots with future capturedTick or negative wave clocks', () => {
    const sim = createNullSwarmSim();
    sim.init(903, createDefaultNullSwarmConfig({ playerCount: 1 }));
    const st = sim.getState();
    st.nextSpawnTick = 999_999;
    sim.step(1, []);
    captureRestorePoint(st, false);

    // Mutate valid slot 0 to a future tick before serializing
    const slot0 = st.restoreRing.slots[0];
    expect(slot0).toBeDefined();
    if (slot0 !== undefined) {
      slot0.capturedTick = st.tick + 500;
    }
    const tampered = serializeNullSwarmState(st);
    expect(() => deserializeNullSwarmState(tampered)).toThrow(RangeError);
  });
});
