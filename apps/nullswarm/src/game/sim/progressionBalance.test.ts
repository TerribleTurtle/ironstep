import { describe, expect, it } from 'vitest';
import { Q10_SCALE, digestsEqual } from '@terribleturtles/ironstep/sim';
import {
  ENEMY_FLAG_ELITE,
  ENEMY_KIND_NULL_MITE,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  MINI_BOSS_SPAWN_TICKS,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_COUNT,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_SUPPLY_CRATE,
  PROJ_KIND_ENEMY_BOLT,
  RENDER_FLAG_HIT_FLASH,
  STAGE_LAYOUT_CORRIDOR_H,
  WEAPON_COUNT,
  WEAPON_MAX_LEVEL,
  WEAPON_NULL_BEAM,
  WEAPON_PULSE_SHARD,
  computeXpForNextLevel,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import { damageEnemy, spawnEnemyAt, spawnPickup } from './combat.ts';
import { generateDraftCardIds } from './draft.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';

describe('Wave 2: Survivor XP Curve, 6-Level Weapons, Knockback, Supply Crates & Evolutions', () => {
  it('paces XP steeply enough that a 5-minute solo run yields ~12-16 levels instead of 33+ spam', () => {
    expect(WEAPON_MAX_LEVEL).toBe(6);
    // Brisk opening hook (Lv1->2 is quick), then steepening curve
    expect(computeXpForNextLevel(1, 1)).toBeLessThanOrEqual(60);
    expect(computeXpForNextLevel(10, 1)).toBeGreaterThanOrEqual(2500);

    // Simulate a 4:30 (8,100-tick) solo run with a kiting + dash + weapon-picking bot
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 400,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(42069, cfg);
    let seq = 1;
    let lastMask = 0;

    for (let tick = 1; tick <= 8_099; tick++) {
      const st = sim.getState();
      if (st.matchStatus !== MATCH_STATUS_ACTIVE) break;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;

      // Summed repulsion vector from nearby enemies + soft corridor wall centering
      let repelX = 0;
      let repelY = -Math.trunc(ry / 4);
      let dangerClose = false;
      const scanSq = (12 * Q10_SCALE) * (12 * Q10_SCALE);
      const dangerSq = (2.2 * Q10_SCALE) * (2.2 * Q10_SCALE);
      for (let i = 0; i < st.enemyCount; i++) {
        const dx = rx - (st.enemyPosX[i] ?? 0);
        const dy = ry - (st.enemyPosY[i] ?? 0);
        const dSq = dx * dx + dy * dy;
        if (dSq < scanSq && dSq > 0) {
          const w = Math.max(1, Math.trunc(scanSq / Math.max(256, dSq)));
          repelX += Math.trunc((dx * w) / Q10_SCALE);
          repelY += Math.trunc((dy * w) / Q10_SCALE);
          if (dSq < dangerSq) dangerClose = true;
        }
      }
      for (let i = 0; i < st.projectileCount; i++) {
        if ((st.projKind[i] ?? 0) !== PROJ_KIND_ENEMY_BOLT) continue;
        const dx = rx - (st.projPosX[i] ?? 0);
        const dy = ry - (st.projPosY[i] ?? 0);
        const dSq = dx * dx + dy * dy;
        if (dSq < scanSq && dSq > 0) {
          const w = Math.max(2, Math.trunc((scanSq * 2) / Math.max(256, dSq)));
          repelX += Math.trunc((dx * w) / Q10_SCALE);
          repelY += Math.trunc((dy * w) / Q10_SCALE);
          if (dSq < dangerSq) dangerClose = true;
        }
      }

      let moveMask = 0;
      if (repelX > 128) moveMask |= INPUT_RIGHT;
      else if (repelX < -128) moveMask |= INPUT_LEFT;
      else moveMask |= (Math.trunc(tick / 240) & 1) === 0 ? INPUT_RIGHT : INPUT_LEFT;

      if (repelY > 128) moveMask |= INPUT_DOWN;
      else if (repelY < -128) moveMask |= INPUT_UP;

      const edgeDash =
        dangerClose && (st.runnerDashCooldown[0] ?? 0) === 0 ? 0x10 : 0;
      const pending = st.runnerPendingDrafts[0] ?? 0;
      const cmds = [];
      if (pending > 0) {
        // Pick a weapon card when offered (like a normal player building an arsenal)
        const nextDraftLvl = (st.runnerDraftCursor[0] ?? 1) + 1;
        const cards = generateDraftCardIds(st.seed, nextDraftLvl, 1);
        let pick: 1 | 2 | 3 = 1;
        for (let c = 0; c < 3; c++) {
          if ((cards[c] ?? 99) < WEAPON_COUNT) {
            pick = c === 0 ? 1 : c === 1 ? 2 : 3;
            break;
          }
        }
        cmds.push(createInputDeltaCmd(tick, seq++, 1, moveMask | edgeDash | (pick << 5)));
        lastMask = moveMask;
      } else if (moveMask !== lastMask || edgeDash !== 0) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, moveMask | edgeDash));
        lastMask = moveMask;
      }
      sim.step(tick, cmds);
    }

    const finalState = sim.getState();
    expect(
      finalState.matchStatus,
      `bot died at waveClock=${finalState.waveClockTicks} (surge ${finalState.surgeWave}), kills=${finalState.totalKills}, lvl=${finalState.teamLevel}, reboots=${finalState.totalReboots}`,
    ).toBe(MATCH_STATUS_ACTIVE);
    expect(finalState.totalKills).toBeGreaterThan(250);
    expect(finalState.teamLevel).toBeGreaterThanOrEqual(10);
    expect(finalState.teamLevel).toBeLessThanOrEqual(18);
  });

  it('applies enemy knockback, sets hit-flash render flag, and gives XP shards an anticipation pull-hop', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(7001, cfg);
    const st = sim.getState();

    // Spawn an enemy to the right of runner and hit it with knockback
    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;
    const eIdx = spawnEnemyAt(st, rx + 3 * Q10_SCALE, ry, ENEMY_KIND_NULL_MITE, 2);
    expect(eIdx).toBeGreaterThanOrEqual(0);
    const beforeX = st.enemyPosX[eIdx] ?? 0;

    damageEnemy(st, eIdx, 10, 0, Q10_SCALE, 0, 700);
    expect(st.enemyPosX[eIdx]).toBeGreaterThan(beforeX);
    expect(st.enemyHitFlashTicks[eIdx]).toBeGreaterThan(0);

    // Hit-flash flag is packed into render buffer
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const meta = sim.packRenderFrame(buf, 0);
    const words = new Int32Array(buf);
    let foundFlashing = false;
    for (let i = 0; i < meta.activeUnits; i++) {
      if (((words[i * 6 + 4] ?? 0) & RENDER_FLAG_HIT_FLASH) !== 0) {
        foundFlashing = true;
      }
    }
    expect(foundFlashing).toBe(true);

    // Spawn an XP shard inside magnet radius -> first magnet tick hops slightly away before pulling in
    spawnPickup(st, rx + 4 * Q10_SCALE, ry, PICKUP_KIND_DATA_SHARD, 15);
    const shardStartX = st.pickupPosX[0] ?? 0;
    sim.step(1, []);
    expect(st.pickupPosX[0]).toBeGreaterThan(shardStartX);
  });

  it('spawns 2:30 Mini-Boss with ELITE flag, evolves Lv6 weapon + matching passive on Supply Crate pickup, and roundtrips NSS3 snapshot', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 300,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(8088, cfg);
    const st = sim.getState();

    // Advance straight to 2:30 Mini-Boss tick
    st.waveClockTicks = MINI_BOSS_SPAWN_TICKS - 1;
    sim.step(1, []);
    let eliteCount = 0;
    for (let i = 0; i < st.enemyCount; i++) {
      if (((st.enemyFlags[i] ?? 0) & ENEMY_FLAG_ELITE) !== 0) {
        eliteCount++;
      }
    }
    expect(eliteCount).toBeGreaterThanOrEqual(1);

    // Max out Pulse Shard (Lv6) + grab matching Cooldown Trim passive (Lv1)
    st.runnerWeaponLevels[0 * WEAPON_COUNT + WEAPON_PULSE_SHARD] = WEAPON_MAX_LEVEL;
    st.runnerPassiveLevels[0 * PASSIVE_COUNT + PASSIVE_COOLDOWN_TRIM] = 1;
    // Also equip Null Beam Lv1 and face LEFT to verify facing-driven firing
    st.runnerWeaponLevels[0 * WEAPON_COUNT + WEAPON_NULL_BEAM] = 1;
    st.runnerFacingX[0] = -Q10_SCALE;
    st.runnerFacingY[0] = 0;

    // Drop a Supply Crate right on the runner -> evolves Pulse Shard!
    spawnPickup(st, st.runnerPosX[0] ?? 0, st.runnerPosY[0] ?? 0, PICKUP_KIND_SUPPLY_CRATE, 1);
    sim.step(2, []);

    expect(((st.runnerWeaponEvolved[0] ?? 0) & (1 << WEAPON_PULSE_SHARD)) !== 0).toBe(true);
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const meta = sim.packRenderFrame(buf, 0);
    expect(meta.hud?.lastCrateReveal).not.toBeNull();
    expect(meta.hud?.lastCrateReveal?.evolvedWeaponId).toBe(WEAPON_PULSE_SHARD);

    // Snapshot roundtrips evolved bitmask & crate reveal bit-identically
    const snap = sim.serialize();
    const restored = createNullSwarmSim();
    restored.deserialize(snap);
    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);
  });
});
