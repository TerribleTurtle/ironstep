import {
  Q10_SCALE,
  clampInt,
  distSq,
  isqrt,
  lerpQ10,
  scaleVecQ10,
} from '@terribleturtles/ironstep/sim';
import {
  DRAFT_HISTORY_CAPACITY,
  FX_KIND_CRATE_OPEN,
  FX_KIND_LEVEL_UP,
  FX_KIND_PICKUP,
  MAX_REBOOT_CHARGES,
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
  WEAPON_COUNT,
  WEAPON_MAX_LEVEL,
  WEAPON_METADATA,
  WEAPON_PULSE_SHARD,
  clampEndlessStat,
  computeXpForNextLevel,
} from './config.ts';
import { generateDraftCardIds } from './draft.ts';
import { swapRemovePickup } from './entities.ts';
import { clampStageWalls } from './stage.ts';
import { pushTickFx } from './state.ts';
import type { NullSwarmState } from './state.ts';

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
