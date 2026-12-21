import {
  NULL_ENTITY_HANDLE,
  Q10_SCALE,
  absInt,
  clampInt,
  cosQ10,
  distSq,
  isHandleAlive,
  isqrt,
  lerpQ10,
  mulQ10,
  nextHandleGen,
  packEntityHandle,
  scaleVecQ10,
  sinQ10,
  unpackHandleSlot,
} from '@terribleturtles/ironstep/sim';
import {
  ARC_CONDUIT_TUNING,
  DRAFT_HISTORY_CAPACITY,
  ENEMY_AI_CHASE,
  ENEMY_AI_LUNGE,
  ENEMY_AI_TELEGRAPH,
  ENEMY_FLAG_ELITE,
  ENEMY_FLAG_NONE,
  ENEMY_FLAG_REVERTED,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  ENEMY_RELOCATE_RADIUS_Q10,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_CRATE_OPEN,
  FX_KIND_HIT,
  FX_KIND_KILL,
  FX_KIND_LEVEL_UP,
  FX_KIND_PICKUP,
  FX_KIND_PULSE_FIRE,
  FX_KIND_RUNNER_HIT,
  LOGIC_BOMB_TUNING,
  MATCH_STATUS_VICTORY,
  MAX_ORBIT_BLADES,
  MAX_REBOOT_CHARGES,
  NANO_SEEKER_TUNING,
  NULL_BEAM_TUNING,
  ORBITING_BLADES_TUNING,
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
  PROJ_KIND_ENEMY_BOLT,
  PROJ_KIND_LOGIC_BOMB,
  PROJ_KIND_NANO_SEEKER,
  PROJ_KIND_PULSE_SHARD,
  PULSE_SHARD_TUNING,
  RUNNER_TUNING,
  SPAWN_TUNING,
  WEAPON_ARC_CONDUIT,
  WEAPON_COUNT,
  WEAPON_LOGIC_BOMB,
  WEAPON_MAX_LEVEL,
  WEAPON_METADATA,
  WEAPON_NANO_SEEKER,
  WEAPON_NULL_BEAM,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
  clampEndlessStat,
  computeEnemyDamage,
  computeEnemyMaxHp,
  computeXpForNextLevel,
} from './config.ts';
import { generateDraftCardIds } from './draft.ts';
import {
  clampAndSlideStagePos,
  clampStageWalls,
  computeOffscreenSpawnPos,
  isInsideStageBounds,
} from './stage.ts';
import {
  computeEnemySeparation,
  findNearestEnemy,
  pushTickFx,
  queryEnemiesInRadius,
} from './state.ts';
import type { NullSwarmState } from './state.ts';

/** Pack the live generational `u32` handle for dense enemy index `denseIdx`. */
export function getEnemyHandle(state: NullSwarmState, denseIdx: number): number {
  if (denseIdx < 0 || denseIdx >= state.enemyCount) {
    return NULL_ENTITY_HANDLE;
  }
  const hSlot = state.enemyHandleSlot[denseIdx] ?? 0;
  const gen = state.enemyActiveGen[hSlot] ?? 0;
  if (gen === 0) {
    return NULL_ENTITY_HANDLE;
  }
  return packEntityHandle(hSlot, gen);
}

/**
 * Resolve a generational `u32` enemy handle to its current dense enemy index,
 * or `-1` if the original enemy died (even when its slot was reused by a new enemy).
 */
export function resolveEnemyHandle(state: NullSwarmState, handle: number): number {
  if (!isHandleAlive(handle, state.enemyActiveGen)) {
    return -1;
  }
  const hSlot = unpackHandleSlot(handle);
  const denseIdx = state.handleSlotToEnemy[hSlot] ?? -1;
  if (denseIdx < 0 || denseIdx >= state.enemyCount) {
    return -1;
  }
  return denseIdx;
}

/** Spawn an enemy with an O(1) generational handle slot. Returns dense index or `-1` if full. */
export function spawnEnemyAt(
  state: NullSwarmState,
  x: number,
  y: number,
  kind: number,
  surgeTier: number,
  isElite = false,
  hpMultPct = 100,
): number {
  if (state.enemyCount >= state.config.maxEnemies || state.freeHandleTop <= 0) {
    return -1;
  }
  const def =
    ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
  clampAndSlideStagePos(
    state.seed,
    state.resolvedStageLayout,
    x,
    y,
    def.collisionRadiusQ10,
    state.sepForceScratch,
    0,
  );
  const ex = state.sepForceScratch[0] ?? x;
  const ey = state.sepForceScratch[1] ?? y;

  const hSlot = state.freeHandleSlots[--state.freeHandleTop] ?? 0;
  const gen = nextHandleGen(state.enemyLastGen[hSlot] ?? 0);
  state.enemyLastGen[hSlot] = gen;
  state.enemyActiveGen[hSlot] = gen;

  const idx = state.enemyCount;
  const clampedTier = clampInt(surgeTier, 0, 65_535);
  const rawMaxHp = computeEnemyMaxHp(kind, clampedTier);
  const maxHp =
    hpMultPct === 100
      ? rawMaxHp
      : clampEndlessStat(Math.trunc((rawMaxHp * hpMultPct) / 100), 1);

  state.enemyHandleSlot[idx] = hSlot;
  state.handleSlotToEnemy[hSlot] = idx;

  state.enemyPrevX[idx] = ex;
  state.enemyPrevY[idx] = ey;
  state.enemyPosX[idx] = ex;
  state.enemyPosY[idx] = ey;
  state.enemyHp[idx] = maxHp;
  state.enemyMaxHp[idx] = maxHp;
  state.enemyKind[idx] = kind;
  state.enemyTier[idx] = clampedTier;
  state.enemySlowTicks[idx] = 0;
  state.enemyState[idx] = ENEMY_AI_CHASE;
  state.enemyLungeVx[idx] = 0;
  state.enemyLungeVy[idx] = 0;
  state.enemyBladeCooldown[idx] = 0;
  state.enemyHitFlashTicks[idx] = 0;
  state.enemyFlags[idx] = isElite ? ENEMY_FLAG_ELITE : ENEMY_FLAG_NONE;

  if (kind === ENEMY_KIND_LEECH_DRONE) {
    state.enemyActionTimer[idx] = 30;
  } else if (kind === ENEMY_KIND_GLITCH_DASHER) {
    state.enemyActionTimer[idx] = 24;
  } else if (kind === ENEMY_KIND_KERNEL_WARDEN) {
    state.enemyActionTimer[idx] = 60;
  } else {
    state.enemyActionTimer[idx] = 0;
  }

  state.enemyCount = idx + 1;
  return idx;
}

/** Swap-remove enemy `idx` while keeping generational handle indirection 100% consistent. */
export function swapRemoveEnemy(state: NullSwarmState, idx: number): void {
  const last = state.enemyCount - 1;
  if (idx < 0 || idx > last) {
    return;
  }

  const deadHSlot = state.enemyHandleSlot[idx] ?? 0;
  state.enemyActiveGen[deadHSlot] = 0;
  state.handleSlotToEnemy[deadHSlot] = -1;
  state.freeHandleSlots[state.freeHandleTop++] = deadHSlot;

  if (idx < last) {
    const movedHSlot = state.enemyHandleSlot[last] ?? 0;
    state.enemyHandleSlot[idx] = movedHSlot;
    if ((state.enemyActiveGen[movedHSlot] ?? 0) !== 0) {
      state.handleSlotToEnemy[movedHSlot] = idx;
    }

    state.enemyPrevX[idx] = state.enemyPrevX[last] ?? 0;
    state.enemyPrevY[idx] = state.enemyPrevY[last] ?? 0;
    state.enemyPosX[idx] = state.enemyPosX[last] ?? 0;
    state.enemyPosY[idx] = state.enemyPosY[last] ?? 0;
    state.enemyHp[idx] = state.enemyHp[last] ?? 0;
    state.enemyMaxHp[idx] = state.enemyMaxHp[last] ?? 0;
    state.enemyKind[idx] = state.enemyKind[last] ?? 0;
    state.enemyTier[idx] = state.enemyTier[last] ?? 0;
    state.enemySlowTicks[idx] = state.enemySlowTicks[last] ?? 0;
    state.enemyActionTimer[idx] = state.enemyActionTimer[last] ?? 0;
    state.enemyState[idx] = state.enemyState[last] ?? 0;
    state.enemyLungeVx[idx] = state.enemyLungeVx[last] ?? 0;
    state.enemyLungeVy[idx] = state.enemyLungeVy[last] ?? 0;
    state.enemyBladeCooldown[idx] = state.enemyBladeCooldown[last] ?? 0;
    state.enemyHitFlashTicks[idx] = state.enemyHitFlashTicks[last] ?? 0;
    state.enemyFlags[idx] = state.enemyFlags[last] ?? 0;
  }

  state.enemyCount = last;
}

/** Compact all enemies slain during the current tick in one linear pass (eliminating mid-tick grid rebuilds). */
export function compactDeadEnemies(state: NullSwarmState): void {
  const enemyHp = state.enemyHp;
  for (let i = state.enemyCount - 1; i >= 0; i--) {
    if ((enemyHp[i] ?? 0) <= 0) {
      swapRemoveEnemy(state, i);
    }
  }
}

export function swapRemoveProjectile(state: NullSwarmState, idx: number): void {
  const last = state.projectileCount - 1;
  if (idx < last) {
    state.projPrevX[idx] = state.projPrevX[last] ?? 0;
    state.projPrevY[idx] = state.projPrevY[last] ?? 0;
    state.projPosX[idx] = state.projPosX[last] ?? 0;
    state.projPosY[idx] = state.projPosY[last] ?? 0;
    state.projVelX[idx] = state.projVelX[last] ?? 0;
    state.projVelY[idx] = state.projVelY[last] ?? 0;
    state.projDamage[idx] = state.projDamage[last] ?? 0;
    state.projTtl[idx] = state.projTtl[last] ?? 0;
    state.projOwner[idx] = state.projOwner[last] ?? 0;
    state.projKind[idx] = state.projKind[last] ?? 0;
    state.projTargetHandle[idx] = state.projTargetHandle[last] ?? NULL_ENTITY_HANDLE;
    state.projRadiusQ10[idx] = state.projRadiusQ10[last] ?? 0;
    state.projFuseTicks[idx] = state.projFuseTicks[last] ?? 0;
  }
  state.projectileCount = last;
}

export function swapRemovePickup(state: NullSwarmState, idx: number): void {
  const last = state.pickupCount - 1;
  if (idx < last) {
    state.pickupPrevX[idx] = state.pickupPrevX[last] ?? 0;
    state.pickupPrevY[idx] = state.pickupPrevY[last] ?? 0;
    state.pickupPosX[idx] = state.pickupPosX[last] ?? 0;
    state.pickupPosY[idx] = state.pickupPosY[last] ?? 0;
    state.pickupKind[idx] = state.pickupKind[last] ?? 0;
    state.pickupValue[idx] = state.pickupValue[last] ?? 0;
    state.pickupTtl[idx] = state.pickupTtl[last] ?? 0;
    state.pickupPullTicks[idx] = state.pickupPullTicks[last] ?? 0;
  }
  state.pickupCount = last;
}

/** Deterministically pick a non-boss enemy archetype unlocked for `surgeWave`. */
export function pickEnemyKindForSurge(state: NullSwarmState, surgeWave: number): number {
  let totalWeight = 0;
  for (let k = 0; k < ENEMY_KIND_KERNEL_WARDEN; k++) {
    const def = ENEMY_TUNING_BY_KIND[k];
    if (def !== undefined && surgeWave >= def.unlockSurge) {
      totalWeight += def.spawnWeight;
    }
  }
  if (totalWeight <= 0) {
    return ENEMY_KIND_NULL_MITE;
  }
  let roll = state.prng.nextInt(totalWeight);
  for (let k = 0; k < ENEMY_KIND_KERNEL_WARDEN; k++) {
    const def = ENEMY_TUNING_BY_KIND[k];
    if (def !== undefined && surgeWave >= def.unlockSurge) {
      if (roll < def.spawnWeight) {
        return k;
      }
      roll -= def.spawnWeight;
    }
  }
  return ENEMY_KIND_NULL_MITE;
}

export function spawnEnemyAroundSquad(
  state: NullSwarmState,
  centroidX: number,
  centroidY: number,
  surgeTier: number,
  forcedKind?: number,
  isElite = false,
  hpMultPct = 100,
): number {
  if (state.enemyCount >= state.config.maxEnemies || state.freeHandleTop <= 0) {
    return -1;
  }
  computeOffscreenSpawnPos(
    state.prng,
    state.seed,
    state.resolvedStageLayout,
    centroidX,
    centroidY,
    state.sepForceScratch,
    0,
  );
  const sx = state.sepForceScratch[0] ?? centroidX;
  const sy = state.sepForceScratch[1] ?? centroidY;
  const kind = forcedKind ?? pickEnemyKindForSurge(state, surgeTier);
  return spawnEnemyAt(state, sx, sy, kind, surgeTier, isElite, hpMultPct);
}

export function spawnPickup(
  state: NullSwarmState,
  x: number,
  y: number,
  kind: number,
  value: number,
): void {
  clampAndSlideStagePos(
    state.seed,
    state.resolvedStageLayout,
    x,
    y,
    384,
    state.sepForceScratch,
    0,
  );
  const px = state.sepForceScratch[0] ?? x;
  const py = state.sepForceScratch[1] ?? y;
  const clampedVal = clampEndlessStat(value, 1);

  if (state.pickupCount >= state.config.maxPickups) {
    if (kind === PICKUP_KIND_DATA_SHARD) {
      // Coalesce XP into oldest data shard so zero XP is dropped and zero allocs occur
      for (let i = 0; i < state.pickupCount; i++) {
        if ((state.pickupKind[i] ?? 0) === PICKUP_KIND_DATA_SHARD) {
          state.pickupValue[i] = clampEndlessStat(
            (state.pickupValue[i] ?? 0) + clampedVal,
            1,
          );
          return;
        }
      }
    }
    state.pickupPrevX[0] = px;
    state.pickupPrevY[0] = py;
    state.pickupPosX[0] = px;
    state.pickupPosY[0] = py;
    state.pickupKind[0] = kind;
    state.pickupValue[0] = clampedVal;
    state.pickupTtl[0] = SPAWN_TUNING.pickupTtlTicks;
    state.pickupPullTicks[0] = 0;
    return;
  }

  const idx = state.pickupCount;
  state.pickupPrevX[idx] = px;
  state.pickupPrevY[idx] = py;
  state.pickupPosX[idx] = px;
  state.pickupPosY[idx] = py;
  state.pickupKind[idx] = kind;
  state.pickupValue[idx] = clampedVal;
  state.pickupTtl[idx] = SPAWN_TUNING.pickupTtlTicks;
  state.pickupPullTicks[idx] = 0;
  state.pickupCount = idx + 1;
}

export function awardTeamXp(state: NullSwarmState, xpAmount: number): void {
  if (xpAmount <= 0) return;
  state.teamXp = clampEndlessStat(state.teamXp + xpAmount, 0);
  let nextReq = computeXpForNextLevel(state.teamLevel, state.config.playerCount);
  while (state.teamXp >= nextReq) {
    state.teamXp = (state.teamXp - nextReq) | 0;
    state.teamLevel = clampEndlessStat(state.teamLevel + 1, 1);
    for (let p = 0; p < state.config.playerCount; p++) {
      state.runnerPendingDrafts[p] = Math.min(
        65_535,
        (state.runnerPendingDrafts[p] ?? 0) + 1,
      );
    }
    pushTickFx(
      state,
      FX_KIND_LEVEL_UP,
      state.runnerPosX[0] ?? 0,
      state.runnerPosY[0] ?? 0,
      state.teamLevel,
      0,
      0,
    );
    nextReq = computeXpForNextLevel(state.teamLevel, state.config.playerCount);
  }
}

/**
 * Consume a player's `1..3` draft choice atomically using the isolated
 * `deriveSeed(masterSeed, DOMAIN_DRAFT, draftLevel, slot)` substream.
 */
export function applyDraftChoice(
  state: NullSwarmState,
  slotIdx: number,
  draftPick: number,
): boolean {
  if (draftPick < 1 || draftPick > 3) return false;
  const pending = state.runnerPendingDrafts[slotIdx] ?? 0;
  if (pending <= 0) return false;

  const draftLevel = (state.runnerDraftCursor[slotIdx] ?? 1) + 1;
  const cards = generateDraftCardIds(state.seed, draftLevel, slotIdx + 1);
  const cardId = cards[draftPick - 1] ?? 0;

  state.runnerPendingDrafts[slotIdx] = pending - 1;
  state.runnerDraftCursor[slotIdx] = Math.min(65_535, draftLevel);
  state.runnerUpgradeLevel[slotIdx] = Math.min(
    65_535,
    (state.runnerUpgradeLevel[slotIdx] ?? 0) + 1,
  );

  if (state.draftHistoryCount < DRAFT_HISTORY_CAPACITY) {
    state.draftHistory[state.draftHistoryCount] =
      ((slotIdx & 0x03) << 6) | ((draftPick & 0x03) << 4) | (cardId & 0x0f);
    state.draftHistoryCount++;
  }

  if (cardId < WEAPON_COUNT) {
    const wSlot = slotIdx * WEAPON_COUNT + cardId;
    const curLvl = state.runnerWeaponLevels[wSlot] ?? 0;
    if (curLvl < WEAPON_MAX_LEVEL) {
      state.runnerWeaponLevels[wSlot] = curLvl + 1;
    } else {
      state.runnerWeaponOverclock[wSlot] = Math.min(
        65_535,
        (state.runnerWeaponOverclock[wSlot] ?? 0) + 1,
      );
    }
  } else {
    const passiveIdx = cardId - WEAPON_COUNT;
    const pSlot = slotIdx * PASSIVE_COUNT + passiveIdx;
    state.runnerPassiveLevels[pSlot] = Math.min(
      65_535,
      (state.runnerPassiveLevels[pSlot] ?? 0) + 1,
    );
    if (passiveIdx === PASSIVE_KERNEL_ARMOR) {
      const nextMax = clampEndlessStat(
        (state.runnerMaxHp[slotIdx] ?? state.config.startingHp) +
          PASSIVE_TUNING.armorHpPerLevel,
        1,
      );
      state.runnerMaxHp[slotIdx] = nextMax;
      if ((state.runnerHp[slotIdx] ?? 0) > 0) {
        state.runnerHp[slotIdx] = Math.min(
          nextMax,
          clampEndlessStat(
            (state.runnerHp[slotIdx] ?? 0) + PASSIVE_TUNING.armorHpPerLevel,
            1,
          ),
        );
      }
    }
  }

  return true;
}

/** Compute effective runner speed in Q10 incorporating Overclock Servos passive. */
export function computeRunnerSpeedQ10(
  state: NullSwarmState,
  slotIdx: number,
  dashing: boolean,
): number {
  const base = dashing
    ? RUNNER_TUNING.dashSpeedQ10PerTick
    : RUNNER_TUNING.speedQ10PerTick;
  const speedLvl =
    state.runnerPassiveLevels[slotIdx * PASSIVE_COUNT + PASSIVE_OVERCLOCK_SPEED] ?? 0;
  const bonusPct = Math.min(
    PASSIVE_TUNING.maxSpeedBonusPct,
    speedLvl * PASSIVE_TUNING.speedPctPerLevel,
  );
  return Math.trunc((base * (100 + bonusPct)) / 100) | 0;
}

function applyCooldownTrim(
  state: NullSwarmState,
  slotIdx: number,
  rawTicks: number,
  minTicks: number,
): number {
  const cdrLvl =
    state.runnerPassiveLevels[slotIdx * PASSIVE_COUNT + PASSIVE_COOLDOWN_TRIM] ?? 0;
  const trimPct = Math.min(
    PASSIVE_TUNING.maxCooldownTrimPct,
    cdrLvl * PASSIVE_TUNING.cooldownTrimPctPerLevel,
  );
  const scaled = Math.trunc((rawTicks * (100 - trimPct)) / 100);
  return Math.max(minTicks, scaled);
}

function scaleWeaponDamage(baseDamage: number, overclockStacks: number): number {
  if (overclockStacks <= 0) {
    return clampEndlessStat(baseDamage, 1);
  }
  const pct = 100 + Math.min(10_000, overclockStacks * 15);
  return clampEndlessStat(Math.trunc((baseDamage * pct) / 100), 1);
}

/**
 * Apply damage to dense enemy `idx`.
 * On kill: marks `enemyHp[idx] = 0`, immediately invalidates its generational handle,
 * spawns drops/handles boss death, and defers swap-compaction to `compactDeadEnemies(state)`.
 * Returns true iff the enemy died on this hit.
 */
export function damageEnemy(
  state: NullSwarmState,
  idx: number,
  dmg: number,
  slowTicks = 0,
  kbDirX = 0,
  kbDirY = 0,
  kbForceQ10 = 0,
): boolean {
  if (idx < 0 || idx >= state.enemyCount) {
    return false;
  }
  const curHp = state.enemyHp[idx] ?? 0;
  if (curHp <= 0) {
    return false;
  }
  const ex = state.enemyPosX[idx] ?? 0;
  const ey = state.enemyPosY[idx] ?? 0;
  const kind = state.enemyKind[idx] ?? ENEMY_KIND_NULL_MITE;
  const flags = state.enemyFlags[idx] ?? ENEMY_FLAG_NONE;
  const def =
    ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
  const appliedDmg = clampEndlessStat(dmg, 1);
  const nextHp = (curHp - appliedDmg) | 0;

  if (nextHp <= 0) {
    state.enemyHp[idx] = 0;
    const deadHSlot = state.enemyHandleSlot[idx] ?? 0;
    state.enemyActiveGen[deadHSlot] = 0;
    state.handleSlotToEnemy[deadHSlot] = -1;

    state.totalKills = clampEndlessStat(state.totalKills + 1, 0);
    pushTickFx(state, FX_KIND_HIT, ex, ey, 1, 0, appliedDmg);
    pushTickFx(state, FX_KIND_KILL, ex, ey, 0, 0, kind);

    if (kind === ENEMY_KIND_KERNEL_WARDEN) {
      if ((flags & ENEMY_FLAG_REVERTED) === 0) {
        state.bossDefeatedCount = clampEndlessStat(state.bossDefeatedCount + 1, 0);
        state.rebootCharges = Math.min(
          MAX_REBOOT_CHARGES,
          (state.rebootCharges | 0) + 1,
        );
        const shardCount = ENEMY_SPECIAL_TUNING.wardenDeathShardCount;
        const perShardXp = Math.max(10, Math.trunc(def.xpValue / shardCount));
        for (let s = 0; s < shardCount; s++) {
          const angle = Math.trunc((s * 256) / shardCount) & 255;
          const sx = ex + mulQ10(cosQ10(angle), 1800);
          const sy = ey + mulQ10(sinQ10(angle), 1800);
          spawnPickup(state, sx, sy, PICKUP_KIND_DATA_SHARD, perShardXp);
        }
        spawnPickup(state, ex, ey, PICKUP_KIND_SUPPLY_CRATE, 1);
      }

      if (!state.endlessMode && !state.climaxBossDefeated) {
        state.climaxBossDefeated = true;
        state.matchStatus = MATCH_STATUS_VICTORY;
        state.worldVersion = (state.worldVersion + 1) | 0;
      }
    } else if ((flags & ENEMY_FLAG_REVERTED) === 0) {
      if ((flags & ENEMY_FLAG_ELITE) !== 0) {
        spawnPickup(state, ex, ey, PICKUP_KIND_SUPPLY_CRATE, 1);
        spawnPickup(state, ex - 900, ey, PICKUP_KIND_MED_PATCH, SPAWN_TUNING.medPatchHealAmount);
        spawnPickup(state, ex + 900, ey, PICKUP_KIND_DATA_SHARD, def.xpValue * 3);
      } else {
        spawnPickup(state, ex, ey, PICKUP_KIND_DATA_SHARD, def.xpValue);
        if (state.prng.nextInt(64) === 0) {
          spawnPickup(state, ex, ey + 450, PICKUP_KIND_MED_PATCH, 20);
        }
      }
    }
    return true;
  }

  state.enemyHp[idx] = nextHp;
  state.enemyHitFlashTicks[idx] = SPAWN_TUNING.hitFlashTicks;

  if (kbForceQ10 > 0 && (kbDirX !== 0 || kbDirY !== 0)) {
    const isElite = (flags & ENEMY_FLAG_ELITE) !== 0;
    const resist = isElite ? (def.empPushResistQ10 >> 1) : def.empPushResistQ10;
    const pushMag = Math.max(1, mulQ10(kbForceQ10, resist));
    scaleVecQ10(kbDirX, kbDirY, pushMag, state.sepForceScratch, 0);
    clampAndSlideStagePos(
      state.seed,
      state.resolvedStageLayout,
      (ex + (state.sepForceScratch[0] ?? 0)) | 0,
      (ey + (state.sepForceScratch[1] ?? 0)) | 0,
      def.collisionRadiusQ10,
      state.sepForceScratch,
      0,
    );
    state.enemyPosX[idx] = state.sepForceScratch[0] ?? ex;
    state.enemyPosY[idx] = state.sepForceScratch[1] ?? ey;
  }

  if (slowTicks > 0) {
    const appliedSlow =
      kind === ENEMY_KIND_KERNEL_WARDEN ? Math.trunc(slowTicks / 2) : slowTicks;
    if (appliedSlow > (state.enemySlowTicks[idx] ?? 0)) {
      state.enemySlowTicks[idx] = Math.min(65_535, appliedSlow);
    }
  }
  pushTickFx(state, FX_KIND_HIT, ex, ey, 0, 0, appliedDmg);
  return false;
}

/**
 * Resolve touching a glowing Supply Crate dropped by an Elite or Boss:
 * - If runner holds a Lv6 weapon + matching evolution passive, EVOLVES that weapon immediately.
 * - Otherwise grants a Jackpot Upgrade (+1 level to highest non-maxed weapon, +30 HP heal, +120 XP).
 */
export function resolveSupplyCrate(
  state: NullSwarmState,
  slotIdx: number,
): void {
  const wBase = slotIdx * WEAPON_COUNT;
  const pBase = slotIdx * PASSIVE_COUNT;
  const evolvedMask = state.runnerWeaponEvolved[slotIdx] ?? 0;

  let evolvedWeaponId = -1;
  for (let w = 0; w < WEAPON_COUNT; w++) {
    if ((evolvedMask & (1 << w)) !== 0) continue;
    const wLvl = state.runnerWeaponLevels[wBase + w] ?? 0;
    if (wLvl < WEAPON_MAX_LEVEL) continue;
    const meta = WEAPON_METADATA[w];
    if (meta === undefined) continue;
    const passiveLvl = state.runnerPassiveLevels[pBase + meta.evolutionPassiveId] ?? 0;
    if (passiveLvl > 0) {
      state.runnerWeaponEvolved[slotIdx] = (evolvedMask | (1 << w)) & 0x3f;
      evolvedWeaponId = w;
      break;
    }
  }

  let upgradedCardId = -1;
  if (evolvedWeaponId === -1) {
    // Jackpot: upgrade runner's highest-level non-maxed owned weapon (or Pulse Shard Overclock)
    let bestW: number = WEAPON_PULSE_SHARD;
    let bestLvl = -1;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      const lvl = state.runnerWeaponLevels[wBase + w] ?? 0;
      if (lvl > 0 && lvl < WEAPON_MAX_LEVEL && lvl > bestLvl) {
        bestLvl = lvl;
        bestW = w;
      }
    }
    if (bestLvl > 0) {
      state.runnerWeaponLevels[wBase + bestW] = bestLvl + 1;
    } else {
      state.runnerWeaponOverclock[wBase + bestW] = Math.min(
        65_535,
        (state.runnerWeaponOverclock[wBase + bestW] ?? 0) + 1,
      );
    }
    upgradedCardId = bestW;
    const maxHp = state.runnerMaxHp[slotIdx] ?? state.config.startingHp;
    if ((state.runnerHp[slotIdx] ?? 0) > 0) {
      state.runnerHp[slotIdx] = Math.min(
        maxHp,
        clampEndlessStat((state.runnerHp[slotIdx] ?? 0) + SPAWN_TUNING.medPatchHealAmount, 1),
      );
    }
    awardTeamXp(state, 120);
  }

  state.lastCrateRevealTick = state.tick | 0;
  state.lastCrateRevealSlot = (slotIdx + 1) | 0;
  state.lastCrateRevealEvolvedWeapon = evolvedWeaponId | 0;
  state.lastCrateRevealUpgradedCard = upgradedCardId | 0;
  pushTickFx(
    state,
    FX_KIND_CRATE_OPEN,
    state.runnerPosX[slotIdx] ?? 0,
    state.runnerPosY[slotIdx] ?? 0,
    evolvedWeaponId,
    upgradedCardId,
    slotIdx + 1,
  );
}

function spawnProjectile(
  state: NullSwarmState,
  x: number,
  y: number,
  vx: number,
  vy: number,
  damage: number,
  ttl: number,
  owner: number,
  kind: number,
  targetHandle: number,
  radiusQ10: number,
  fuseTicks: number,
): boolean {
  if (state.projectileCount >= state.config.maxProjectiles) {
    return false;
  }
  const idx = state.projectileCount;
  state.projPrevX[idx] = x;
  state.projPrevY[idx] = y;
  state.projPosX[idx] = x;
  state.projPosY[idx] = y;
  state.projVelX[idx] = vx;
  state.projVelY[idx] = vy;
  state.projDamage[idx] = clampEndlessStat(damage, 1);
  state.projTtl[idx] = Math.min(65_535, Math.max(1, ttl));
  state.projOwner[idx] = owner & 0xff;
  state.projKind[idx] = kind & 0xff;
  state.projTargetHandle[idx] = targetHandle >>> 0;
  state.projRadiusQ10[idx] = Math.min(65_535, Math.max(0, radiusQ10));
  state.projFuseTicks[idx] = Math.min(65_535, Math.max(0, fuseTicks));
  state.projectileCount = idx + 1;
  return true;
}

/** Compute deterministic Orbiting Blade world Q10 position for `(runnerPos, bladeAngle, bladeIdx, bladeCount, radiusQ10)`. */
export function computeOrbitBladePos(
  rx: number,
  ry: number,
  baseAngle: number,
  bladeIdx: number,
  bladeCount: number,
  radiusQ10: number,
  out: Int32Array,
  outOffset = 0,
): void {
  const angle = (baseAngle + Math.trunc((bladeIdx * 256) / bladeCount)) & 255;
  out[outOffset] = (rx + mulQ10(cosQ10(angle), radiusQ10)) | 0;
  out[outOffset + 1] = (ry + mulQ10(sinQ10(angle), radiusQ10)) | 0;
}

export function getOrbitBladeCount(
  bladeLevel: number,
  overclock: number,
  evolved = false,
): number {
  if (bladeLevel <= 0) return 0;
  if (evolved) return MAX_ORBIT_BLADES;
  const base =
    bladeLevel >= 6 ? 5 : bladeLevel >= 5 ? 4 : bladeLevel >= 3 ? 3 : 2;
  return Math.min(MAX_ORBIT_BLADES, base + (overclock > 0 ? 1 : 0));
}

export function getOrbitBladeRadiusQ10(bladeLevel: number): number {
  return (
    ORBITING_BLADES_TUNING.baseRadiusQ10 +
    Math.max(0, bladeLevel - 1) * ORBITING_BLADES_TUNING.radiusPerLevelQ10
  );
}

/** Step all 6 cyber weapons across all alive runners. Returns true if any enemy died (needing compaction). */
export function stepRunnerWeapons(state: NullSwarmState): boolean {
  const pCount = state.config.playerCount;
  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
  const isAliveEnemy = (uid: number): boolean => (enemyHp[uid] ?? 0) > 0;
  let anyKilled = false;

  for (let p = 0; p < pCount; p++) {
    if ((state.runnerHp[p] ?? 0) <= 0) continue;
    const rx = state.runnerPosX[p] ?? 0;
    const ry = state.runnerPosY[p] ?? 0;
    const wBase = p * WEAPON_COUNT;
    const evolvedMask = state.runnerWeaponEvolved[p] ?? 0;

    // 1. Pulse Shard (auto-aim rapid bolts; chunky Lv2/Lv4/Lv6 spread; Evolved Hyper Railburst = 5 bolts)
    const pulseLvl = state.runnerWeaponLevels[wBase + WEAPON_PULSE_SHARD] ?? 0;
    if (pulseLvl > 0 && (state.runnerWeaponCooldowns[wBase + WEAPON_PULSE_SHARD] ?? 0) === 0) {
      const targetIdx = findNearestEnemy(
        state,
        rx,
        ry,
        PULSE_SHARD_TUNING.rangeQ10,
        -1,
        isAliveEnemy,
      );
      if (targetIdx !== -1) {
        const pulseEvo = (evolvedMask & (1 << WEAPON_PULSE_SHARD)) !== 0;
        const tx = enemyPosX[targetIdx] ?? rx;
        const ty = enemyPosY[targetIdx] ?? ry;
        scaleVecQ10(
          tx - rx,
          ty - ry,
          PULSE_SHARD_TUNING.speedQ10PerTick,
          state.sepForceScratch,
          0,
        );
        let vx = state.sepForceScratch[0] ?? 0;
        const vy = state.sepForceScratch[1] ?? 0;
        if (vx === 0 && vy === 0) {
          vx = PULSE_SHARD_TUNING.speedQ10PerTick;
        }
        const oc = state.runnerWeaponOverclock[wBase + WEAPON_PULSE_SHARD] ?? 0;
        const rawDmg =
          PULSE_SHARD_TUNING.baseDamage +
          (pulseLvl - 1) * PULSE_SHARD_TUNING.damagePerUpgrade;
        const dmg = scaleWeaponDamage(pulseEvo ? Math.trunc((rawDmg * 140) / 100) : rawDmg, oc);
        const rawCd = Math.max(
          PULSE_SHARD_TUNING.minCooldownTicks,
          PULSE_SHARD_TUNING.baseCooldownTicks - (pulseEvo ? 6 : pulseLvl),
        );
        const cd = applyCooldownTrim(state, p, rawCd, PULSE_SHARD_TUNING.minCooldownTicks);

        const perpX = -vy;
        const perpY = vx;
        const boltCount = pulseEvo
          ? 5
          : pulseLvl >= 6
            ? 4
            : pulseLvl >= 4
              ? 3
              : pulseLvl >= 2
                ? 2
                : 1;
        for (let b = 0; b < boltCount; b++) {
          let spreadFactorQ10 = 0;
          if (boltCount === 2) {
            spreadFactorQ10 = b === 0 ? -95 : 95;
          } else if (boltCount === 3) {
            spreadFactorQ10 = b === 0 ? -150 : b === 1 ? 0 : 150;
          } else if (boltCount === 4) {
            spreadFactorQ10 = b === 0 ? -195 : b === 1 ? -65 : b === 2 ? 65 : 195;
          } else if (boltCount === 5) {
            spreadFactorQ10 = (b - 2) * 115;
          }
          const bvx = (vx + mulQ10(perpX, spreadFactorQ10)) | 0;
          const bvy = (vy + mulQ10(perpY, spreadFactorQ10)) | 0;
          scaleVecQ10(
            bvx,
            bvy,
            PULSE_SHARD_TUNING.speedQ10PerTick,
            state.sepForceScratch,
            2,
          );
          spawnProjectile(
            state,
            rx,
            ry,
            state.sepForceScratch[2] ?? vx,
            state.sepForceScratch[3] ?? vy,
            dmg,
            PULSE_SHARD_TUNING.ttlTicks,
            p + 1,
            PROJ_KIND_PULSE_SHARD,
            NULL_ENTITY_HANDLE,
            PULSE_SHARD_TUNING.hitRadiusQ10,
            0,
          );
        }
        state.runnerWeaponCooldowns[wBase + WEAPON_PULSE_SHARD] = cd;
        state.runnerWeaponCooldown[p] = cd;
        pushTickFx(state, FX_KIND_PULSE_FIRE, rx, ry, tx, ty, p + 1);
      }
    }

    // 2. Arc Conduit (chain lightning + deterministic slow, 0-GC)
    const arcLvl = state.runnerWeaponLevels[wBase + WEAPON_ARC_CONDUIT] ?? 0;
    if (arcLvl > 0 && (state.runnerWeaponCooldowns[wBase + WEAPON_ARC_CONDUIT] ?? 0) === 0) {
      const firstIdx = findNearestEnemy(
        state,
        rx,
        ry,
        ARC_CONDUIT_TUNING.rangeQ10,
        -1,
        isAliveEnemy,
      );
      if (firstIdx !== -1) {
        const arcEvo = (evolvedMask & (1 << WEAPON_ARC_CONDUIT)) !== 0;
        const maxChains = arcEvo
          ? 12
          : Math.min(
              ARC_CONDUIT_TUNING.maxChains,
              ARC_CONDUIT_TUNING.baseChains + arcLvl,
            );
        let chainLen = 0;
        state.chainVisitedScratch[chainLen++] = firstIdx;

        let curX = enemyPosX[firstIdx] ?? rx;
        let curY = enemyPosY[firstIdx] ?? ry;

        for (let hop = 1; hop < maxChains; hop++) {
          const found = queryEnemiesInRadius(
            state,
            curX,
            curY,
            ARC_CONDUIT_TUNING.chainRadiusQ10,
            state.queryScratch,
            32,
          );
          let bestIdx = -1;
          let bestDSq = Number.MAX_SAFE_INTEGER;
          for (let q = 0; q < found; q++) {
            const cand = state.queryScratch[q] ?? -1;
            if (cand < 0 || (enemyHp[cand] ?? 0) <= 0) continue;
            let alreadyHit = false;
            for (let v = 0; v < chainLen; v++) {
              if (state.chainVisitedScratch[v] === cand) {
                alreadyHit = true;
                break;
              }
            }
            if (alreadyHit) continue;
            const dSq = distSq(
              (enemyPosX[cand] ?? 0) - curX,
              (enemyPosY[cand] ?? 0) - curY,
            );
            if (dSq < bestDSq || (dSq === bestDSq && (bestIdx === -1 || cand < bestIdx))) {
              bestDSq = dSq;
              bestIdx = cand;
            }
          }
          if (bestIdx === -1) break;
          state.chainVisitedScratch[chainLen++] = bestIdx;
          curX = enemyPosX[bestIdx] ?? curX;
          curY = enemyPosY[bestIdx] ?? curY;
        }

        const oc = state.runnerWeaponOverclock[wBase + WEAPON_ARC_CONDUIT] ?? 0;
        const rawArcDmg =
          ARC_CONDUIT_TUNING.baseDamage +
          (arcLvl - 1) * ARC_CONDUIT_TUNING.damagePerLevel;
        const dmg = scaleWeaponDamage(
          arcEvo ? Math.trunc((rawArcDmg * 150) / 100) : rawArcDmg,
          oc,
        );
        const slowTicks =
          ARC_CONDUIT_TUNING.baseSlowTicks +
          (arcLvl - 1) * ARC_CONDUIT_TUNING.slowTicksPerLevel +
          (arcEvo ? 40 : 0);

        let prevX = rx;
        let prevY = ry;
        for (let c = 0; c < chainLen; c++) {
          const targetIdx = state.chainVisitedScratch[c] ?? -1;
          if (targetIdx < 0 || (enemyHp[targetIdx] ?? 0) <= 0) continue;
          const tx = enemyPosX[targetIdx] ?? prevX;
          const ty = enemyPosY[targetIdx] ?? prevY;
          pushTickFx(state, FX_KIND_ARC, prevX, prevY, tx, ty, p + 1);
          prevX = tx;
          prevY = ty;
          if (damageEnemy(state, targetIdx, dmg, slowTicks, tx - rx, ty - ry, 340)) {
            anyKilled = true;
          }
        }

        const rawCd = Math.max(
          ARC_CONDUIT_TUNING.minCooldownTicks,
          ARC_CONDUIT_TUNING.baseCooldownTicks - (arcLvl - 1) * 2,
        );
        state.runnerWeaponCooldowns[wBase + WEAPON_ARC_CONDUIT] = applyCooldownTrim(
          state,
          p,
          rawCd,
          ARC_CONDUIT_TUNING.minCooldownTicks,
        );
      }
    }

    // 3. Orbiting Blades (`SIN_LUT_Q10` / `COS_LUT_Q10` deterministic rotation + radial knockback)
    const bladeLvl = state.runnerWeaponLevels[wBase + WEAPON_ORBITING_BLADES] ?? 0;
    if (bladeLvl > 0) {
      const bladeEvo = (evolvedMask & (1 << WEAPON_ORBITING_BLADES)) !== 0;
      const angularStep =
        ORBITING_BLADES_TUNING.baseAngularStep +
        Math.trunc(bladeLvl / 2) +
        (bladeEvo ? 3 : 0);
      const nextAngle = ((state.runnerBladeAngle[p] ?? 0) + angularStep) & 255;
      state.runnerBladeAngle[p] = nextAngle;

      const oc = state.runnerWeaponOverclock[wBase + WEAPON_ORBITING_BLADES] ?? 0;
      const bladeCount = getOrbitBladeCount(bladeLvl, oc, bladeEvo);
      const radiusQ10 = getOrbitBladeRadiusQ10(bladeLvl) + (bladeEvo ? 640 : 0);
      const rawBladeDmg =
        ORBITING_BLADES_TUNING.baseDamage +
        (bladeLvl - 1) * ORBITING_BLADES_TUNING.damagePerLevel;
      const dmg = scaleWeaponDamage(
        bladeEvo ? Math.trunc((rawBladeDmg * 145) / 100) : rawBladeDmg,
        oc,
      );

      for (let b = 0; b < bladeCount; b++) {
        computeOrbitBladePos(
          rx,
          ry,
          nextAngle,
          b,
          bladeCount,
          radiusQ10,
          state.sepForceScratch,
          0,
        );
        const bx = state.sepForceScratch[0] ?? rx;
        const by = state.sepForceScratch[1] ?? ry;
        const found = queryEnemiesInRadius(
          state,
          bx,
          by,
          ORBITING_BLADES_TUNING.hitRadiusQ10,
          state.queryScratch,
          16,
        );
        for (let q = 0; q < found; q++) {
          const eid = state.queryScratch[q] ?? -1;
          if (
            eid < 0 ||
            (enemyHp[eid] ?? 0) <= 0 ||
            (state.enemyBladeCooldown[eid] ?? 0) > 0
          ) {
            continue;
          }
          state.enemyBladeCooldown[eid] = ORBITING_BLADES_TUNING.hitCooldownTicks;
          const kbForce = bladeEvo ? 920 : 620;
          if (
            damageEnemy(
              state,
              eid,
              dmg,
              0,
              (enemyPosX[eid] ?? bx) - rx,
              (enemyPosY[eid] ?? by) - ry,
              kbForce,
            )
          ) {
            anyKilled = true;
          }
        }
      }
    }

    // 4. Null Beam (facing-driven piercing corridor rail; Evolved Void Lance = bidirectional twin rail!)
    const beamLvl = state.runnerWeaponLevels[wBase + WEAPON_NULL_BEAM] ?? 0;
    if (beamLvl > 0 && (state.runnerWeaponCooldowns[wBase + WEAPON_NULL_BEAM] ?? 0) === 0) {
      const hasNearby = findNearestEnemy(
        state,
        rx,
        ry,
        NULL_BEAM_TUNING.rangeQ10,
        -1,
        isAliveEnemy,
      );
      if (hasNearby !== -1) {
        const beamEvo = (evolvedMask & (1 << WEAPON_NULL_BEAM)) !== 0;
        let baseDirX = state.runnerFacingX[p] ?? Q10_SCALE;
        const baseDirY = state.runnerFacingY[p] ?? 0;
        if (baseDirX === 0 && baseDirY === 0) {
          baseDirX = Q10_SCALE;
        }
        const lengthQ10 = beamEvo
          ? (NULL_BEAM_TUNING.lengthQ10 + 6 * Q10_SCALE) | 0
          : NULL_BEAM_TUNING.lengthQ10;
        const halfW =
          NULL_BEAM_TUNING.baseHalfWidthQ10 +
          (beamLvl - 1) * NULL_BEAM_TUNING.halfWidthPerLevelQ10 +
          (beamEvo ? 360 : 0);
        const oc = state.runnerWeaponOverclock[wBase + WEAPON_NULL_BEAM] ?? 0;
        const rawBeamDmg =
          NULL_BEAM_TUNING.baseDamage +
          (beamLvl - 1) * NULL_BEAM_TUNING.damagePerLevel;
        const dmg = scaleWeaponDamage(
          beamEvo ? Math.trunc((rawBeamDmg * 150) / 100) : rawBeamDmg,
          oc,
        );

        const passes = beamEvo ? 2 : 1;
        for (let pass = 0; pass < passes; pass++) {
          const dirX = pass === 0 ? baseDirX : (-baseDirX) | 0;
          const dirY = pass === 0 ? baseDirY : (-baseDirY) | 0;
          clampStageWalls(
            state.resolvedStageLayout,
            (rx + mulQ10(dirX, lengthQ10)) | 0,
            (ry + mulQ10(dirY, lengthQ10)) | 0,
            256,
            state.sepForceScratch,
            0,
          );
          const endX = state.sepForceScratch[0] ?? rx;
          const endY = state.sepForceScratch[1] ?? ry;
          pushTickFx(state, FX_KIND_BEAM, rx, ry, endX, endY, halfW);

          const eCount = state.enemyCount;
          const enemyKind = state.enemyKind;
          for (let i = 0; i < eCount; i++) {
            if ((enemyHp[i] ?? 0) <= 0) continue;
            const relX = ((enemyPosX[i] ?? 0) - rx) | 0;
            const relY = ((enemyPosY[i] ?? 0) - ry) | 0;
            const along = Math.trunc((relX * dirX + relY * dirY) / Q10_SCALE);
            if (along < 0 || along > lengthQ10) continue;
            const perp = absInt(Math.trunc((relX * dirY - relY * dirX) / Q10_SCALE));
            const kind = enemyKind[i] ?? ENEMY_KIND_NULL_MITE;
            const radius =
              ENEMY_TUNING_BY_KIND[kind]?.collisionRadiusQ10 ??
              ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE].collisionRadiusQ10;
            if (perp <= halfW + radius) {
              if (damageEnemy(state, i, dmg, 0, dirX, dirY, 540)) {
                anyKilled = true;
              }
            }
          }
        }

        const rawCd = Math.max(
          NULL_BEAM_TUNING.minCooldownTicks,
          NULL_BEAM_TUNING.baseCooldownTicks - (beamLvl - 1) * 5,
        );
        state.runnerWeaponCooldowns[wBase + WEAPON_NULL_BEAM] = applyCooldownTrim(
          state,
          p,
          rawCd,
          NULL_BEAM_TUNING.minCooldownTicks,
        );
      }
    }

    // 5. Logic Bomb (AoE proximity mine; Evolved Cluster Nova = twin +50% mega-mines)
    const bombLvl = state.runnerWeaponLevels[wBase + WEAPON_LOGIC_BOMB] ?? 0;
    if (bombLvl > 0 && (state.runnerWeaponCooldowns[wBase + WEAPON_LOGIC_BOMB] ?? 0) === 0) {
      const targetIdx = findNearestEnemy(
        state,
        rx,
        ry,
        LOGIC_BOMB_TUNING.rangeQ10,
        -1,
        isAliveEnemy,
      );
      if (targetIdx !== -1) {
        const bombEvo = (evolvedMask & (1 << WEAPON_LOGIC_BOMB)) !== 0;
        const tx = enemyPosX[targetIdx] ?? rx;
        const ty = enemyPosY[targetIdx] ?? ry;
        scaleVecQ10(tx - rx, ty - ry, LOGIC_BOMB_TUNING.lobSpeedQ10, state.sepForceScratch, 0);
        const oc = state.runnerWeaponOverclock[wBase + WEAPON_LOGIC_BOMB] ?? 0;
        const rawBombDmg =
          LOGIC_BOMB_TUNING.baseDamage +
          (bombLvl - 1) * LOGIC_BOMB_TUNING.damagePerLevel;
        const dmg = scaleWeaponDamage(
          bombEvo ? Math.trunc((rawBombDmg * 145) / 100) : rawBombDmg,
          oc,
        );
        const rawRadius =
          LOGIC_BOMB_TUNING.baseBlastRadiusQ10 +
          (bombLvl - 1) * LOGIC_BOMB_TUNING.blastRadiusPerLevelQ10;
        const blastRadius = bombEvo ? Math.trunc((rawRadius * 150) / 100) : rawRadius;
        const bvx = state.sepForceScratch[0] ?? 0;
        const bvy = state.sepForceScratch[1] ?? 0;
        const mineCount = bombEvo ? 2 : 1;
        for (let m = 0; m < mineCount; m++) {
          const sign = m === 0 ? 1 : -1;
          spawnProjectile(
            state,
            rx,
            ry,
            sign * bvx,
            sign * bvy,
            dmg,
            LOGIC_BOMB_TUNING.fuseTicks + 4,
            p + 1,
            PROJ_KIND_LOGIC_BOMB,
            NULL_ENTITY_HANDLE,
            blastRadius,
            LOGIC_BOMB_TUNING.fuseTicks,
          );
        }
        const rawCd = Math.max(
          LOGIC_BOMB_TUNING.minCooldownTicks,
          LOGIC_BOMB_TUNING.baseCooldownTicks - (bombLvl - 1) * 6,
        );
        state.runnerWeaponCooldowns[wBase + WEAPON_LOGIC_BOMB] = applyCooldownTrim(
          state,
          p,
          rawCd,
          LOGIC_BOMB_TUNING.minCooldownTicks,
        );
      }
    }

    // 6. Nano Seeker (homing missiles; Lv1..6 = 1..4; Evolved Swarm Barrage = 5 rapid missiles)
    const seekerLvl = state.runnerWeaponLevels[wBase + WEAPON_NANO_SEEKER] ?? 0;
    if (seekerLvl > 0 && (state.runnerWeaponCooldowns[wBase + WEAPON_NANO_SEEKER] ?? 0) === 0) {
      const targetIdx = findNearestEnemy(
        state,
        rx,
        ry,
        NANO_SEEKER_TUNING.acquireRangeQ10,
        -1,
        isAliveEnemy,
      );
      if (targetIdx !== -1) {
        const seekerEvo = (evolvedMask & (1 << WEAPON_NANO_SEEKER)) !== 0;
        const targetHandle = getEnemyHandle(state, targetIdx);
        const tx = enemyPosX[targetIdx] ?? rx;
        const ty = enemyPosY[targetIdx] ?? ry;
        scaleVecQ10(
          tx - rx,
          ty - ry,
          NANO_SEEKER_TUNING.speedQ10PerTick,
          state.sepForceScratch,
          0,
        );
        let vx = state.sepForceScratch[0] ?? 0;
        const vy = state.sepForceScratch[1] ?? 0;
        if (vx === 0 && vy === 0) {
          vx = NANO_SEEKER_TUNING.speedQ10PerTick;
        }
        const oc = state.runnerWeaponOverclock[wBase + WEAPON_NANO_SEEKER] ?? 0;
        const rawSeekerDmg =
          NANO_SEEKER_TUNING.baseDamage +
          (seekerLvl - 1) * NANO_SEEKER_TUNING.damagePerLevel;
        const dmg = scaleWeaponDamage(
          seekerEvo ? Math.trunc((rawSeekerDmg * 135) / 100) : rawSeekerDmg,
          oc,
        );
        const missileCount = seekerEvo
          ? 5
          : seekerLvl >= 6
            ? 4
            : seekerLvl >= 5
              ? 3
              : seekerLvl >= 3
                ? 2
                : 1;
        const perpX = -vy;
        const perpY = vx;

        for (let m = 0; m < missileCount; m++) {
          const offsetQ10 =
            missileCount === 1
              ? 0
              : Math.trunc(((m - (missileCount - 1) / 2) * 320));
          scaleVecQ10(
            (vx + mulQ10(perpX, offsetQ10)) | 0,
            (vy + mulQ10(perpY, offsetQ10)) | 0,
            NANO_SEEKER_TUNING.speedQ10PerTick,
            state.sepForceScratch,
            2,
          );
          spawnProjectile(
            state,
            rx,
            ry,
            state.sepForceScratch[2] ?? vx,
            state.sepForceScratch[3] ?? vy,
            dmg,
            NANO_SEEKER_TUNING.ttlTicks,
            p + 1,
            PROJ_KIND_NANO_SEEKER,
            targetHandle,
            NANO_SEEKER_TUNING.hitRadiusQ10,
            0,
          );
        }

        const rawCd = Math.max(
          NANO_SEEKER_TUNING.minCooldownTicks,
          NANO_SEEKER_TUNING.baseCooldownTicks - (seekerLvl - 1) * 2,
        );
        state.runnerWeaponCooldowns[wBase + WEAPON_NANO_SEEKER] = applyCooldownTrim(
          state,
          p,
          rawCd,
          NANO_SEEKER_TUNING.minCooldownTicks,
        );
      }
    }
  }

  return anyKilled;
}

/** Step all active projectiles (Pulse Shard, Logic Bomb, Nano Seeker, Enemy Bolt). Returns true if any enemy died. */
export function stepProjectiles(state: NullSwarmState): boolean {
  let anyKilled = false;
  const pCount = state.config.playerCount;
  const layout = state.resolvedStageLayout;
  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
  const isAliveEnemy = (uid: number): boolean => (enemyHp[uid] ?? 0) > 0;

  for (let i = state.projectileCount - 1; i >= 0; i--) {
    const kind = state.projKind[i] ?? PROJ_KIND_PULSE_SHARD;
    const px = state.projPosX[i] ?? 0;
    const py = state.projPosY[i] ?? 0;
    state.projPrevX[i] = px;
    state.projPrevY[i] = py;

    // Nano Seeker homing steer via generational handle check
    if (kind === PROJ_KIND_NANO_SEEKER) {
      let handle = state.projTargetHandle[i] ?? NULL_ENTITY_HANDLE;
      let targetIdx = resolveEnemyHandle(state, handle);
      if (targetIdx === -1) {
        const hadStaleHandle = handle !== NULL_ENTITY_HANDLE;
        state.projTargetHandle[i] = NULL_ENTITY_HANDLE;
        // Re-acquire immediately on stale lock break, or every 4 ticks when unguided
        if (hadStaleHandle || ((state.projTtl[i] ?? 0) & 3) === 0) {
          const freshIdx = findNearestEnemy(
            state,
            px,
            py,
            NANO_SEEKER_TUNING.acquireRangeQ10,
            -1,
            isAliveEnemy,
          );
          if (freshIdx !== -1) {
            handle = getEnemyHandle(state, freshIdx);
            state.projTargetHandle[i] = handle;
            targetIdx = freshIdx;
          }
        }
      }
      if (targetIdx !== -1) {
        const tx = enemyPosX[targetIdx] ?? px;
        const ty = enemyPosY[targetIdx] ?? py;
        scaleVecQ10(
          tx - px,
          ty - py,
          NANO_SEEKER_TUNING.speedQ10PerTick,
          state.sepForceScratch,
          0,
        );
        const curVx = state.projVelX[i] ?? 0;
        const curVy = state.projVelY[i] ?? 0;
        const blendedX = lerpQ10(
          curVx,
          state.sepForceScratch[0] ?? curVx,
          NANO_SEEKER_TUNING.steerLerpQ10,
        );
        const blendedY = lerpQ10(
          curVy,
          state.sepForceScratch[1] ?? curVy,
          NANO_SEEKER_TUNING.steerLerpQ10,
        );
        scaleVecQ10(
          blendedX,
          blendedY,
          NANO_SEEKER_TUNING.speedQ10PerTick,
          state.sepForceScratch,
          2,
        );
        state.projVelX[i] = state.sepForceScratch[2] ?? curVx;
        state.projVelY[i] = state.sepForceScratch[3] ?? curVy;
      }
    }

    // Logic Bomb lob & arming behavior
    if (kind === PROJ_KIND_LOGIC_BOMB) {
      const fuse = (state.projFuseTicks[i] ?? 1) - 1;
      state.projFuseTicks[i] = Math.max(0, fuse);
      const elapsed = LOGIC_BOMB_TUNING.fuseTicks - fuse;
      let nx = px;
      let ny = py;
      if (elapsed <= LOGIC_BOMB_TUNING.lobTicks) {
        clampAndSlideStagePos(
          state.seed,
          layout,
          (px + (state.projVelX[i] ?? 0)) | 0,
          (py + (state.projVelY[i] ?? 0)) | 0,
          384,
          state.sepForceScratch,
          0,
        );
        nx = state.sepForceScratch[0] ?? px;
        ny = state.sepForceScratch[1] ?? py;
        state.projPosX[i] = nx;
        state.projPosY[i] = ny;
      } else {
        state.projVelX[i] = 0;
        state.projVelY[i] = 0;
      }

      const armed = elapsed >= LOGIC_BOMB_TUNING.lobTicks;
      const proxEnemy = armed
        ? findNearestEnemy(
            state,
            nx,
            ny,
            LOGIC_BOMB_TUNING.triggerRadiusQ10,
            -1,
            isAliveEnemy,
          )
        : -1;

      if (fuse <= 0 || proxEnemy !== -1) {
        const blastRadius = state.projRadiusQ10[i] ?? LOGIC_BOMB_TUNING.baseBlastRadiusQ10;
        const dmg = state.projDamage[i] ?? 1;
        const owner = state.projOwner[i] ?? 1;
        swapRemoveProjectile(state, i);

        pushTickFx(state, FX_KIND_BOMB_BLAST, nx, ny, blastRadius, 0, owner);
        const found = queryEnemiesInRadius(
          state,
          nx,
          ny,
          blastRadius,
          state.queryScratch,
          64,
        );
        for (let q = 0; q < found; q++) {
          const eid = state.queryScratch[q] ?? -1;
          if (eid >= 0 && (enemyHp[eid] ?? 0) > 0) {
            if (
              damageEnemy(
                state,
                eid,
                dmg,
                0,
                (enemyPosX[eid] ?? nx) - nx,
                (enemyPosY[eid] ?? ny) - ny,
                840,
              )
            ) {
              anyKilled = true;
            }
          }
        }
      }
      continue;
    }

    const nx = (px + (state.projVelX[i] ?? 0)) | 0;
    const ny = (py + (state.projVelY[i] ?? 0)) | 0;
    const ttl = (state.projTtl[i] ?? 1) - 1;

    if (ttl <= 0 || !isInsideStageBounds(state.seed, layout, nx, ny)) {
      swapRemoveProjectile(state, i);
      continue;
    }

    state.projPosX[i] = nx;
    state.projPosY[i] = ny;
    state.projTtl[i] = ttl;

    // Hostile enemy bolt hits runners
    if (kind === PROJ_KIND_ENEMY_BOLT) {
      const hitDist =
        RUNNER_TUNING.collisionRadiusQ10 + ENEMY_SPECIAL_TUNING.leechBoltHitRadiusQ10;
      const hitDistSq = hitDist * hitDist;
      let hitRunner = false;
      for (let p = 0; p < pCount; p++) {
        if ((state.runnerHp[p] ?? 0) <= 0) continue;
        const rx = state.runnerPosX[p] ?? 0;
        const ry = state.runnerPosY[p] ?? 0;
        if (distSq(rx - nx, ry - ny) <= hitDistSq) {
          hitRunner = true;
          if (
            (state.runnerInvulnTicks[p] ?? 0) === 0 &&
            (state.runnerRebootShieldTicks[p] ?? 0) === 0 &&
            (state.runnerDashTicks[p] ?? 0) === 0
          ) {
            const dmg = state.projDamage[i] ?? 1;
            state.runnerHp[p] = Math.max(0, ((state.runnerHp[p] ?? 0) - dmg) | 0);
            state.runnerInvulnTicks[p] = RUNNER_TUNING.hitInvulnTicks;
            pushTickFx(state, FX_KIND_RUNNER_HIT, rx, ry, nx, ny, dmg);
          }
          break;
        }
      }
      if (hitRunner) {
        swapRemoveProjectile(state, i);
      }
      continue;
    }

    // Friendly projectiles (Pulse Shard & Nano Seeker) hit live enemies via sliding SpatialGrid
    const hitRadius = state.projRadiusQ10[i] ?? PULSE_SHARD_TUNING.hitRadiusQ10;
    const hitEnemy = findNearestEnemy(
      state,
      nx,
      ny,
      hitRadius,
      -1,
      isAliveEnemy,
    );
    if (hitEnemy !== -1) {
      const dmg = state.projDamage[i] ?? 1;
      const pvx = state.projVelX[i] ?? 0;
      const pvy = state.projVelY[i] ?? 0;
      const kbForce =
        kind === PROJ_KIND_PULSE_SHARD
          ? PULSE_SHARD_TUNING.knockbackQ10
          : SPAWN_TUNING.weaponKnockbackQ10;
      swapRemoveProjectile(state, i);
      if (damageEnemy(state, hitEnemy, dmg, 0, pvx, pvy, kbForce)) {
        anyKilled = true;
      }
    }
  }

  return anyKilled;
}

/** Step all 4 enemy archetypes + Kernel Warden boss AI, separation, attacks & runner contact. */
export function stepEnemies(state: NullSwarmState): void {
  const enemyCount = state.enemyCount;
  const pCount = state.config.playerCount;
  const layout = state.resolvedStageLayout;
  const relocateDistSq = ENEMY_RELOCATE_RADIUS_Q10 * ENEMY_RELOCATE_RADIUS_Q10;

  const enemyPrevX = state.enemyPrevX;
  const enemyPrevY = state.enemyPrevY;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
  const enemyKind = state.enemyKind;
  const enemyTier = state.enemyTier;
  const enemySlowTicks = state.enemySlowTicks;
  const enemyActionTimer = state.enemyActionTimer;
  const enemyState = state.enemyState;
  const enemyLungeVx = state.enemyLungeVx;
  const enemyLungeVy = state.enemyLungeVy;
  const enemyBladeCooldown = state.enemyBladeCooldown;
  const runnerPosX = state.runnerPosX;
  const runnerPosY = state.runnerPosY;
  const runnerHp = state.runnerHp;
  const sepScratch = state.sepForceScratch;

  for (let i = 0; i < enemyCount; i++) {
    const ex = enemyPosX[i] ?? 0;
    const ey = enemyPosY[i] ?? 0;
    enemyPrevX[i] = ex;
    enemyPrevY[i] = ey;

    const slow = enemySlowTicks[i] ?? 0;
    if (slow > 0) {
      enemySlowTicks[i] = slow - 1;
    }
    const bladeCd = enemyBladeCooldown[i] ?? 0;
    if (bladeCd > 0) {
      enemyBladeCooldown[i] = bladeCd - 1;
    }
    const flash = state.enemyHitFlashTicks[i] ?? 0;
    if (flash > 0) {
      state.enemyHitFlashTicks[i] = flash - 1;
    }

    // Nearest alive runner (deterministic lowest-slot tie-break)
    let targetP = -1;
    let bestDSq = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < pCount; p++) {
      if ((runnerHp[p] ?? 0) <= 0) continue;
      const dSq = distSq((runnerPosX[p] ?? 0) - ex, (runnerPosY[p] ?? 0) - ey);
      if (dSq < bestDSq) {
        bestDSq = dSq;
        targetP = p;
      }
    }
    if (targetP === -1) continue;

    const rx = runnerPosX[targetP] ?? ex;
    const ry = runnerPosY[targetP] ?? ey;

    // Relocate enemies that drift far off-screen behind the scrolling squad (classic VS recycling)
    if (bestDSq > relocateDistSq) {
      computeOffscreenSpawnPos(
        state.prng,
        state.seed,
        layout,
        rx,
        ry,
        sepScratch,
        0,
      );
      const relocX = sepScratch[0] ?? ex;
      const relocY = sepScratch[1] ?? ey;
      enemyPrevX[i] = relocX;
      enemyPrevY[i] = relocY;
      enemyPosX[i] = relocX;
      enemyPosY[i] = relocY;
      continue;
    }

    const kind = enemyKind[i] ?? ENEMY_KIND_NULL_MITE;
    const tier = enemyTier[i] ?? 0;
    const def =
      ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
    const slowed = slow > 0;
    const baseSpeed = slowed
      ? Math.max(16, mulQ10(def.speedQ10PerTick, ARC_CONDUIT_TUNING.slowSpeedFactorQ10))
      : def.speedQ10PerTick;

    let nx = ex;
    let ny = ey;

    if (kind === ENEMY_KIND_GLITCH_DASHER) {
      const aiState = enemyState[i] ?? ENEMY_AI_CHASE;
      let timer = enemyActionTimer[i] ?? 0;

      if (aiState === ENEMY_AI_TELEGRAPH) {
        if (timer > 1) {
          enemyActionTimer[i] = timer - 1;
        } else {
          enemyState[i] = ENEMY_AI_LUNGE;
          enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherLungeTicks;
        }
      } else if (aiState === ENEMY_AI_LUNGE) {
        clampAndSlideStagePos(
          state.seed,
          layout,
          (ex + (enemyLungeVx[i] ?? 0)) | 0,
          (ey + (enemyLungeVy[i] ?? 0)) | 0,
          def.collisionRadiusQ10,
          sepScratch,
          0,
        );
        nx = sepScratch[0] ?? ex;
        ny = sepScratch[1] ?? ey;
        if (timer > 1) {
          enemyActionTimer[i] = timer - 1;
        } else {
          enemyState[i] = ENEMY_AI_CHASE;
          enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherCooldownTicks;
        }
      } else {
        if (timer > 0) {
          timer--;
          enemyActionTimer[i] = timer;
        }
        const trigSq =
          ENEMY_SPECIAL_TUNING.dasherTriggerRangeQ10 *
          ENEMY_SPECIAL_TUNING.dasherTriggerRangeQ10;
        if (timer === 0 && bestDSq <= trigSq && bestDSq > 0) {
          const lungeSpeed = slowed
            ? mulQ10(
                ENEMY_SPECIAL_TUNING.dasherLungeSpeedQ10,
                ARC_CONDUIT_TUNING.slowSpeedFactorQ10,
              )
            : ENEMY_SPECIAL_TUNING.dasherLungeSpeedQ10;
          scaleVecQ10(rx - ex, ry - ey, lungeSpeed, sepScratch, 0);
          enemyLungeVx[i] = sepScratch[0] ?? 0;
          enemyLungeVy[i] = sepScratch[1] ?? 0;
          enemyState[i] = ENEMY_AI_TELEGRAPH;
          enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherWindupTicks;
        } else {
          scaleVecQ10(rx - ex, ry - ey, Q10_SCALE, sepScratch, 0);
          const chaseX = sepScratch[0] ?? 0;
          const chaseY = sepScratch[1] ?? 0;
          computeEnemySeparation(
            state,
            i,
            def.separationRadiusQ10,
            def.separationMaxNeighbors,
            sepScratch,
            0,
          );
          const sepX = mulQ10(sepScratch[0] ?? 0, def.separationWeightQ10);
          const sepY = mulQ10(sepScratch[1] ?? 0, def.separationWeightQ10);
          scaleVecQ10(chaseX + sepX, chaseY + sepY, baseSpeed, sepScratch, 0);
          clampAndSlideStagePos(
            state.seed,
            layout,
            (ex + (sepScratch[0] ?? 0)) | 0,
            (ey + (sepScratch[1] ?? 0)) | 0,
            def.collisionRadiusQ10,
            sepScratch,
            0,
          );
          nx = sepScratch[0] ?? ex;
          ny = sepScratch[1] ?? ey;
        }
      }
    } else if (kind === ENEMY_KIND_LEECH_DRONE) {
      const dist = isqrt(bestDSq);
      let moveX: number;
      let moveY: number;
      if (dist > ENEMY_SPECIAL_TUNING.leechPreferredMaxQ10) {
        scaleVecQ10(rx - ex, ry - ey, Q10_SCALE, sepScratch, 0);
        moveX = sepScratch[0] ?? 0;
        moveY = sepScratch[1] ?? 0;
      } else if (dist < ENEMY_SPECIAL_TUNING.leechPreferredMinQ10) {
        scaleVecQ10(ex - rx, ey - ry, Q10_SCALE, sepScratch, 0);
        moveX = sepScratch[0] ?? 0;
        moveY = sepScratch[1] ?? 0;
      } else {
        scaleVecQ10(-(ry - ey), rx - ex, Q10_SCALE, sepScratch, 0);
        moveX = sepScratch[0] ?? 0;
        moveY = sepScratch[1] ?? 0;
      }

      computeEnemySeparation(
        state,
        i,
        def.separationRadiusQ10,
        def.separationMaxNeighbors,
        sepScratch,
        0,
      );
      const sepX = mulQ10(sepScratch[0] ?? 0, def.separationWeightQ10);
      const sepY = mulQ10(sepScratch[1] ?? 0, def.separationWeightQ10);
      scaleVecQ10(moveX + sepX, moveY + sepY, baseSpeed, sepScratch, 0);
      clampAndSlideStagePos(
        state.seed,
        layout,
        (ex + (sepScratch[0] ?? 0)) | 0,
        (ey + (sepScratch[1] ?? 0)) | 0,
        def.collisionRadiusQ10,
        sepScratch,
        0,
      );
      nx = sepScratch[0] ?? ex;
      ny = sepScratch[1] ?? ey;

      let fireTimer = enemyActionTimer[i] ?? 0;
      if (fireTimer > 0) {
        fireTimer--;
        enemyActionTimer[i] = fireTimer;
      }
      if (fireTimer === 0 && dist <= ENEMY_SPECIAL_TUNING.leechFireRangeQ10) {
        scaleVecQ10(
          rx - nx,
          ry - ny,
          ENEMY_SPECIAL_TUNING.leechBoltSpeedQ10,
          sepScratch,
          0,
        );
        const boltDmg = computeEnemyDamage(ENEMY_KIND_LEECH_DRONE, tier);
        spawnProjectile(
          state,
          nx,
          ny,
          sepScratch[0] ?? 0,
          sepScratch[1] ?? 0,
          boltDmg,
          ENEMY_SPECIAL_TUNING.leechBoltTtlTicks,
          0,
          PROJ_KIND_ENEMY_BOLT,
          NULL_ENTITY_HANDLE,
          ENEMY_SPECIAL_TUNING.leechBoltHitRadiusQ10,
          0,
        );
        enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.leechFireCooldownTicks;
      }
    } else if (kind === ENEMY_KIND_KERNEL_WARDEN) {
      const aiState = enemyState[i] ?? ENEMY_AI_CHASE;
      let timer = enemyActionTimer[i] ?? 0;

      if (aiState === ENEMY_AI_TELEGRAPH) {
        pushTickFx(
          state,
          FX_KIND_BOSS_TELEGRAPH,
          ex,
          ey,
          ENEMY_SPECIAL_TUNING.wardenSlamRadiusQ10,
          timer,
          ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks,
        );
        if (timer > 1) {
          enemyActionTimer[i] = timer - 1;
        } else {
          const slamRadius = ENEMY_SPECIAL_TUNING.wardenSlamRadiusQ10;
          const slamRadiusSq = slamRadius * slamRadius;
          const baseDmg = computeEnemyDamage(ENEMY_KIND_KERNEL_WARDEN, tier);
          const slamDmg = clampEndlessStat(
            Math.trunc((baseDmg * ENEMY_SPECIAL_TUNING.wardenSlamDamageMultPct) / 100),
            1,
          );
          pushTickFx(state, FX_KIND_BOSS_SLAM, ex, ey, slamRadius, 0, tier);

          for (let p = 0; p < pCount; p++) {
            if ((runnerHp[p] ?? 0) <= 0) continue;
            if (
              (state.runnerInvulnTicks[p] ?? 0) > 0 ||
              (state.runnerRebootShieldTicks[p] ?? 0) > 0 ||
              (state.runnerDashTicks[p] ?? 0) > 0
            ) {
              continue;
            }
            const prx = runnerPosX[p] ?? 0;
            const pry = runnerPosY[p] ?? 0;
            if (distSq(prx - ex, pry - ey) <= slamRadiusSq) {
              runnerHp[p] = Math.max(0, ((runnerHp[p] ?? 0) - slamDmg) | 0);
              state.runnerInvulnTicks[p] = RUNNER_TUNING.hitInvulnTicks;
              pushTickFx(state, FX_KIND_RUNNER_HIT, prx, pry, ex, ey, slamDmg);
            }
          }

          const bolts = ENEMY_SPECIAL_TUNING.wardenRadialBolts;
          for (let b = 0; b < bolts; b++) {
            const angle = Math.trunc((b * 256) / bolts) & 255;
            const bvx = mulQ10(cosQ10(angle), ENEMY_SPECIAL_TUNING.wardenBoltSpeedQ10);
            const bvy = mulQ10(sinQ10(angle), ENEMY_SPECIAL_TUNING.wardenBoltSpeedQ10);
            spawnProjectile(
              state,
              ex,
              ey,
              bvx,
              bvy,
              baseDmg,
              ENEMY_SPECIAL_TUNING.wardenBoltTtlTicks,
              0,
              PROJ_KIND_ENEMY_BOLT,
              NULL_ENTITY_HANDLE,
              ENEMY_SPECIAL_TUNING.leechBoltHitRadiusQ10,
              0,
            );
          }

          enemyState[i] = ENEMY_AI_CHASE;
          enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.wardenSlamCooldownTicks;
        }
      } else {
        scaleVecQ10(rx - ex, ry - ey, baseSpeed, sepScratch, 0);
        clampAndSlideStagePos(
          state.seed,
          layout,
          (ex + (sepScratch[0] ?? 0)) | 0,
          (ey + (sepScratch[1] ?? 0)) | 0,
          def.collisionRadiusQ10,
          sepScratch,
          0,
        );
        nx = sepScratch[0] ?? ex;
        ny = sepScratch[1] ?? ey;

        if (timer > 0) {
          timer--;
          enemyActionTimer[i] = timer;
        }
        if (timer === 0) {
          enemyState[i] = ENEMY_AI_TELEGRAPH;
          enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks;
        }
      }
    } else {
      scaleVecQ10(rx - ex, ry - ey, Q10_SCALE, sepScratch, 0);
      const chaseX = sepScratch[0] ?? 0;
      const chaseY = sepScratch[1] ?? 0;

      computeEnemySeparation(
        state,
        i,
        def.separationRadiusQ10,
        def.separationMaxNeighbors,
        sepScratch,
        0,
      );
      const sepX = mulQ10(sepScratch[0] ?? 0, def.separationWeightQ10);
      const sepY = mulQ10(sepScratch[1] ?? 0, def.separationWeightQ10);

      scaleVecQ10(chaseX + sepX, chaseY + sepY, baseSpeed, sepScratch, 0);
      clampAndSlideStagePos(
        state.seed,
        layout,
        (ex + (sepScratch[0] ?? 0)) | 0,
        (ey + (sepScratch[1] ?? 0)) | 0,
        def.collisionRadiusQ10,
        sepScratch,
        0,
      );
      nx = sepScratch[0] ?? ex;
      ny = sepScratch[1] ?? ey;
    }

    enemyPosX[i] = nx;
    enemyPosY[i] = ny;

    // Contact damage check against nearest runner
    const contactDist = RUNNER_TUNING.collisionRadiusQ10 + def.collisionRadiusQ10;
    const contactDistSq = contactDist * contactDist;
    const newDSq = distSq(rx - nx, ry - ny);
    if (
      newDSq <= contactDistSq &&
      (state.runnerInvulnTicks[targetP] ?? 0) === 0 &&
      (state.runnerRebootShieldTicks[targetP] ?? 0) === 0 &&
      (state.runnerDashTicks[targetP] ?? 0) === 0
    ) {
      const dmg = computeEnemyDamage(kind, tier);
      const curHp = runnerHp[targetP] ?? 0;
      runnerHp[targetP] = Math.max(0, (curHp - dmg) | 0);
      state.runnerInvulnTicks[targetP] = RUNNER_TUNING.hitInvulnTicks;
      pushTickFx(state, FX_KIND_RUNNER_HIT, rx, ry, nx, ny, dmg);
    }
  }
}

/** Step Q10 magnet data-shard & boss pickups (0-GC swap-remove). */
export function stepPickups(state: NullSwarmState): void {
  const pCount = state.config.playerCount;
  const layout = state.resolvedStageLayout;
  const collectRadiusSq =
    RUNNER_TUNING.pickupCollectRadiusQ10 * RUNNER_TUNING.pickupCollectRadiusQ10;

  for (let i = state.pickupCount - 1; i >= 0; i--) {
    const px = state.pickupPosX[i] ?? 0;
    const py = state.pickupPosY[i] ?? 0;
    state.pickupPrevX[i] = px;
    state.pickupPrevY[i] = py;

    const ttl = (state.pickupTtl[i] ?? 1) - 1;
    if (ttl <= 0) {
      swapRemovePickup(state, i);
      continue;
    }
    state.pickupTtl[i] = ttl;

    let bestP = -1;
    let bestDSq = Number.MAX_SAFE_INTEGER;
    let bestMagnetRadius = RUNNER_TUNING.baseMagnetRadiusQ10;

    for (let p = 0; p < pCount; p++) {
      if ((state.runnerHp[p] ?? 0) <= 0) continue;
      const magLvl =
        state.runnerPassiveLevels[p * PASSIVE_COUNT + PASSIVE_MAGNET_COIL] ?? 0;
      const magnetRadius = Math.min(
        RUNNER_TUNING.maxMagnetRadiusQ10,
        RUNNER_TUNING.baseMagnetRadiusQ10 +
          magLvl * PASSIVE_TUNING.magnetRadiusPerLevelQ10,
      );
      const magnetSq = magnetRadius * magnetRadius;
      const dSq = distSq((state.runnerPosX[p] ?? 0) - px, (state.runnerPosY[p] ?? 0) - py);
      if (dSq <= magnetSq && dSq < bestDSq) {
        bestDSq = dSq;
        bestP = p;
        bestMagnetRadius = magnetRadius;
      }
    }

    if (bestP === -1) continue;

    const rx = state.runnerPosX[bestP] ?? px;
    const ry = state.runnerPosY[bestP] ?? py;

    if (bestDSq <= collectRadiusSq) {
      const kind = state.pickupKind[i] ?? PICKUP_KIND_DATA_SHARD;
      const value = state.pickupValue[i] ?? 1;
      swapRemovePickup(state, i);
      pushTickFx(state, FX_KIND_PICKUP, px, py, rx, ry, kind);

      if (kind === PICKUP_KIND_DATA_SHARD) {
        const magLvl =
          state.runnerPassiveLevels[bestP * PASSIVE_COUNT + PASSIVE_MAGNET_COIL] ?? 0;
        const scaledXp = clampEndlessStat(
          Math.trunc((value * (100 + magLvl * PASSIVE_TUNING.xpBonusPctPerLevel)) / 100),
          1,
        );
        awardTeamXp(state, scaledXp);
      } else if (kind === PICKUP_KIND_REBOOT_CELL) {
        if (state.rebootCharges < MAX_REBOOT_CHARGES) {
          state.rebootCharges = (state.rebootCharges + 1) | 0;
        } else {
          awardTeamXp(state, value);
        }
      } else if (kind === PICKUP_KIND_MED_PATCH) {
        const maxHp = state.runnerMaxHp[bestP] ?? state.config.startingHp;
        state.runnerHp[bestP] = Math.min(
          maxHp,
          clampEndlessStat((state.runnerHp[bestP] ?? 0) + value, 1),
        );
      } else if (kind === PICKUP_KIND_SUPPLY_CRATE) {
        resolveSupplyCrate(state, bestP);
      }
      continue;
    }

    const kind = state.pickupKind[i] ?? PICKUP_KIND_DATA_SHARD;
    const prevPull = state.pickupPullTicks[i] ?? 0;
    const nextPull = prevPull < 255 ? prevPull + 1 : 255;
    state.pickupPullTicks[i] = nextPull;

    // Classic Vampire Survivors anticipation hop: XP shards pop slightly away before snapping in
    if (kind === PICKUP_KIND_DATA_SHARD && nextPull <= SPAWN_TUNING.pickupHopTicks) {
      scaleVecQ10(px - rx, py - ry, SPAWN_TUNING.pickupHopSpeedQ10, state.sepForceScratch, 0);
      clampStageWalls(
        layout,
        (px + (state.sepForceScratch[0] ?? 0)) | 0,
        (py + (state.sepForceScratch[1] ?? 0)) | 0,
        256,
        state.sepForceScratch,
        0,
      );
      state.pickupPosX[i] = state.sepForceScratch[0] ?? px;
      state.pickupPosY[i] = state.sepForceScratch[1] ?? py;
      continue;
    }

    const dist = isqrt(bestDSq);
    const closenessQ10 =
      bestMagnetRadius > 0
        ? clampInt(
            Math.trunc(((bestMagnetRadius - dist) * Q10_SCALE) / bestMagnetRadius),
            0,
            Q10_SCALE,
          )
        : Q10_SCALE;
    const pullSpeed = lerpQ10(
      RUNNER_TUNING.pickupPullMinSpeedQ10,
      RUNNER_TUNING.pickupPullMaxSpeedQ10,
      closenessQ10,
    );
    if (dist <= pullSpeed) {
      state.pickupPosX[i] = rx;
      state.pickupPosY[i] = ry;
    } else {
      scaleVecQ10(rx - px, ry - py, pullSpeed, state.sepForceScratch, 0);
      clampStageWalls(
        layout,
        (px + (state.sepForceScratch[0] ?? 0)) | 0,
        (py + (state.sepForceScratch[1] ?? 0)) | 0,
        256,
        state.sepForceScratch,
        0,
      );
      state.pickupPosX[i] = state.sepForceScratch[0] ?? px;
      state.pickupPosY[i] = state.sepForceScratch[1] ?? py;
    }
  }
}

/** Check if any Kernel Warden boss is currently alive in the arena. */
export function findActiveBossIndex(state: NullSwarmState): number {
  for (let i = 0; i < state.enemyCount; i++) {
    if (
      (state.enemyKind[i] ?? 0) === ENEMY_KIND_KERNEL_WARDEN &&
      (state.enemyHp[i] ?? 0) > 0
    ) {
      return i;
    }
  }
  return -1;
}
