import {
  NULL_ENTITY_HANDLE,
  Q10_SCALE,
  cosQ10,
  distSq,
  isqrt,
  mulQ10,
  scaleVecQ10,
  sinQ10,
} from '@terribleturtles/ironstep/sim';
import {
  ARC_CONDUIT_TUNING,
  ENEMY_AI_CHASE,
  ENEMY_AI_LUNGE,
  ENEMY_AI_TELEGRAPH,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  ENEMY_KIND_NULL_MITE,
  ENEMY_RELOCATE_RADIUS_Q10,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_RUNNER_HIT,
  PROJ_KIND_ENEMY_BOLT,
  RUNNER_TUNING,
  clampEndlessStat,
  computeEnemyDamage,
} from './config.ts';
import type { EnemyArchetypeTuning } from './config.ts';
import { spawnEnemyAt, spawnProjectile } from './entities.ts';
import {
  clampAndSlideStagePos,
  computeOffscreenSpawnPos,
} from './stage.ts';
import {
  computeEnemySeparation,
  pushTickFx,
} from './state.ts';
import type { NullSwarmState } from './state.ts';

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

function stepGlitchDasherAi(
  state: NullSwarmState,
  i: number,
  ex: number,
  ey: number,
  rx: number,
  ry: number,
  bestDSq: number,
  baseSpeed: number,
  slowed: boolean,
  def: EnemyArchetypeTuning,
): void {
  const layout = state.resolvedStageLayout;
  const sepScratch = state.sepForceScratch;
  const aiState = state.enemyState[i] ?? ENEMY_AI_CHASE;
  let timer = state.enemyActionTimer[i] ?? 0;
  let nx = ex;
  let ny = ey;

  if (aiState === ENEMY_AI_TELEGRAPH) {
    if (timer > 1) {
      state.enemyActionTimer[i] = timer - 1;
    } else {
      state.enemyState[i] = ENEMY_AI_LUNGE;
      state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherLungeTicks;
    }
  } else if (aiState === ENEMY_AI_LUNGE) {
    clampAndSlideStagePos(
      state.seed,
      layout,
      (ex + (state.enemyLungeVx[i] ?? 0)) | 0,
      (ey + (state.enemyLungeVy[i] ?? 0)) | 0,
      def.collisionRadiusQ10,
      sepScratch,
      0,
    );
    nx = sepScratch[0] ?? ex;
    ny = sepScratch[1] ?? ey;
    if (timer > 1) {
      state.enemyActionTimer[i] = timer - 1;
    } else {
      state.enemyState[i] = ENEMY_AI_CHASE;
      state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherCooldownTicks;
    }
  } else {
    if (timer > 0) {
      timer--;
      state.enemyActionTimer[i] = timer;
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
      state.enemyLungeVx[i] = sepScratch[0] ?? 0;
      state.enemyLungeVy[i] = sepScratch[1] ?? 0;
      state.enemyState[i] = ENEMY_AI_TELEGRAPH;
      state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.dasherWindupTicks;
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

  state.enemyPosX[i] = nx;
  state.enemyPosY[i] = ny;
}

function stepLeechDroneAi(
  state: NullSwarmState,
  i: number,
  ex: number,
  ey: number,
  rx: number,
  ry: number,
  bestDSq: number,
  tier: number,
  baseSpeed: number,
  def: EnemyArchetypeTuning,
): void {
  const layout = state.resolvedStageLayout;
  const sepScratch = state.sepForceScratch;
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
  const nx = sepScratch[0] ?? ex;
  const ny = sepScratch[1] ?? ey;

  let fireTimer = state.enemyActionTimer[i] ?? 0;
  if (fireTimer > 0) {
    fireTimer--;
    state.enemyActionTimer[i] = fireTimer;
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
    state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.leechFireCooldownTicks;
  }

  state.enemyPosX[i] = nx;
  state.enemyPosY[i] = ny;
}

function stepKernelWardenAi(
  state: NullSwarmState,
  i: number,
  ex: number,
  ey: number,
  rx: number,
  ry: number,
  tier: number,
  baseSpeed: number,
  def: EnemyArchetypeTuning,
): void {
  const pCount = state.config.playerCount;
  const layout = state.resolvedStageLayout;
  const sepScratch = state.sepForceScratch;
  const runnerPosX = state.runnerPosX;
  const runnerPosY = state.runnerPosY;
  const runnerHp = state.runnerHp;
  const aiState = state.enemyState[i] ?? ENEMY_AI_CHASE;
  let timer = state.enemyActionTimer[i] ?? 0;
  let nx = ex;
  let ny = ey;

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
      state.enemyActionTimer[i] = timer - 1;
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
          (state.runnerLagShieldTicks[p] ?? 0) > 0 ||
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

      state.enemyState[i] = ENEMY_AI_CHASE;
      state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.wardenSlamCooldownTicks;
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
      state.enemyActionTimer[i] = timer;
    }
    if (timer === 0) {
      state.enemyState[i] = ENEMY_AI_TELEGRAPH;
      state.enemyActionTimer[i] = ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks;
    }
  }

  state.enemyPosX[i] = nx;
  state.enemyPosY[i] = ny;
}

function stepChaserEnemyAi(
  state: NullSwarmState,
  i: number,
  ex: number,
  ey: number,
  rx: number,
  ry: number,
  baseSpeed: number,
  def: EnemyArchetypeTuning,
): void {
  const sepScratch = state.sepForceScratch;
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
    state.resolvedStageLayout,
    (ex + (sepScratch[0] ?? 0)) | 0,
    (ey + (sepScratch[1] ?? 0)) | 0,
    def.collisionRadiusQ10,
    sepScratch,
    0,
  );
  state.enemyPosX[i] = sepScratch[0] ?? ex;
  state.enemyPosY[i] = sepScratch[1] ?? ey;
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

    if (kind === ENEMY_KIND_GLITCH_DASHER) {
      stepGlitchDasherAi(state, i, ex, ey, rx, ry, bestDSq, baseSpeed, slowed, def);
    } else if (kind === ENEMY_KIND_LEECH_DRONE) {
      stepLeechDroneAi(state, i, ex, ey, rx, ry, bestDSq, tier, baseSpeed, def);
    } else if (kind === ENEMY_KIND_KERNEL_WARDEN) {
      stepKernelWardenAi(state, i, ex, ey, rx, ry, tier, baseSpeed, def);
    } else {
      stepChaserEnemyAi(state, i, ex, ey, rx, ry, baseSpeed, def);
    }

    const nx = enemyPosX[i] ?? ex;
    const ny = enemyPosY[i] ?? ey;

    // Contact damage check against nearest runner
    const contactDist = RUNNER_TUNING.collisionRadiusQ10 + def.collisionRadiusQ10;
    const contactDistSq = contactDist * contactDist;
    const newDSq = distSq(rx - nx, ry - ny);
    if (
      newDSq <= contactDistSq &&
      (state.runnerInvulnTicks[targetP] ?? 0) === 0 &&
      (state.runnerRebootShieldTicks[targetP] ?? 0) === 0 &&
      (state.runnerLagShieldTicks[targetP] ?? 0) === 0 &&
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
