import {
  NULL_ENTITY_HANDLE,
  Q10_SCALE,
  absInt,
  cosQ10,
  distSq,
  lerpQ10,
  mulQ10,
  scaleVecQ10,
  sinQ10,
} from '@terribleturtles/ironstep/sim';
import {
  ARC_CONDUIT_TUNING,
  ENEMY_KIND_NULL_MITE,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_PULSE_FIRE,
  FX_KIND_RUNNER_HIT,
  LOGIC_BOMB_TUNING,
  MAX_ORBIT_BLADES,
  NANO_SEEKER_TUNING,
  NULL_BEAM_TUNING,
  ORBITING_BLADES_TUNING,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_COUNT,
  PASSIVE_TUNING,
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
  WEAPON_NANO_SEEKER,
  WEAPON_NULL_BEAM,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
  clampEndlessStat,
} from './config.ts';
import {
  damageEnemy,
  getEnemyHandle,
  resolveEnemyHandle,
  spawnProjectile,
  swapRemoveProjectile,
} from './entities.ts';
import {
  clampAndSlideStagePos,
  clampStageWalls,
  isInsideStageBounds,
} from './stage.ts';
import {
  findNearestEnemy,
  pushTickFx,
  queryEnemiesInRadius,
} from './state.ts';
import type { NullSwarmState } from './state.ts';

let activeEnemyHp: Int32Array | null = null;

function isActiveEnemyAlive(uid: number): boolean {
  return activeEnemyHp !== null && (activeEnemyHp[uid] ?? 0) > 0;
}

function findNearestAliveEnemy(
  state: NullSwarmState,
  worldX: number,
  worldY: number,
  maxRadiusQ10: number,
): number {
  activeEnemyHp = state.enemyHp;
  const idx = findNearestEnemy(
    state,
    worldX,
    worldY,
    maxRadiusQ10,
    -1,
    isActiveEnemyAlive,
  );
  activeEnemyHp = null;
  return idx;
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

/** 1. Pulse Shard (auto-aim rapid bolts; chunky Lv2/Lv4/Lv6 spread; Evolved Hyper Railburst = 5 bolts). */
function stepPulseShardWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): void {
  const pulseLvl = state.runnerWeaponLevels[wBase + WEAPON_PULSE_SHARD] ?? 0;
  if (pulseLvl <= 0 || (state.runnerWeaponCooldowns[wBase + WEAPON_PULSE_SHARD] ?? 0) !== 0) {
    return;
  }
  const targetIdx = findNearestAliveEnemy(state, rx, ry, PULSE_SHARD_TUNING.rangeQ10);
  if (targetIdx === -1) return;

  const pulseEvo = (evolvedMask & (1 << WEAPON_PULSE_SHARD)) !== 0;
  const tx = state.enemyPosX[targetIdx] ?? rx;
  const ty = state.enemyPosY[targetIdx] ?? ry;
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

/** 2. Arc Conduit (chain lightning + deterministic slow, 0-GC). */
function stepArcConduitWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): boolean {
  const arcLvl = state.runnerWeaponLevels[wBase + WEAPON_ARC_CONDUIT] ?? 0;
  if (arcLvl <= 0 || (state.runnerWeaponCooldowns[wBase + WEAPON_ARC_CONDUIT] ?? 0) !== 0) {
    return false;
  }
  const firstIdx = findNearestAliveEnemy(state, rx, ry, ARC_CONDUIT_TUNING.rangeQ10);
  if (firstIdx === -1) return false;

  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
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

  let anyKilled = false;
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
  return anyKilled;
}

/** 3. Orbiting Blades (`SIN_LUT_Q10` / `COS_LUT_Q10` deterministic rotation + radial knockback). */
function stepOrbitingBladesWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): boolean {
  const bladeLvl = state.runnerWeaponLevels[wBase + WEAPON_ORBITING_BLADES] ?? 0;
  if (bladeLvl <= 0) return false;

  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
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

  let anyKilled = false;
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
  return anyKilled;
}

/** 4. Null Beam (facing-driven piercing corridor rail; Evolved Void Lance = bidirectional twin rail). */
function stepNullBeamWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): boolean {
  const beamLvl = state.runnerWeaponLevels[wBase + WEAPON_NULL_BEAM] ?? 0;
  if (beamLvl <= 0 || (state.runnerWeaponCooldowns[wBase + WEAPON_NULL_BEAM] ?? 0) !== 0) {
    return false;
  }
  const hasNearby = findNearestAliveEnemy(state, rx, ry, NULL_BEAM_TUNING.rangeQ10);
  if (hasNearby === -1) return false;

  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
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

  let anyKilled = false;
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
  return anyKilled;
}

/** 5. Logic Bomb (AoE proximity mine; Evolved Cluster Nova = twin +50% mega-mines). */
function stepLogicBombWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): void {
  const bombLvl = state.runnerWeaponLevels[wBase + WEAPON_LOGIC_BOMB] ?? 0;
  if (bombLvl <= 0 || (state.runnerWeaponCooldowns[wBase + WEAPON_LOGIC_BOMB] ?? 0) !== 0) {
    return;
  }
  const targetIdx = findNearestAliveEnemy(state, rx, ry, LOGIC_BOMB_TUNING.rangeQ10);
  if (targetIdx === -1) return;

  const bombEvo = (evolvedMask & (1 << WEAPON_LOGIC_BOMB)) !== 0;
  const tx = state.enemyPosX[targetIdx] ?? rx;
  const ty = state.enemyPosY[targetIdx] ?? ry;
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

/** 6. Nano Seeker (homing missiles; Lv1..6 = 1..4; Evolved Swarm Barrage = 5 rapid missiles). */
function stepNanoSeekerWeapon(
  state: NullSwarmState,
  p: number,
  rx: number,
  ry: number,
  wBase: number,
  evolvedMask: number,
): void {
  const seekerLvl = state.runnerWeaponLevels[wBase + WEAPON_NANO_SEEKER] ?? 0;
  if (seekerLvl <= 0 || (state.runnerWeaponCooldowns[wBase + WEAPON_NANO_SEEKER] ?? 0) !== 0) {
    return;
  }
  const targetIdx = findNearestAliveEnemy(state, rx, ry, NANO_SEEKER_TUNING.acquireRangeQ10);
  if (targetIdx === -1) return;

  const seekerEvo = (evolvedMask & (1 << WEAPON_NANO_SEEKER)) !== 0;
  const targetHandle = getEnemyHandle(state, targetIdx);
  const tx = state.enemyPosX[targetIdx] ?? rx;
  const ty = state.enemyPosY[targetIdx] ?? ry;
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
        : Math.trunc((m - (missileCount - 1) / 2) * 320);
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

/** Step all 6 cyber weapons across all alive runners. Returns true if any enemy died (needing compaction). */
export function stepRunnerWeapons(state: NullSwarmState): boolean {
  const pCount = state.config.playerCount;
  let anyKilled = false;

  for (let p = 0; p < pCount; p++) {
    if ((state.runnerHp[p] ?? 0) <= 0 || (state.runnerLagShieldTicks[p] ?? 0) > 0) {
      continue;
    }
    const rx = state.runnerPosX[p] ?? 0;
    const ry = state.runnerPosY[p] ?? 0;
    const wBase = p * WEAPON_COUNT;
    const evolvedMask = state.runnerWeaponEvolved[p] ?? 0;

    stepPulseShardWeapon(state, p, rx, ry, wBase, evolvedMask);
    if (stepArcConduitWeapon(state, p, rx, ry, wBase, evolvedMask)) {
      anyKilled = true;
    }
    if (stepOrbitingBladesWeapon(state, p, rx, ry, wBase, evolvedMask)) {
      anyKilled = true;
    }
    if (stepNullBeamWeapon(state, p, rx, ry, wBase, evolvedMask)) {
      anyKilled = true;
    }
    stepLogicBombWeapon(state, p, rx, ry, wBase, evolvedMask);
    stepNanoSeekerWeapon(state, p, rx, ry, wBase, evolvedMask);
  }

  return anyKilled;
}

function steerNanoSeekerProjectile(
  state: NullSwarmState,
  idx: number,
  px: number,
  py: number,
): void {
  let handle = state.projTargetHandle[idx] ?? NULL_ENTITY_HANDLE;
  let targetIdx = resolveEnemyHandle(state, handle);
  if (targetIdx === -1) {
    const hadStaleHandle = handle !== NULL_ENTITY_HANDLE;
    state.projTargetHandle[idx] = NULL_ENTITY_HANDLE;
    // Re-acquire immediately on stale lock break, or every 4 ticks when unguided
    if (hadStaleHandle || ((state.projTtl[idx] ?? 0) & 3) === 0) {
      const freshIdx = findNearestAliveEnemy(
        state,
        px,
        py,
        NANO_SEEKER_TUNING.acquireRangeQ10,
      );
      if (freshIdx !== -1) {
        handle = getEnemyHandle(state, freshIdx);
        state.projTargetHandle[idx] = handle;
        targetIdx = freshIdx;
      }
    }
  }
  if (targetIdx !== -1) {
    const tx = state.enemyPosX[targetIdx] ?? px;
    const ty = state.enemyPosY[targetIdx] ?? py;
    scaleVecQ10(
      tx - px,
      ty - py,
      NANO_SEEKER_TUNING.speedQ10PerTick,
      state.sepForceScratch,
      0,
    );
    const curVx = state.projVelX[idx] ?? 0;
    const curVy = state.projVelY[idx] ?? 0;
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
    state.projVelX[idx] = state.sepForceScratch[2] ?? curVx;
    state.projVelY[idx] = state.sepForceScratch[3] ?? curVy;
  }
}

function stepLogicBombProjectile(
  state: NullSwarmState,
  idx: number,
  px: number,
  py: number,
): boolean {
  const layout = state.resolvedStageLayout;
  const fuse = (state.projFuseTicks[idx] ?? 1) - 1;
  state.projFuseTicks[idx] = Math.max(0, fuse);
  const elapsed = LOGIC_BOMB_TUNING.fuseTicks - fuse;
  let nx = px;
  let ny = py;
  if (elapsed <= LOGIC_BOMB_TUNING.lobTicks) {
    clampAndSlideStagePos(
      state.seed,
      layout,
      (px + (state.projVelX[idx] ?? 0)) | 0,
      (py + (state.projVelY[idx] ?? 0)) | 0,
      384,
      state.sepForceScratch,
      0,
    );
    nx = state.sepForceScratch[0] ?? px;
    ny = state.sepForceScratch[1] ?? py;
    state.projPosX[idx] = nx;
    state.projPosY[idx] = ny;
  } else {
    state.projVelX[idx] = 0;
    state.projVelY[idx] = 0;
  }

  const armed = elapsed >= LOGIC_BOMB_TUNING.lobTicks;
  const proxEnemy = armed
    ? findNearestAliveEnemy(state, nx, ny, LOGIC_BOMB_TUNING.triggerRadiusQ10)
    : -1;

  if (fuse > 0 && proxEnemy === -1) {
    return false;
  }

  const blastRadius = state.projRadiusQ10[idx] ?? LOGIC_BOMB_TUNING.baseBlastRadiusQ10;
  const dmg = state.projDamage[idx] ?? 1;
  const owner = state.projOwner[idx] ?? 1;
  swapRemoveProjectile(state, idx);

  pushTickFx(state, FX_KIND_BOMB_BLAST, nx, ny, blastRadius, 0, owner);
  const found = queryEnemiesInRadius(
    state,
    nx,
    ny,
    blastRadius,
    state.queryScratch,
    64,
  );
  const enemyHp = state.enemyHp;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
  let anyKilled = false;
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
  return anyKilled;
}

/** Step all active projectiles (Pulse Shard, Logic Bomb, Nano Seeker, Enemy Bolt). Returns true if any enemy died. */
export function stepProjectiles(state: NullSwarmState): boolean {
  let anyKilled = false;
  const pCount = state.config.playerCount;
  const layout = state.resolvedStageLayout;

  for (let i = state.projectileCount - 1; i >= 0; i--) {
    const kind = state.projKind[i] ?? PROJ_KIND_PULSE_SHARD;
    const px = state.projPosX[i] ?? 0;
    const py = state.projPosY[i] ?? 0;
    state.projPrevX[i] = px;
    state.projPrevY[i] = py;

    // Nano Seeker homing steer via generational handle check
    if (kind === PROJ_KIND_NANO_SEEKER) {
      steerNanoSeekerProjectile(state, i, px, py);
    }

    // Logic Bomb lob & arming behavior
    if (kind === PROJ_KIND_LOGIC_BOMB) {
      if (stepLogicBombProjectile(state, i, px, py)) {
        anyKilled = true;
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
            (state.runnerLagShieldTicks[p] ?? 0) === 0 &&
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
    const hitEnemy = findNearestAliveEnemy(state, nx, ny, hitRadius);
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
