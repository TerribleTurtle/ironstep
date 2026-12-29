import { describe, expect, it } from 'vitest';
import {
  FX_STRIDE_I32,
  Q10_SCALE,
  UNIT_STRIDE_I32,
  digestsEqual,
} from '@terribleturtles/ironstep/sim';
import {
  ARC_CONDUIT_TUNING,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_NULL_MITE,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_PULSE_FIRE,
  LOGIC_BOMB_TUNING,
  MAX_ORBIT_BLADES,
  NANO_SEEKER_TUNING,
  NULL_BEAM_TUNING,
  ORBITING_BLADES_TUNING,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_COUNT,
  PASSIVE_KERNEL_ARMOR,
  PASSIVE_MAGNET_COIL,
  PASSIVE_OVERCLOCK_SPEED,
  PROJ_KIND_LOGIC_BOMB,
  PROJ_KIND_NANO_SEEKER,
  PROJ_KIND_PULSE_SHARD,
  PULSE_SHARD_TUNING,
  RENDER_ENTITY_ORBIT_BLADE,
  RENDER_ENTITY_TYPE_MASK,
  STAGE_LAYOUT_CORRIDOR_H,
  WEAPON_ARC_CONDUIT,
  WEAPON_COUNT,
  WEAPON_LOGIC_BOMB,
  WEAPON_MAX_LEVEL,
  WEAPON_METADATA,
  WEAPON_NANO_SEEKER,
  WEAPON_NULL_BEAM,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
  createDefaultNullSwarmConfig,
} from './config.ts';
import type { PassiveId, WeaponId } from './config.ts';
import {
  compactDeadEnemies,
  damageEnemy,
  getEnemyHandle,
  spawnEnemyAt,
} from './entities.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import type { NullSwarmSim } from './nullSwarmSim.ts';
import { resolveSupplyCrate } from './progression.ts';
import { rebuildEnemySpatialGrid, resetTickFx } from './state.ts';
import type { NullSwarmState } from './state.ts';
import {
  computeOrbitBladePos,
  getOrbitBladeCount,
  getOrbitBladeRadiusQ10,
  stepProjectiles,
  stepRunnerWeapons,
} from './weapons.ts';

function initCleanSim(seed = 0x12345678): { sim: NullSwarmSim; state: NullSwarmState } {
  const sim = createNullSwarmSim();
  sim.init(seed, createDefaultNullSwarmConfig({ stageLayout: STAGE_LAYOUT_CORRIDOR_H }));
  const state = sim.getState();
  // Clear starting Pulse Shard so each test enables exact weapons under test
  state.runnerWeaponLevels.fill(0);
  state.runnerWeaponCooldowns.fill(0);
  state.runnerWeaponOverclock.fill(0);
  state.runnerWeaponEvolved.fill(0);
  state.runnerPassiveLevels.fill(0);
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

describe('Null Swarm weapons & evolutions business logic', () => {
  it('enforces exact Lv6 + paired passive evolution requirements across all 6 weapons via Supply Crate', () => {
    const pairs: readonly {
      readonly weaponId: WeaponId;
      readonly passiveId: PassiveId;
      readonly wrongPassiveId: PassiveId;
      readonly evoName: string;
    }[] = [
      {
        weaponId: WEAPON_PULSE_SHARD,
        passiveId: PASSIVE_COOLDOWN_TRIM,
        wrongPassiveId: PASSIVE_KERNEL_ARMOR,
        evoName: 'Hyper Railburst',
      },
      {
        weaponId: WEAPON_ARC_CONDUIT,
        passiveId: PASSIVE_MAGNET_COIL,
        wrongPassiveId: PASSIVE_COOLDOWN_TRIM,
        evoName: 'Storm Singularity',
      },
      {
        weaponId: WEAPON_ORBITING_BLADES,
        passiveId: PASSIVE_OVERCLOCK_SPEED,
        wrongPassiveId: PASSIVE_MAGNET_COIL,
        evoName: 'Sawblade Halo',
      },
      {
        weaponId: WEAPON_NULL_BEAM,
        passiveId: PASSIVE_COOLDOWN_TRIM,
        wrongPassiveId: PASSIVE_OVERCLOCK_SPEED,
        evoName: 'Void Lance',
      },
      {
        weaponId: WEAPON_LOGIC_BOMB,
        passiveId: PASSIVE_KERNEL_ARMOR,
        wrongPassiveId: PASSIVE_COOLDOWN_TRIM,
        evoName: 'Cluster Nova',
      },
      {
        weaponId: WEAPON_NANO_SEEKER,
        passiveId: PASSIVE_OVERCLOCK_SPEED,
        wrongPassiveId: PASSIVE_KERNEL_ARMOR,
        evoName: 'Swarm Barrage',
      },
    ];

    expect(pairs).toHaveLength(WEAPON_COUNT);

    for (const pair of pairs) {
      expect(WEAPON_METADATA[pair.weaponId]?.evolutionPassiveId).toBe(pair.passiveId);
      expect(WEAPON_METADATA[pair.weaponId]?.evolutionName).toBe(pair.evoName);

      // Case A: Lv5 + paired passive -> does NOT evolve yet; Jackpot levels it from Lv5 -> Lv6
      const a = initCleanSim(0xa00 + pair.weaponId);
      a.state.runnerWeaponLevels[pair.weaponId] = WEAPON_MAX_LEVEL - 1;
      a.state.runnerPassiveLevels[pair.passiveId] = 1;
      resolveSupplyCrate(a.state, 0);
      expect(a.state.runnerWeaponEvolved[0]).toBe(0);
      expect(a.state.runnerWeaponLevels[pair.weaponId]).toBe(WEAPON_MAX_LEVEL);
      expect(a.state.lastCrateRevealEvolvedWeapon).toBe(-1);
      expect(a.state.lastCrateRevealUpgradedCard).toBe(pair.weaponId);

      // Case B: Lv6 + WRONG passive -> does NOT evolve
      const b = initCleanSim(0xb00 + pair.weaponId);
      b.state.runnerWeaponLevels[pair.weaponId] = WEAPON_MAX_LEVEL;
      b.state.runnerPassiveLevels[pair.wrongPassiveId] = 2;
      resolveSupplyCrate(b.state, 0);
      expect(b.state.runnerWeaponEvolved[0]).toBe(0);
      expect(b.state.lastCrateRevealEvolvedWeapon).toBe(-1);

      // Case C: Lv6 + paired passive -> EVOLVES immediately and exposes HUD reveal
      const c = initCleanSim(0xc00 + pair.weaponId);
      c.state.runnerWeaponLevels[pair.weaponId] = WEAPON_MAX_LEVEL;
      c.state.runnerPassiveLevels[pair.passiveId] = 1;
      resolveSupplyCrate(c.state, 0);
      expect(c.state.runnerWeaponEvolved[0]).toBe(1 << pair.weaponId);
      expect(c.state.lastCrateRevealEvolvedWeapon).toBe(pair.weaponId);

      const buf = new ArrayBuffer(c.sim.getRenderBufferByteLength());
      const frame = c.sim.packRenderFrame(buf, -1);
      expect(frame.hud?.lastCrateReveal?.headline).toBe(`EVOLVED: ${pair.evoName}`);
      expect(frame.hud?.runners[0]?.evolvedWeaponMask).toBe(1 << pair.weaponId);
    }
  });

  it('Pulse Shard scales bolt count across Lv1/2/4/6, applies Overclock, and evolves to 5-bolt Hyper Railburst', () => {
    const levelCases: readonly { readonly lvl: number; readonly expectedBolts: number }[] = [
      { lvl: 1, expectedBolts: 1 },
      { lvl: 2, expectedBolts: 2 },
      { lvl: 4, expectedBolts: 3 },
      { lvl: 6, expectedBolts: 4 },
    ];

    for (const tc of levelCases) {
      const { state } = initCleanSim(0x100 + tc.lvl);
      state.runnerWeaponLevels[WEAPON_PULSE_SHARD] = tc.lvl;
      spawnEnemyAt(state, 5 * Q10_SCALE, 0, ENEMY_KIND_FIREWALL_HULK, 0);
      rebuildEnemySpatialGrid(state);

      stepRunnerWeapons(state);
      expect(state.projectileCount).toBe(tc.expectedBolts);
      const expectedDmg =
        PULSE_SHARD_TUNING.baseDamage + (tc.lvl - 1) * PULSE_SHARD_TUNING.damagePerUpgrade;
      for (let i = 0; i < tc.expectedBolts; i++) {
        expect(state.projKind[i]).toBe(PROJ_KIND_PULSE_SHARD);
        expect(state.projDamage[i]).toBe(expectedDmg);
      }
      expect(state.runnerWeaponCooldowns[WEAPON_PULSE_SHARD]).toBe(
        Math.max(PULSE_SHARD_TUNING.minCooldownTicks, PULSE_SHARD_TUNING.baseCooldownTicks - tc.lvl),
      );
      expect(countFxKind(state, FX_KIND_PULSE_FIRE)).toBe(1);
    }

    // Evolved Hyper Railburst + 2 Overclock stacks -> 5 bolts, 140% base dmg * 130% overclock
    const { state } = initCleanSim(0x1ff);
    state.runnerWeaponLevels[WEAPON_PULSE_SHARD] = WEAPON_MAX_LEVEL;
    state.runnerWeaponOverclock[WEAPON_PULSE_SHARD] = 2;
    state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 1;
    resolveSupplyCrate(state, 0);
    resetTickFx(state);

    const enemyIdx = spawnEnemyAt(state, 2 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 5);
    const startHp = state.enemyHp[enemyIdx] ?? 0;
    rebuildEnemySpatialGrid(state);
    stepRunnerWeapons(state);

    expect(state.projectileCount).toBe(5);
    const rawLv6 = PULSE_SHARD_TUNING.baseDamage + 5 * PULSE_SHARD_TUNING.damagePerUpgrade;
    const evoBase = Math.trunc((rawLv6 * 140) / 100);
    const expectedEvoDmg = Math.trunc((evoBase * 130) / 100);
    expect(state.projDamage[0]).toBe(expectedEvoDmg);
    // Cooldown: max(4, 11 - 6) = 5, trimmed by 8% -> trunc(5 * 92 / 100) = 4
    expect(state.runnerWeaponCooldowns[WEAPON_PULSE_SHARD]).toBe(4);

    // Advance projectiles to impact and verify exact damage on high-HP Warden (no 0-HP clamp truncation)
    for (let step = 0; step < 5; step++) {
      stepProjectiles(state);
    }
    const totalDamage = startHp - (state.enemyHp[enemyIdx] ?? startHp);
    expect(totalDamage).toBeGreaterThanOrEqual(expectedEvoDmg);
    expect(totalDamage % expectedEvoDmg).toBe(0);
  });

  it('Arc Conduit chains and slows targets and evolves into 12-chain Storm Singularity', () => {
    // Base Lv6 Arc Conduit: maxChains = min(9, 3 + 6) = 9
    const base = initCleanSim(0x201);
    base.state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = WEAPON_MAX_LEVEL;
    for (let i = 0; i < 12; i++) {
      spawnEnemyAt(base.state, (2 + i) * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    }
    rebuildEnemySpatialGrid(base.state);
    stepRunnerWeapons(base.state);

    const baseDmg = ARC_CONDUIT_TUNING.baseDamage + 5 * ARC_CONDUIT_TUNING.damagePerLevel;
    const baseSlow = ARC_CONDUIT_TUNING.baseSlowTicks + 5 * ARC_CONDUIT_TUNING.slowTicksPerLevel;
    let baseHitCount = 0;
    for (let i = 0; i < 12; i++) {
      if ((base.state.enemyHp[i] ?? 0) === (base.state.enemyMaxHp[i] ?? 0) - baseDmg) {
        baseHitCount++;
        // Kernel Warden receives half slow duration
        expect(base.state.enemySlowTicks[i]).toBe(Math.trunc(baseSlow / 2));
      }
    }
    expect(baseHitCount).toBe(9);
    expect(countFxKind(base.state, FX_KIND_ARC)).toBe(9);

    // Evolved Storm Singularity: chains to ALL 12 enemies, 150% damage, +40 slow ticks
    const evo = initCleanSim(0x202);
    evo.state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = WEAPON_MAX_LEVEL;
    evo.state.runnerPassiveLevels[PASSIVE_MAGNET_COIL] = 1;
    resolveSupplyCrate(evo.state, 0);
    resetTickFx(evo.state);

    for (let i = 0; i < 12; i++) {
      spawnEnemyAt(evo.state, (2 + i) * Q10_SCALE, 0, ENEMY_KIND_FIREWALL_HULK, 5);
    }
    rebuildEnemySpatialGrid(evo.state);
    stepRunnerWeapons(evo.state);

    const expectedEvoDmg = Math.trunc((baseDmg * 150) / 100);
    const expectedEvoSlow = baseSlow + 40;
    for (let i = 0; i < 12; i++) {
      expect(evo.state.enemyHp[i]).toBe((evo.state.enemyMaxHp[i] ?? 0) - expectedEvoDmg);
      expect(evo.state.enemySlowTicks[i]).toBe(expectedEvoSlow);
    }
    expect(countFxKind(evo.state, FX_KIND_ARC)).toBe(12);
  });

  it('Orbiting Blades scales count/radius/speed, honors hit cooldown, and evolves to 6-blade Sawblade Halo', () => {
    expect(getOrbitBladeCount(0, 0, false)).toBe(0);
    expect(getOrbitBladeCount(1, 0, false)).toBe(2);
    expect(getOrbitBladeCount(3, 0, false)).toBe(3);
    expect(getOrbitBladeCount(5, 0, false)).toBe(4);
    expect(getOrbitBladeCount(6, 0, false)).toBe(5);
    expect(getOrbitBladeCount(6, 1, false)).toBe(MAX_ORBIT_BLADES);
    expect(getOrbitBladeCount(6, 0, true)).toBe(MAX_ORBIT_BLADES);

    expect(getOrbitBladeRadiusQ10(1)).toBe(ORBITING_BLADES_TUNING.baseRadiusQ10);
    expect(getOrbitBladeRadiusQ10(6)).toBe(
      ORBITING_BLADES_TUNING.baseRadiusQ10 + 5 * ORBITING_BLADES_TUNING.radiusPerLevelQ10,
    );

    const { sim, state } = initCleanSim(0x301);
    state.runnerWeaponLevels[WEAPON_ORBITING_BLADES] = WEAPON_MAX_LEVEL;
    state.runnerPassiveLevels[PASSIVE_OVERCLOCK_SPEED] = 1;
    resolveSupplyCrate(state, 0);

    // Evolved Sawblade Halo advances angle by baseAngularStep(5) + trunc(6/2)(3) + 3 = 11
    const evoRadius = getOrbitBladeRadiusQ10(WEAPON_MAX_LEVEL) + 640;
    const targetPos = new Int32Array(2);
    computeOrbitBladePos(0, 0, 11, 0, MAX_ORBIT_BLADES, evoRadius, targetPos, 0);
    const eid = spawnEnemyAt(state, targetPos[0] ?? 0, targetPos[1] ?? 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    const maxHp = state.enemyMaxHp[eid] ?? 0;
    rebuildEnemySpatialGrid(state);

    stepRunnerWeapons(state);
    expect(state.runnerBladeAngle[0]).toBe(11);
    const rawLv6 =
      ORBITING_BLADES_TUNING.baseDamage + 5 * ORBITING_BLADES_TUNING.damagePerLevel;
    const evoDmg = Math.trunc((rawLv6 * 145) / 100);
    expect(state.enemyHp[eid]).toBe(maxHp - evoDmg);
    expect(state.enemyBladeCooldown[eid]).toBe(ORBITING_BLADES_TUNING.hitCooldownTicks);

    // Calling again immediately with enemyBladeCooldown > 0 must NOT double-hit the enemy
    state.runnerBladeAngle[0] = 0;
    state.enemyPosX[eid] = targetPos[0] ?? 0;
    state.enemyPosY[eid] = targetPos[1] ?? 0;
    rebuildEnemySpatialGrid(state);
    stepRunnerWeapons(state);
    expect(state.enemyHp[eid]).toBe(maxHp - evoDmg);

    // Render packing emits exact MAX_ORBIT_BLADES (6) blade entities
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const frame = sim.packRenderFrame(buf, -1);
    const arr = new Int32Array(buf);
    let bladesPacked = 0;
    for (let i = 0; i < frame.activeUnits; i++) {
      if (((arr[i * UNIT_STRIDE_I32 + 4] ?? 0) & RENDER_ENTITY_TYPE_MASK) === RENDER_ENTITY_ORBIT_BLADE) {
        bladesPacked++;
      }
    }
    expect(bladesPacked).toBe(MAX_ORBIT_BLADES);
  });

  it('Null Beam pierces forward corridor only, while evolved Void Lance fires bidirectional twin rail', () => {
    const base = initCleanSim(0x401);
    base.state.runnerWeaponLevels[WEAPON_NULL_BEAM] = WEAPON_MAX_LEVEL;
    base.state.runnerFacingX[0] = Q10_SCALE;
    base.state.runnerFacingY[0] = 0;
    const fwdBase = spawnEnemyAt(base.state, 6 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    const rearBase = spawnEnemyAt(base.state, -6 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    const offAxisBase = spawnEnemyAt(base.state, 6 * Q10_SCALE, 5 * Q10_SCALE, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(base.state);

    stepRunnerWeapons(base.state);
    const rawLv6 = NULL_BEAM_TUNING.baseDamage + 5 * NULL_BEAM_TUNING.damagePerLevel;
    expect(base.state.enemyHp[fwdBase]).toBe((base.state.enemyMaxHp[fwdBase] ?? 0) - rawLv6);
    expect(base.state.enemyHp[rearBase]).toBe(base.state.enemyMaxHp[rearBase]);
    expect(base.state.enemyHp[offAxisBase]).toBe(base.state.enemyMaxHp[offAxisBase]);
    expect(countFxKind(base.state, FX_KIND_BEAM)).toBe(1);

    // Evolved Void Lance: twin forward + rear rail, 150% damage, extended length (+6 tiles = 26 tiles)
    const evo = initCleanSim(0x402);
    evo.state.runnerWeaponLevels[WEAPON_NULL_BEAM] = WEAPON_MAX_LEVEL;
    evo.state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 1;
    resolveSupplyCrate(evo.state, 0);
    resetTickFx(evo.state);
    evo.state.runnerFacingX[0] = Q10_SCALE;
    evo.state.runnerFacingY[0] = 0;

    const fwdEvo = spawnEnemyAt(evo.state, 6 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    const rearEvo = spawnEnemyAt(evo.state, -14 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(evo.state);

    stepRunnerWeapons(evo.state);
    const evoDmg = Math.trunc((rawLv6 * 150) / 100);
    expect(evo.state.enemyHp[fwdEvo]).toBe((evo.state.enemyMaxHp[fwdEvo] ?? 0) - evoDmg);
    expect(evo.state.enemyHp[rearEvo]).toBe((evo.state.enemyMaxHp[rearEvo] ?? 0) - evoDmg);
    expect(countFxKind(evo.state, FX_KIND_BEAM)).toBe(2);
  });

  it('Logic Bomb lobs/detonates AoE mine and evolves into twin +50%-radius Cluster Nova', () => {
    const base = initCleanSim(0x501);
    base.state.runnerWeaponLevels[WEAPON_LOGIC_BOMB] = WEAPON_MAX_LEVEL;
    const eid = spawnEnemyAt(base.state, 4 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(base.state);

    stepRunnerWeapons(base.state);
    expect(base.state.projectileCount).toBe(1);
    expect(base.state.projKind[0]).toBe(PROJ_KIND_LOGIC_BOMB);
    const rawLv6 = LOGIC_BOMB_TUNING.baseDamage + 5 * LOGIC_BOMB_TUNING.damagePerLevel;
    const baseRadius =
      LOGIC_BOMB_TUNING.baseBlastRadiusQ10 + 5 * LOGIC_BOMB_TUNING.blastRadiusPerLevelQ10;
    expect(base.state.projDamage[0]).toBe(rawLv6);
    expect(base.state.projRadiusQ10[0]).toBe(baseRadius);

    // Step until proximity detonation after lobTicks (10)
    const startHp = base.state.enemyHp[eid] ?? 0;
    let detonated = false;
    for (let t = 0; t < LOGIC_BOMB_TUNING.fuseTicks + 2; t++) {
      stepProjectiles(base.state);
      if (countFxKind(base.state, FX_KIND_BOMB_BLAST) > 0) {
        detonated = true;
        break;
      }
    }
    expect(detonated).toBe(true);
    expect(base.state.projectileCount).toBe(0);
    expect(base.state.enemyHp[eid]).toBe(startHp - rawLv6);

    // Evolved Cluster Nova: spawns 2 opposing mines with 145% dmg and 150% blast radius
    const evo = initCleanSim(0x502);
    evo.state.runnerWeaponLevels[WEAPON_LOGIC_BOMB] = WEAPON_MAX_LEVEL;
    evo.state.runnerPassiveLevels[PASSIVE_KERNEL_ARMOR] = 1;
    resolveSupplyCrate(evo.state, 0);
    spawnEnemyAt(evo.state, 5 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(evo.state);

    stepRunnerWeapons(evo.state);
    expect(evo.state.projectileCount).toBe(2);
    expect(evo.state.projVelX[0]).toBe(-(evo.state.projVelX[1] ?? 0));
    expect(evo.state.projDamage[0]).toBe(Math.trunc((rawLv6 * 145) / 100));
    expect(evo.state.projRadiusQ10[0]).toBe(Math.trunc((baseRadius * 150) / 100));
  });

  it('Nano Seeker scales salvo count, re-locks on stale generational handle, and evolves into 5-missile Swarm Barrage', () => {
    const { state } = initCleanSim(0x601);
    state.runnerWeaponLevels[WEAPON_NANO_SEEKER] = 3; // 2 missiles
    const e1 = spawnEnemyAt(state, 6 * Q10_SCALE, 0, ENEMY_KIND_NULL_MITE, 0);
    const e2 = spawnEnemyAt(state, 0, 8 * Q10_SCALE, ENEMY_KIND_KERNEL_WARDEN, 0);
    const h1 = getEnemyHandle(state, e1);
    const h2 = getEnemyHandle(state, e2);
    rebuildEnemySpatialGrid(state);

    stepRunnerWeapons(state);
    expect(state.projectileCount).toBe(2);
    expect(state.projKind[0]).toBe(PROJ_KIND_NANO_SEEKER);
    expect(state.projTargetHandle[0]).toBe(h1);

    // Kill locked enemy e1 mid-flight -> next projectile tick MUST break stale handle and re-lock onto e2!
    damageEnemy(state, e1, 999);
    compactDeadEnemies(state);
    rebuildEnemySpatialGrid(state);
    stepProjectiles(state);
    expect(state.projTargetHandle[0]).toBe(h2);

    // Evolved Swarm Barrage -> 5 missiles, 135% dmg
    const evo = initCleanSim(0x602);
    evo.state.runnerWeaponLevels[WEAPON_NANO_SEEKER] = WEAPON_MAX_LEVEL;
    evo.state.runnerPassiveLevels[PASSIVE_OVERCLOCK_SPEED] = 1;
    resolveSupplyCrate(evo.state, 0);
    spawnEnemyAt(evo.state, 6 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(evo.state);

    stepRunnerWeapons(evo.state);
    expect(evo.state.projectileCount).toBe(5);
    const rawLv6 = NANO_SEEKER_TUNING.baseDamage + 5 * NANO_SEEKER_TUNING.damagePerLevel;
    expect(evo.state.projDamage[0]).toBe(Math.trunc((rawLv6 * 135) / 100));
  });

  it('scales weapon cooldowns with Cooldown Trim up to 60% cap and clamps to minCooldownTicks', () => {
    // Arc Conduit Lv1: baseCd=34, minCd=12
    const c1 = initCleanSim(0x701);
    c1.state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = 1;
    c1.state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 3; // 24% trim -> trunc(34 * 76 / 100) = 25
    spawnEnemyAt(c1.state, 4 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(c1.state);
    stepRunnerWeapons(c1.state);
    expect(c1.state.runnerWeaponCooldowns[WEAPON_ARC_CONDUIT]).toBe(25);

    // 10 stacks (80% raw) clamps to maxCooldownTrimPct (60%) -> trunc(34 * 40 / 100) = 13
    const c2 = initCleanSim(0x702);
    c2.state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = 1;
    c2.state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 10;
    spawnEnemyAt(c2.state, 4 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(c2.state);
    stepRunnerWeapons(c2.state);
    expect(c2.state.runnerWeaponCooldowns[WEAPON_ARC_CONDUIT]).toBe(13);

    // Lv6 Arc Conduit (rawCd=24) with 60% trim -> trunc(24 * 40 / 100) = 9, clamped up to minCooldownTicks (12)
    const c3 = initCleanSim(0x703);
    c3.state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = WEAPON_MAX_LEVEL;
    c3.state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 10;
    spawnEnemyAt(c3.state, 4 * Q10_SCALE, 0, ENEMY_KIND_KERNEL_WARDEN, 0);
    rebuildEnemySpatialGrid(c3.state);
    stepRunnerWeapons(c3.state);
    expect(c3.state.runnerWeaponCooldowns[WEAPON_ARC_CONDUIT]).toBe(
      ARC_CONDUIT_TUNING.minCooldownTicks,
    );
  });

  it('keeps all 6 evolved weapons bit-identical across independent deterministic runs', () => {
    const runMatch = (): ReturnType<NullSwarmSim['hash']> => {
      const { sim, state } = initCleanSim(0x999999);
      for (let w = 0; w < WEAPON_COUNT; w++) {
        state.runnerWeaponLevels[w] = WEAPON_MAX_LEVEL;
      }
      for (let k = 0; k < PASSIVE_COUNT; k++) {
        state.runnerPassiveLevels[k] = 2;
      }
      state.runnerWeaponEvolved[0] = 0x3f;
      state.nextSpawnTick = 10;
      for (let i = 0; i < 16; i++) {
        spawnEnemyAt(
          state,
          ((i % 2 === 0 ? 1 : -1) * (3 + (i % 7))) * Q10_SCALE,
          ((i % 5) - 2) * Q10_SCALE,
          ENEMY_KIND_FIREWALL_HULK,
          2,
        );
      }
      rebuildEnemySpatialGrid(state);
      for (let t = 1; t <= 45; t++) {
        sim.step(t, []);
      }
      return sim.hash();
    };

    const h1 = runMatch();
    const h2 = runMatch();
    expect(digestsEqual(h1, h2)).toBe(true);
  });
});
