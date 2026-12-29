import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32, Q10_SCALE } from '@terribleturtles/ironstep/sim';
import {
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  CLIMAX_BOSS_SPAWN_TICKS,
  DRAFT_CARD_COUNT,
  DRAFT_HISTORY_CAPACITY,
  ENDLESS_BOSS_INTERVAL_TICKS,
  ENEMY_FLAG_ELITE,
  ENEMY_KIND_KERNEL_WARDEN,
  FX_KIND_CRATE_OPEN,
  FX_KIND_LEVEL_UP,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_VICTORY,
  MAX_REBOOT_CHARGES,
  MINI_BOSS_SPAWN_TICKS,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_COUNT,
  PASSIVE_KERNEL_ARMOR,
  PASSIVE_MAGNET_COIL,
  PASSIVE_OVERCLOCK_SPEED,
  PASSIVE_TUNING,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_MED_PATCH,
  PICKUP_KIND_REBOOT_CELL,
  PICKUP_KIND_SUPPLY_CRATE,
  RUNNER_TUNING,
  SPAWN_TUNING,
  STAGE_LAYOUT_OPEN_FIELD,
  STARTER_RUN_TICKS,
  SURGE_INTERVAL_TICKS,
  WEAPON_ARC_CONDUIT,
  WEAPON_COUNT,
  WEAPON_LOGIC_BOMB,
  WEAPON_MAX_LEVEL,
  WEAPON_PULSE_SHARD,
  computeXpForNextLevel,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import { buildDraftOfferHud, generateDraftCardIds, shouldAutoPauseForDraft } from './draft.ts';
import { findActiveBossIndex } from './enemies.ts';
import { spawnPickup } from './entities.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import {
  applyDraftChoice,
  awardTeamXp,
  computeRunnerSpeedQ10,
  resolveSupplyCrate,
  stepPickups,
} from './progression.ts';

describe('Null Swarm progression, draft, Supply Crate & surge milestones', () => {
  it('handles XP gain, multi-level rollover, co-op shared XP scaling, and pending draft distribution', () => {
    const sim1 = createNullSwarmSim();
    sim1.init(0x1001, createDefaultNullSwarmConfig({ playerCount: 1 }));
    const s1 = sim1.getState();

    // Exact solo XP curve: Lv1=50, Lv2=110, Lv3=190, Lv4=300, Lv5=300+130+42=472
    expect(computeXpForNextLevel(1, 1)).toBe(50);
    expect(computeXpForNextLevel(2, 1)).toBe(110);
    expect(computeXpForNextLevel(3, 1)).toBe(190);
    expect(computeXpForNextLevel(4, 1)).toBe(300);
    expect(computeXpForNextLevel(5, 1)).toBe(472);

    // Award 370 XP in one burst -> crosses Lv1 (50) + Lv2 (110) + Lv3 (190) = 350, leaves 20 XP at Lv4
    awardTeamXp(s1, 370);
    expect(s1.teamLevel).toBe(4);
    expect(s1.teamXp).toBe(20);
    expect(s1.runnerPendingDrafts[0]).toBe(3);

    // Non-positive XP is a clean no-op
    awardTeamXp(s1, 0);
    awardTeamXp(s1, -50);
    expect(s1.teamLevel).toBe(4);
    expect(s1.teamXp).toBe(20);

    // Verify 3 FX_KIND_LEVEL_UP events were emitted
    let lvlFx = 0;
    for (let i = 0; i < s1.fxCount; i++) {
      if (s1.fxBuffer[i * FX_STRIDE_I32] === FX_KIND_LEVEL_UP) lvlFx++;
    }
    expect(lvlFx).toBe(3);

    // 3P Co-op: threshold scales by 100 + (3 - 1) * 35 = 170% -> Lv1 = trunc(50 * 170 / 100) = 85
    const sim3 = createNullSwarmSim();
    sim3.init(0x1002, createDefaultNullSwarmConfig({ playerCount: 3 }));
    const s3 = sim3.getState();
    expect(computeXpForNextLevel(1, 3)).toBe(85);
    expect(computeXpForNextLevel(2, 3)).toBe(187);

    // Crossing Lv1 (85) + Lv2 (187) = 272 gives ALL 3 runners 2 pending drafts simultaneously
    awardTeamXp(s3, 280);
    expect(s3.teamLevel).toBe(3);
    expect(s3.teamXp).toBe(8);
    expect(s3.runnerPendingDrafts[0]).toBe(2);
    expect(s3.runnerPendingDrafts[1]).toBe(2);
    expect(s3.runnerPendingDrafts[2]).toBe(2);

    // Auto-pause policy: solo pauses locally; co-op stays non-blocking (players pick independently via 1/2/3)
    expect(shouldAutoPauseForDraft(1, false, 1)).toBe(true);
    expect(shouldAutoPauseForDraft(1, false, 0)).toBe(false);
    expect(shouldAutoPauseForDraft(1, true, 1)).toBe(false);
    expect(shouldAutoPauseForDraft(3, true, 2)).toBe(false);
    expect(shouldAutoPauseForDraft(3, false, 2)).toBe(false);

    // Co-op independent draft picks via 1-byte commands: P1 picks card 1, P2 picks card 3, P3 banks both
    sim3.step(1, [
      createInputDeltaCmd(1, 0, 1, 1 << ACTION_DRAFT_SHIFT),
      createInputDeltaCmd(1, 1, 2, 3 << ACTION_DRAFT_SHIFT),
    ]);
    expect(s3.runnerPendingDrafts[0]).toBe(1);
    expect(s3.runnerPendingDrafts[1]).toBe(1);
    expect(s3.runnerPendingDrafts[2]).toBe(2);
    expect(s3.draftHistoryCount).toBe(2);
  });

  it('generates 3 distinct deterministic draft cards, applies weapon/overclock/passive picks, and guards bounds', () => {
    // 1. All 3 cards are distinct and in [0, DRAFT_CARD_COUNT - 1] across levels & slots
    for (let lvl = 2; lvl <= 25; lvl++) {
      for (let slot = 1; slot <= 4; slot++) {
        const [a, b, c] = generateDraftCardIds(0x5eedcafe, lvl, slot);
        expect(a).toBeGreaterThanOrEqual(0);
        expect(a).toBeLessThan(DRAFT_CARD_COUNT);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThan(DRAFT_CARD_COUNT);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThan(DRAFT_CARD_COUNT);
        expect(new Set([a, b, c]).size).toBe(3);
      }
    }

    const sim = createNullSwarmSim();
    sim.init(0x2020, createDefaultNullSwarmConfig({ playerCount: 1 }));
    const state = sim.getState();

    // Reject pick when no pending drafts, or invalid choice indices (0 / 4)
    expect(applyDraftChoice(state, 0, 1)).toBe(false);
    state.runnerPendingDrafts[0] = 2;
    expect(applyDraftChoice(state, 0, 0)).toBe(false);
    expect(applyDraftChoice(state, 0, 4)).toBe(false);
    expect(state.runnerPendingDrafts[0]).toBe(2);

    // Find a level where card 1 is a weapon and test both leveling and Overclock past Lv6
    const [card1] = generateDraftCardIds(state.seed, 2, 1);
    expect(applyDraftChoice(state, 0, 1)).toBe(true);
    expect(state.runnerPendingDrafts[0]).toBe(1);
    expect(state.runnerDraftCursor[0]).toBe(2);
    expect(state.runnerUpgradeLevel[0]).toBe(1);
    expect(state.draftHistoryCount).toBe(1);
    expect(state.draftHistory[0]).toBe((0 << 6) | (1 << 4) | (card1 & 0x0f));

    // Find a draftLevel that offers PASSIVE_KERNEL_ARMOR and verify +25 maxHp & +25 heal (when alive)
    let armorLevel = -1;
    let armorChoice = 1;
    for (let lvl = 3; lvl < 200; lvl++) {
      const ids = generateDraftCardIds(state.seed, lvl, 1);
      const pos = ids.indexOf(WEAPON_COUNT + PASSIVE_KERNEL_ARMOR);
      if (pos !== -1) {
        armorLevel = lvl;
        armorChoice = pos + 1;
        break;
      }
    }
    expect(armorLevel).toBeGreaterThanOrEqual(3);
    state.runnerDraftCursor[0] = armorLevel - 1;
    state.runnerPendingDrafts[0] = 2;
    state.runnerHp[0] = 50;
    const prevMaxHp = state.runnerMaxHp[0] ?? 100;
    expect(applyDraftChoice(state, 0, armorChoice)).toBe(true);
    expect(state.runnerMaxHp[0]).toBe(prevMaxHp + PASSIVE_TUNING.armorHpPerLevel);
    expect(state.runnerHp[0]).toBe(50 + PASSIVE_TUNING.armorHpPerLevel);

    // Kernel Armor on a dead runner (hp === 0) raises maxHp without resurrecting them
    state.runnerDraftCursor[0] = armorLevel - 1;
    state.runnerHp[0] = 0;
    expect(applyDraftChoice(state, 0, armorChoice)).toBe(true);
    expect(state.runnerMaxHp[0]).toBe(prevMaxHp + 2 * PASSIVE_TUNING.armorHpPerLevel);
    expect(state.runnerHp[0]).toBe(0);

    // Overclock when a weapon is already at WEAPON_MAX_LEVEL
    let weaponLevel = -1;
    let weaponChoice = 1;
    let weaponId = 0;
    for (let lvl = 3; lvl < 200; lvl++) {
      const ids = generateDraftCardIds(state.seed, lvl, 1);
      const pos = ids.findIndex((id) => id < WEAPON_COUNT);
      if (pos !== -1) {
        weaponLevel = lvl;
        weaponChoice = pos + 1;
        weaponId = ids[pos] ?? 0;
        break;
      }
    }
    state.runnerWeaponLevels[weaponId] = WEAPON_MAX_LEVEL;
    state.runnerDraftCursor[0] = weaponLevel - 1;
    state.runnerPendingDrafts[0] = 1;
    const offers = buildDraftOfferHud(
      state.seed,
      weaponLevel,
      1,
      Array.from(state.runnerWeaponLevels.subarray(0, WEAPON_COUNT)),
      Array.from(state.runnerPassiveLevels.subarray(0, PASSIVE_COUNT)),
    );
    expect(offers[weaponChoice - 1]?.overclock).toBe(true);
    expect(offers[weaponChoice - 1]?.nextLevel).toBe(WEAPON_MAX_LEVEL);
    expect(applyDraftChoice(state, 0, weaponChoice)).toBe(true);
    expect(state.runnerWeaponLevels[weaponId]).toBe(WEAPON_MAX_LEVEL);
    expect(state.runnerWeaponOverclock[weaponId]).toBe(1);

    // Overclock Servos speed passive caps cleanly at +100% (maxSpeedBonusPct)
    state.runnerPassiveLevels[PASSIVE_OVERCLOCK_SPEED] = 0;
    expect(computeRunnerSpeedQ10(state, 0, false)).toBe(RUNNER_TUNING.speedQ10PerTick);
    expect(computeRunnerSpeedQ10(state, 0, true)).toBe(RUNNER_TUNING.dashSpeedQ10PerTick);
    state.runnerPassiveLevels[PASSIVE_OVERCLOCK_SPEED] = 3; // +30%
    expect(computeRunnerSpeedQ10(state, 0, false)).toBe(
      Math.trunc((RUNNER_TUNING.speedQ10PerTick * 130) / 100),
    );
    state.runnerPassiveLevels[PASSIVE_OVERCLOCK_SPEED] = 25; // clamped to +100%
    expect(computeRunnerSpeedQ10(state, 0, false)).toBe(RUNNER_TUNING.speedQ10PerTick * 2);
    expect(computeRunnerSpeedQ10(state, 0, true)).toBe(RUNNER_TUNING.dashSpeedQ10PerTick * 2);

    // draftHistoryCount caps safely at DRAFT_HISTORY_CAPACITY (128) without overflow
    state.draftHistoryCount = DRAFT_HISTORY_CAPACITY;
    state.runnerPendingDrafts[0] = 1;
    expect(applyDraftChoice(state, 0, 1)).toBe(true);
    expect(state.draftHistoryCount).toBe(DRAFT_HISTORY_CAPACITY);
  });

  it('resolves Supply Crate priority: evolution -> highest non-maxed weapon jackpot (+30 HP +120 XP) -> Pulse Overclock fallback', () => {
    const sim = createNullSwarmSim();
    sim.init(0x3030, createDefaultNullSwarmConfig({ playerCount: 1 }));
    const state = sim.getState();

    // 1. Jackpot picks HIGHEST non-maxed owned weapon (Arc Lv4 beats Pulse Lv2 & Bomb Lv6 already maxed)
    state.runnerWeaponLevels[WEAPON_PULSE_SHARD] = 2;
    state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = 4;
    state.runnerWeaponLevels[WEAPON_LOGIC_BOMB] = WEAPON_MAX_LEVEL; // no Kernel Armor, so cannot evolve
    state.runnerHp[0] = 60;
    state.teamXp = 0;
    state.teamLevel = 1;

    resolveSupplyCrate(state, 0);
    expect(state.runnerWeaponLevels[WEAPON_ARC_CONDUIT]).toBe(5);
    expect(state.runnerWeaponLevels[WEAPON_PULSE_SHARD]).toBe(2);
    expect(state.runnerHp[0]).toBe(60 + SPAWN_TUNING.medPatchHealAmount);
    // +120 XP crosses Lv1 (50) -> Lv2 with 70 XP remaining and 1 pending draft!
    expect(state.teamLevel).toBe(2);
    expect(state.teamXp).toBe(70);
    expect(state.runnerPendingDrafts[0]).toBe(1);
    expect(state.lastCrateRevealEvolvedWeapon).toBe(-1);
    expect(state.lastCrateRevealUpgradedCard).toBe(WEAPON_ARC_CONDUIT);

    // 2. Fallback when ALL owned weapons are Lv6 and no evolution passive matches -> Overclocks Pulse Shard + heals (capped at maxHp) + 120 XP
    state.runnerWeaponLevels[WEAPON_PULSE_SHARD] = WEAPON_MAX_LEVEL;
    state.runnerWeaponLevels[WEAPON_ARC_CONDUIT] = WEAPON_MAX_LEVEL;
    state.runnerHp[0] = 95; // maxHp=100, should clamp to 100
    resolveSupplyCrate(state, 0);
    expect(state.runnerWeaponOverclock[WEAPON_PULSE_SHARD]).toBe(1);
    expect(state.runnerHp[0]).toBe(100);
    expect(state.lastCrateRevealUpgradedCard).toBe(WEAPON_PULSE_SHARD);

    // 3. Evolution takes strict priority over Jackpot and does NOT award jackpot XP/heal
    state.runnerPassiveLevels[PASSIVE_COOLDOWN_TRIM] = 1;
    state.runnerHp[0] = 50;
    const xpBeforeEvo = state.teamXp;
    const lvlBeforeEvo = state.teamLevel;
    resolveSupplyCrate(state, 0);
    expect(state.runnerWeaponEvolved[0]).toBe(1 << WEAPON_PULSE_SHARD);
    expect(state.runnerHp[0]).toBe(50);
    expect(state.teamXp).toBe(xpBeforeEvo);
    expect(state.teamLevel).toBe(lvlBeforeEvo);
    expect(state.lastCrateRevealEvolvedWeapon).toBe(WEAPON_PULSE_SHARD);

    let crateFx = 0;
    for (let i = 0; i < state.fxCount; i++) {
      if (state.fxBuffer[i * FX_STRIDE_I32] === FX_KIND_CRATE_OPEN) crateFx++;
    }
    expect(crateFx).toBe(3);
  });

  it('processes pickups: Magnet Coil XP bonus & range, anticipation hop, Reboot Cell cap fallback, Med Patch, Supply Crate, and TTL expiry', () => {
    const sim = createNullSwarmSim();
    sim.init(0x4040, createDefaultNullSwarmConfig({ playerCount: 1, startingRebootCharges: 8 }));
    const state = sim.getState();

    // Magnet Coil Lv2 -> +20% XP bonus and +4 tiles magnet range (6 + 4 = 10 tiles)
    state.runnerPassiveLevels[PASSIVE_MAGNET_COIL] = 2;

    // Shard placed 8 tiles away (outside base 6-tile magnet, inside boosted 10-tile magnet)
    // First 4 ticks: Vampire Survivors anticipation hop moves shard AWAY from runner before snapping in
    spawnPickup(state, 8 * Q10_SCALE, 0, PICKUP_KIND_DATA_SHARD, 20);
    stepPickups(state);
    expect(state.pickupPosX[0]).toBeGreaterThan(8 * Q10_SCALE);
    for (let t = 0; t < 4; t++) stepPickups(state);
    // By tick 5 (past pickupHopTicks = 4), shard pulls inward toward runner
    const afterPullX = state.pickupPosX[0] ?? 0;
    expect(afterPullX).toBeLessThan(8 * Q10_SCALE + 4 * SPAWN_TUNING.pickupHopSpeedQ10);

    // Direct pickup collection tests (placed at runner origin)
    state.pickupCount = 0;
    state.teamXp = 0;
    state.teamLevel = 1;
    spawnPickup(state, 0, 0, PICKUP_KIND_DATA_SHARD, 25); // 25 * 120% = 30 XP
    stepPickups(state);
    expect(state.teamXp).toBe(30);
    expect(state.pickupCount).toBe(0);

    // Reboot Cell: increments 8 -> 9 (MAX_REBOOT_CHARGES), then second cell converts to XP fallback
    spawnPickup(state, 0, 0, PICKUP_KIND_REBOOT_CELL, 15);
    stepPickups(state);
    expect(state.rebootCharges).toBe(MAX_REBOOT_CHARGES);
    expect(state.teamXp).toBe(30);

    spawnPickup(state, 0, 0, PICKUP_KIND_REBOOT_CELL, 15);
    stepPickups(state);
    expect(state.rebootCharges).toBe(MAX_REBOOT_CHARGES);
    expect(state.teamXp).toBe(45);

    // Med Patch heals up to maxHp
    state.runnerHp[0] = 65;
    spawnPickup(state, 0, 0, PICKUP_KIND_MED_PATCH, 25);
    stepPickups(state);
    expect(state.runnerHp[0]).toBe(90);

    // Supply Crate pickup triggers resolveSupplyCrate
    spawnPickup(state, 0, 0, PICKUP_KIND_SUPPLY_CRATE, 1);
    stepPickups(state);
    expect(state.lastCrateRevealTick).toBe(state.tick);
    expect(state.runnerWeaponLevels[WEAPON_PULSE_SHARD]).toBe(2);

    // Pickup TTL expiration removes out-of-range pickup cleanly
    spawnPickup(state, 20 * Q10_SCALE, 0, PICKUP_KIND_DATA_SHARD, 10);
    state.pickupTtl[0] = 1;
    stepPickups(state);
    expect(state.pickupCount).toBe(0);
  });

  it('triggers Surge bursts, roving Elites, Open Field encirclement ring, Mini-Boss, Climax Boss, Victory & Endless continuation', () => {
    const sim = createNullSwarmSim();
    sim.init(0x5050, createDefaultNullSwarmConfig({ stageLayout: STAGE_LAYOUT_OPEN_FIELD }));
    const state = sim.getState();
    state.runnerWeaponLevels.fill(0);
    state.nextSpawnTick = 999_999;

    // 1. Surge 2 on Open Field spawns burst + encirclement ring (min(24, 14 + 2) = 16 ring mites)
    state.waveClockTicks = 2 * SURGE_INTERVAL_TICKS - 1;
    state.surgeWave = 1;
    sim.step(1, []);
    expect(state.surgeWave).toBe(2);
    const expectedBurst2 = SPAWN_TUNING.surgeBurstBaseCount + 2 * SPAWN_TUNING.surgeBurstPerWave;
    expect(state.enemyCount).toBe(expectedBurst2 + 16);

    // 2. Surge 3 spawns roving Elite Firewall Hulk
    state.enemyCount = 0;
    state.waveClockTicks = 3 * SURGE_INTERVAL_TICKS - 1;
    state.surgeWave = 2;
    sim.step(2, []);
    expect(state.surgeWave).toBe(3);
    let elitesAtSurge3 = 0;
    for (let i = 0; i < state.enemyCount; i++) {
      if (((state.enemyFlags[i] ?? 0) & ENEMY_FLAG_ELITE) !== 0) elitesAtSurge3++;
    }
    expect(elitesAtSurge3).toBe(1);

    // 3. Mini-Boss at MINI_BOSS_SPAWN_TICKS (4500, Surge 5)
    state.enemyCount = 0;
    state.waveClockTicks = MINI_BOSS_SPAWN_TICKS - 1;
    state.surgeWave = 5;
    sim.step(3, []);
    expect(state.miniBossSpawned).toBe(true);
    let miniBossElites = 0;
    for (let i = 0; i < state.enemyCount; i++) {
      if (((state.enemyFlags[i] ?? 0) & ENEMY_FLAG_ELITE) !== 0) miniBossElites++;
    }
    expect(miniBossElites).toBe(1);

    // 4. Climax Kernel Warden at CLIMAX_BOSS_SPAWN_TICKS (8100, Surge 9)
    state.enemyCount = 0;
    state.waveClockTicks = CLIMAX_BOSS_SPAWN_TICKS - 1;
    state.surgeWave = 9;
    sim.step(4, []);
    expect(state.climaxBossSpawned).toBe(true);
    const bossIdx = findActiveBossIndex(state);
    expect(bossIdx).not.toBe(-1);
    expect(state.enemyKind[bossIdx]).toBe(ENEMY_KIND_KERNEL_WARDEN);

    // 5. Surviving to STARTER_RUN_TICKS (9000) triggers MATCH_STATUS_VICTORY
    state.enemyCount = 0;
    state.waveClockTicks = STARTER_RUN_TICKS - 1;
    state.surgeWave = 10;
    sim.step(5, []);
    expect(state.matchStatus).toBe(MATCH_STATUS_VICTORY);
    expect(state.endlessMode).toBe(false);

    // 6. Sending ACTION_SYSTEM_REBOOT during VICTORY enters Endless Mode cleanly without consuming a reboot charge
    const chargesBefore = state.rebootCharges;
    sim.step(6, [createInputDeltaCmd(6, 0, 1, ACTION_SYSTEM_REBOOT)]);
    expect(state.endlessMode).toBe(true);
    expect(state.matchStatus).toBe(MATCH_STATUS_ACTIVE);
    expect(state.rebootCharges).toBe(chargesBefore);
    expect(state.nextBossClockTicks).toBe(STARTER_RUN_TICKS + ENDLESS_BOSS_INTERVAL_TICKS);

    // 7. Endless Kernel Warden spawns at nextBossClockTicks and schedules the next one +5400 ticks later
    state.enemyCount = 0;
    state.waveClockTicks = state.nextBossClockTicks - 1;
    state.surgeWave = Math.trunc(state.waveClockTicks / SURGE_INTERVAL_TICKS);
    sim.step(7, []);
    expect(findActiveBossIndex(state)).not.toBe(-1);
    expect(state.nextBossClockTicks).toBe(
      STARTER_RUN_TICKS + 2 * ENDLESS_BOSS_INTERVAL_TICKS,
    );
  });
});
