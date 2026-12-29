import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32, Q10_SCALE, distSq } from '@terribleturtles/ironstep/sim';
import {
  ARC_CONDUIT_TUNING,
  ENEMY_AI_CHASE,
  ENEMY_AI_LUNGE,
  ENEMY_AI_TELEGRAPH,
  ENEMY_FLAG_ELITE,
  ENEMY_FLAG_REVERTED,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  ENEMY_RELOCATE_RADIUS_Q10,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_KILL,
  FX_KIND_RUNNER_HIT,
  MATCH_STATUS_VICTORY,
  MAX_ENDLESS_STAT,
  MAX_REBOOT_CHARGES,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_MED_PATCH,
  PICKUP_KIND_SUPPLY_CRATE,
  PROJ_KIND_ENEMY_BOLT,
  RUNNER_TUNING,
  SPAWN_TUNING,
  STAGE_LAYOUT_CORRIDOR_H,
  computeEnemyDamage,
  computeEnemyMaxHp,
  createDefaultNullSwarmConfig,
} from './config.ts';
import { findActiveBossIndex, pickEnemyKindForSurge, stepEnemies } from './enemies.ts';
import { compactDeadEnemies, damageEnemy, spawnEnemyAt } from './entities.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import type { NullSwarmSim } from './nullSwarmSim.ts';
import {
  applySystemRestore,
  captureRestorePoint,
  rebuildEnemySpatialGrid,
  resetTickFx,
  selectBestRestoreSlot,
} from './state.ts';
import type { NullSwarmState } from './state.ts';
import { stepProjectiles } from './weapons.ts';

function initCleanSim(
  seed = 0x7777,
  playerCount = 1,
): { sim: NullSwarmSim; state: NullSwarmState } {
  const sim = createNullSwarmSim();
  sim.init(
    seed,
    createDefaultNullSwarmConfig({ playerCount, stageLayout: STAGE_LAYOUT_CORRIDOR_H }),
  );
  const state = sim.getState();
  state.runnerWeaponLevels.fill(0);
  state.nextSpawnTick = 999_999;
  return { sim, state };
}

function countFxKind(state: NullSwarmState, kind: number): number {
  let n = 0;
  for (let i = 0; i < state.fxCount; i++) {
    if (state.fxBuffer[i * FX_STRIDE_I32] === kind) n++;
  }
  return n;
}

describe('Null Swarm enemies, boss AI, scaling, status effects & drops', () => {
  it('unlocks enemy archetypes strictly by Surge tier and never picks Kernel Warden as a normal spawn', () => {
    const { state } = initCleanSim(0x1111);

    const sampleKinds = (surge: number): Set<number> => {
      const seen = new Set<number>();
      for (let i = 0; i < 400; i++) {
        seen.add(pickEnemyKindForSurge(state, surge));
      }
      return seen;
    };

    expect(sampleKinds(0)).toEqual(new Set([ENEMY_KIND_NULL_MITE]));
    expect(sampleKinds(1)).toEqual(new Set([ENEMY_KIND_NULL_MITE]));
    expect(sampleKinds(2)).toEqual(new Set([ENEMY_KIND_NULL_MITE, ENEMY_KIND_FIREWALL_HULK]));
    expect(sampleKinds(4)).toEqual(
      new Set([ENEMY_KIND_NULL_MITE, ENEMY_KIND_FIREWALL_HULK, ENEMY_KIND_GLITCH_DASHER]),
    );
    expect(sampleKinds(6)).toEqual(
      new Set([
        ENEMY_KIND_NULL_MITE,
        ENEMY_KIND_FIREWALL_HULK,
        ENEMY_KIND_GLITCH_DASHER,
        ENEMY_KIND_LEECH_DRONE,
      ]),
    );
    expect(sampleKinds(20).has(ENEMY_KIND_KERNEL_WARDEN)).toBe(false);
  });

  it('scales enemy HP and damage linearly through Surge 10, quadratically in Endless, and clamps at MAX_ENDLESS_STAT', () => {
    // Surge 0 base values
    expect(computeEnemyMaxHp(ENEMY_KIND_NULL_MITE, 0)).toBe(18);
    expect(computeEnemyMaxHp(ENEMY_KIND_FIREWALL_HULK, 0)).toBe(72);
    expect(computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 0)).toBe(900);

    // Surge 10 (boundary of linear scaling: endlessBonus = 0)
    expect(computeEnemyMaxHp(ENEMY_KIND_NULL_MITE, 10)).toBe(18 + 10 * 6);
    expect(computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 10)).toBe(900 + 10 * 220);

    // Surge 15 (endless quadratic bonus: (15 - 10)^2 * 6 = 150 for regular, * 48 = 1200 for Warden)
    expect(computeEnemyMaxHp(ENEMY_KIND_NULL_MITE, 15)).toBe(18 + 15 * 6 + 25 * 6);
    expect(computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 15)).toBe(900 + 15 * 220 + 25 * 48);

    // Extreme tier clamps to Int32-safe MAX_ENDLESS_STAT (1_000_000_000)
    expect(computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 50_000)).toBe(MAX_ENDLESS_STAT);
    expect(computeEnemyDamage(ENEMY_KIND_KERNEL_WARDEN, 0)).toBe(20);
    expect(computeEnemyDamage(ENEMY_KIND_KERNEL_WARDEN, 10)).toBe(60);
  });

  it('Null Mite chases nearest runner, deals contact damage, and respects invuln/shields/dash', () => {
    const { state } = initCleanSim(0x2222, 2);
    // Runner 0 at (-2, 0), Runner 1 at (+2, 0); spawn Null Mite at (0, 0) -> equidistant -> lowest slot (0) wins tie-break
    const mite = spawnEnemyAt(state, 0, 0, ENEMY_KIND_NULL_MITE, 0);
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyPosX[mite]).toBe(-ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE].speedQ10PerTick);

    // Contact damage against runner 0
    state.enemyPosX[mite] = state.runnerPosX[0] ?? 0;
    state.enemyPosY[mite] = state.runnerPosY[0] ?? 0;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    const expectedDmg = computeEnemyDamage(ENEMY_KIND_NULL_MITE, 0);
    expect(state.runnerHp[0]).toBe(state.config.startingHp - expectedDmg);
    expect(state.runnerInvulnTicks[0]).toBe(RUNNER_TUNING.hitInvulnTicks);
    expect(countFxKind(state, FX_KIND_RUNNER_HIT)).toBe(1);

    // During invuln, reboot shield, lag shield, or dash -> 0 damage taken
    const hpAfterFirstHit = state.runnerHp[0] ?? 0;
    stepEnemies(state);
    expect(state.runnerHp[0]).toBe(hpAfterFirstHit);

    state.runnerInvulnTicks[0] = 0;
    state.runnerRebootShieldTicks[0] = 5;
    stepEnemies(state);
    expect(state.runnerHp[0]).toBe(hpAfterFirstHit);

    state.runnerRebootShieldTicks[0] = 0;
    state.runnerLagShieldTicks[0] = 5;
    stepEnemies(state);
    expect(state.runnerHp[0]).toBe(hpAfterFirstHit);

    state.runnerLagShieldTicks[0] = 0;
    state.runnerDashTicks[0] = 3;
    stepEnemies(state);
    expect(state.runnerHp[0]).toBe(hpAfterFirstHit);
  });

  it('Firewall Hulk resists knockback at half force compared to Null Mite', () => {
    const { state } = initCleanSim(0x2323);
    const mite = spawnEnemyAt(state, 4 * Q10_SCALE, 0, ENEMY_KIND_NULL_MITE, 0);
    const hulk = spawnEnemyAt(state, 4 * Q10_SCALE, 2 * Q10_SCALE, ENEMY_KIND_FIREWALL_HULK, 0);

    damageEnemy(state, mite, 1, 0, Q10_SCALE, 0, 600);
    damageEnemy(state, hulk, 1, 0, Q10_SCALE, 0, 600);

    const mitePush = (state.enemyPosX[mite] ?? 0) - 4 * Q10_SCALE;
    const hulkPush = (state.enemyPosX[hulk] ?? 0) - 4 * Q10_SCALE;
    expect(mitePush).toBe(600);
    expect(hulkPush).toBe(300);
  });

  it('Glitch Dasher executes CHASE -> TELEGRAPH -> LUNGE -> CHASE cooldown cycle and slows lunge when slowed', () => {
    const { state } = initCleanSim(0x3333);
    const dasher = spawnEnemyAt(state, 6 * Q10_SCALE, 0, ENEMY_KIND_GLITCH_DASHER, 4);
    expect(state.enemyState[dasher]).toBe(ENEMY_AI_CHASE);
    expect(state.enemyActionTimer[dasher]).toBe(24);

    // Clear initial timer to 1 so next tick enters TELEGRAPH
    state.enemyActionTimer[dasher] = 1;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyState[dasher]).toBe(ENEMY_AI_TELEGRAPH);
    expect(state.enemyActionTimer[dasher]).toBe(ENEMY_SPECIAL_TUNING.dasherWindupTicks);
    expect(state.enemyLungeVx[dasher]).toBe(-ENEMY_SPECIAL_TUNING.dasherLungeSpeedQ10);

    // During telegraph, dasher holds stationary for dasherWindupTicks (20) ticks
    const telegraphX = state.enemyPosX[dasher] ?? 0;
    for (let t = 0; t < ENEMY_SPECIAL_TUNING.dasherWindupTicks - 1; t++) {
      stepEnemies(state);
      expect(state.enemyState[dasher]).toBe(ENEMY_AI_TELEGRAPH);
      expect(state.enemyPosX[dasher]).toBe(telegraphX);
    }

    // Final telegraph tick transitions into LUNGE
    stepEnemies(state);
    expect(state.enemyState[dasher]).toBe(ENEMY_AI_LUNGE);
    expect(state.enemyActionTimer[dasher]).toBe(ENEMY_SPECIAL_TUNING.dasherLungeTicks);

    // Dasher lunges at dasherLungeSpeedQ10 (360) per tick for dasherLungeTicks (11) ticks, then returns to CHASE with cooldown 84
    state.runnerInvulnTicks[0] = 999;
    for (let t = 0; t < ENEMY_SPECIAL_TUNING.dasherLungeTicks; t++) {
      const prevX = state.enemyPosX[dasher] ?? 0;
      stepEnemies(state);
      expect(state.enemyPosX[dasher]).toBe(prevX - ENEMY_SPECIAL_TUNING.dasherLungeSpeedQ10);
    }
    expect(state.enemyState[dasher]).toBe(ENEMY_AI_CHASE);
    expect(state.enemyActionTimer[dasher]).toBe(ENEMY_SPECIAL_TUNING.dasherCooldownTicks);

    // Verify slowed Glitch Dasher locks a reduced lunge velocity (560/1024)
    state.enemyPosX[dasher] = 6 * Q10_SCALE;
    state.enemyPosY[dasher] = 0;
    state.enemySlowTicks[dasher] = 30;
    state.enemyActionTimer[dasher] = 1;
    stepEnemies(state);
    expect(state.enemyState[dasher]).toBe(ENEMY_AI_TELEGRAPH);
    const expectedSlowLunge = Math.trunc(
      (ENEMY_SPECIAL_TUNING.dasherLungeSpeedQ10 * ARC_CONDUIT_TUNING.slowSpeedFactorQ10) / Q10_SCALE,
    );
    expect(state.enemyLungeVx[dasher]).toBe(-expectedSlowLunge);
  });

  it('Leech Drone maintains preferred distance band and fires hostile bolts that damage runners', () => {
    const { state } = initCleanSim(0x4444);
    // 1. Too close (< 7 tiles): backs away from runner
    const closeDrone = spawnEnemyAt(state, 4 * Q10_SCALE, 0, ENEMY_KIND_LEECH_DRONE, 6);
    state.enemyActionTimer[closeDrone] = 99;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyPosX[closeDrone]).toBeGreaterThan(4 * Q10_SCALE);

    // 2. Too far (> 12 tiles): closes in toward runner
    state.enemyPosX[closeDrone] = 15 * Q10_SCALE;
    state.enemyPosY[closeDrone] = 0;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyPosX[closeDrone]).toBeLessThan(15 * Q10_SCALE);

    // 3. Inside sweet spot (9 tiles) with fireTimer=1: strafes tangentially and fires PROJ_KIND_ENEMY_BOLT
    state.enemyPosX[closeDrone] = 9 * Q10_SCALE;
    state.enemyPosY[closeDrone] = 0;
    state.enemyActionTimer[closeDrone] = 1;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyPosY[closeDrone]).not.toBe(0);
    expect(state.projectileCount).toBe(1);
    expect(state.projKind[0]).toBe(PROJ_KIND_ENEMY_BOLT);
    expect(state.projDamage[0]).toBe(computeEnemyDamage(ENEMY_KIND_LEECH_DRONE, 6));
    expect(state.enemyActionTimer[closeDrone]).toBe(ENEMY_SPECIAL_TUNING.leechFireCooldownTicks);

    // Step projectile until it strikes runner 0
    const startHp = state.runnerHp[0] ?? 100;
    for (let t = 0; t < 35 && state.projectileCount > 0; t++) {
      stepProjectiles(state);
    }
    expect(state.projectileCount).toBe(0);
    expect(state.runnerHp[0]).toBe(startHp - computeEnemyDamage(ENEMY_KIND_LEECH_DRONE, 6));
  });

  it('Kernel Warden executes telegraph -> AoE slam + 8 radial bolts and reports activeBoss HUD', () => {
    const { sim, state } = initCleanSim(0x5555);
    const boss = spawnEnemyAt(state, 4 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 9);
    expect(findActiveBossIndex(state)).toBe(boss);
    expect(state.enemyActionTimer[boss]).toBe(60);

    // Trigger telegraph on next tick
    state.enemyActionTimer[boss] = 1;
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);
    expect(state.enemyState[boss]).toBe(ENEMY_AI_TELEGRAPH);
    expect(state.enemyActionTimer[boss]).toBe(ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks);

    // Check activeBoss HUD telemetry during telegraph
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const hudDuringTelegraph = sim.packRenderFrame(buf, -1).hud;
    expect(hudDuringTelegraph?.activeBoss).toEqual({
      name: 'Kernel Warden',
      hp: computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 9),
      maxHp: computeEnemyMaxHp(ENEMY_KIND_KERNEL_WARDEN, 9),
      tier: 9,
      telegraphTicks: ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks,
      telegraphTotalTicks: ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks,
    });

    // Step through windup until slam detonation tick
    const startHp = state.runnerHp[0] ?? 100;
    for (let t = 0; t < ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks; t++) {
      resetTickFx(state);
      stepEnemies(state);
      if (t < ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks - 1) {
        expect(countFxKind(state, FX_KIND_BOSS_TELEGRAPH)).toBe(1);
      }
    }

    // Slam tick: emits FX_KIND_BOSS_SLAM, deals 160% base damage to runner inside 7 tiles, spawns 8 radial bolts
    expect(countFxKind(state, FX_KIND_BOSS_SLAM)).toBe(1);
    const baseDmg = computeEnemyDamage(ENEMY_KIND_KERNEL_WARDEN, 9);
    const expectedSlamDmg = Math.trunc((baseDmg * ENEMY_SPECIAL_TUNING.wardenSlamDamageMultPct) / 100);
    expect(state.runnerHp[0]).toBe(Math.max(0, startHp - expectedSlamDmg));
    expect(state.projectileCount).toBe(ENEMY_SPECIAL_TUNING.wardenRadialBolts);
    for (let b = 0; b < ENEMY_SPECIAL_TUNING.wardenRadialBolts; b++) {
      expect(state.projKind[b]).toBe(PROJ_KIND_ENEMY_BOLT);
      expect(state.projDamage[b]).toBe(baseDmg);
    }
    expect(state.enemyState[boss]).toBe(ENEMY_AI_CHASE);
    expect(state.enemyActionTimer[boss]).toBe(ENEMY_SPECIAL_TUNING.wardenSlamCooldownTicks);
  });

  it('drops exact loot for normal, Elite, and Boss enemies, and suppresses drops for ENEMY_FLAG_REVERTED enemies', () => {
    // 1. Normal enemy death -> drops Data Shard with xpValue and emits FX_KIND_KILL
    const a = initCleanSim(0x6101);
    const mite = spawnEnemyAt(a.state, 4 * Q10_SCALE, 0, ENEMY_KIND_NULL_MITE, 0);
    // Non-lethal hit sets hitFlashTicks = 4 and slowTicks
    expect(damageEnemy(a.state, mite, 5, 30)).toBe(false);
    expect(a.state.enemyHitFlashTicks[mite]).toBe(SPAWN_TUNING.hitFlashTicks);
    expect(a.state.enemySlowTicks[mite]).toBe(30);

    expect(damageEnemy(a.state, mite, 999)).toBe(true);
    compactDeadEnemies(a.state);
    expect(a.state.totalKills).toBe(1);
    expect(countFxKind(a.state, FX_KIND_KILL)).toBe(1);
    expect(a.state.pickupKind[0]).toBe(PICKUP_KIND_DATA_SHARD);
    expect(a.state.pickupValue[0]).toBe(ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE].xpValue);

    // 2. Elite enemy death -> Supply Crate + Med Patch (30) + 3x XP Data Shard
    const b = initCleanSim(0x6102);
    const elite = spawnEnemyAt(b.state, 4 * Q10_SCALE, 0, ENEMY_KIND_FIREWALL_HULK, 3, true, 350);
    expect((b.state.enemyFlags[elite] ?? 0) & ENEMY_FLAG_ELITE).toBe(ENEMY_FLAG_ELITE);
    expect(damageEnemy(b.state, elite, 99_999)).toBe(true);
    expect(b.state.pickupCount).toBe(3);
    expect(b.state.pickupKind[0]).toBe(PICKUP_KIND_SUPPLY_CRATE);
    expect(b.state.pickupKind[1]).toBe(PICKUP_KIND_MED_PATCH);
    expect(b.state.pickupValue[1]).toBe(SPAWN_TUNING.medPatchHealAmount);
    expect(b.state.pickupKind[2]).toBe(PICKUP_KIND_DATA_SHARD);
    expect(b.state.pickupValue[2]).toBe(ENEMY_TUNING_BY_KIND[ENEMY_KIND_FIREWALL_HULK].xpValue * 3);

    // 3. Kernel Warden death -> +1 bossDefeatedCount, +1 reboot charge (capped at 9), 8 data shards + 1 Supply Crate, MATCH_STATUS_VICTORY
    const c = initCleanSim(0x6103);
    c.state.rebootCharges = MAX_REBOOT_CHARGES - 1;
    const boss = spawnEnemyAt(c.state, 5 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 9);
    expect(damageEnemy(c.state, boss, 999_999)).toBe(true);
    expect(c.state.bossDefeatedCount).toBe(1);
    expect(c.state.rebootCharges).toBe(MAX_REBOOT_CHARGES);
    expect(c.state.climaxBossDefeated).toBe(true);
    expect(c.state.matchStatus).toBe(MATCH_STATUS_VICTORY);
    expect(c.state.pickupCount).toBe(ENEMY_SPECIAL_TUNING.wardenDeathShardCount + 1);
    expect(c.state.pickupKind[ENEMY_SPECIAL_TUNING.wardenDeathShardCount]).toBe(
      PICKUP_KIND_SUPPLY_CRATE,
    );

    // 4. Smart System Rollback marks restored enemies ENEMY_FLAG_REVERTED -> killing them yields ZERO drops & no bossDefeatedCount/rebootCharge farm
    const d = initCleanSim(0x6104);
    spawnEnemyAt(d.state, 5 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 9);
    spawnEnemyAt(d.state, 6 * Q10_SCALE, 0, ENEMY_KIND_NULL_MITE, 0);
    d.state.tick = 10;
    captureRestorePoint(d.state, false);
    d.state.tick = 200;
    const slot = selectBestRestoreSlot(d.state);
    expect(slot).not.toBeNull();
    if (slot === null) return;
    expect(slot.enemyCount).toBe(2);
    applySystemRestore(d.state, slot);

    expect(d.state.enemyCount).toBe(2);
    expect((d.state.enemyFlags[0] ?? 0) & ENEMY_FLAG_REVERTED).toBe(ENEMY_FLAG_REVERTED);
    expect((d.state.enemyFlags[1] ?? 0) & ENEMY_FLAG_REVERTED).toBe(ENEMY_FLAG_REVERTED);
    const chargesAfterReboot = d.state.rebootCharges;
    damageEnemy(d.state, 0, 999_999);
    damageEnemy(d.state, 1, 999_999);
    expect(d.state.pickupCount).toBe(0);
    expect(d.state.bossDefeatedCount).toBe(0);
    expect(d.state.rebootCharges).toBe(chargesAfterReboot);
  });

  it('relocates enemies that fall beyond ENEMY_RELOCATE_RADIUS_Q10 ahead of the squad', () => {
    const { state } = initCleanSim(0x7007);
    const farX = ENEMY_RELOCATE_RADIUS_Q10 + 4 * Q10_SCALE;
    const eid = spawnEnemyAt(state, farX, 0, ENEMY_KIND_NULL_MITE, 0);
    rebuildEnemySpatialGrid(state);
    stepEnemies(state);

    const newDistSq = distSq(
      (state.enemyPosX[eid] ?? 0) - (state.runnerPosX[0] ?? 0),
      (state.enemyPosY[eid] ?? 0) - (state.runnerPosY[0] ?? 0),
    );
    expect(newDistSq).toBeLessThanOrEqual(ENEMY_RELOCATE_RADIUS_Q10 * ENEMY_RELOCATE_RADIUS_Q10);
  });
});
