import {
  NULL_ENTITY_HANDLE,
  clampInt,
  cosQ10,
  isHandleAlive,
  mulQ10,
  nextHandleGen,
  packEntityHandle,
  scaleVecQ10,
  sinQ10,
  unpackHandleSlot,
} from '@terribleturtles/ironstep/sim';
import {
  ENEMY_AI_CHASE,
  ENEMY_FLAG_ELITE,
  ENEMY_FLAG_NONE,
  ENEMY_FLAG_REVERTED,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_HIT,
  FX_KIND_KILL,
  MATCH_STATUS_VICTORY,
  MAX_REBOOT_CHARGES,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_MED_PATCH,
  PICKUP_KIND_SUPPLY_CRATE,
  SPAWN_TUNING,
  clampEndlessStat,
  computeEnemyMaxHp,
} from './config.ts';
import { clampAndSlideStagePos } from './stage.ts';
import { pushTickFx } from './state.ts';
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

export function spawnProjectile(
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
