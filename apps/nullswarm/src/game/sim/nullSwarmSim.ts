import {
  FNV1A_OFFSET_BASIS,
  FX_STRIDE_I32,
  Q10_SCALE,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  absInt,
  clampInt,
  cosQ10,
  createStateDigest,
  fnv1aI32,
  fnv1aU16,
  fnv1aU32,
  fnv1aU8,
  lerpQ10,
  mulQ10,
  sinQ10,
} from '@terribleturtles/ironstep/sim';
import type {
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import {
  findActiveBossIndex,
  spawnEnemyAroundSquad,
  stepEnemies,
} from './enemies.ts';
import {
  compactDeadEnemies,
  spawnEnemyAt,
} from './entities.ts';
import {
  applyDraftChoice,
  computeRunnerSpeedQ10,
  stepPickups,
} from './progression.ts';
import {
  computeOrbitBladePos,
  getOrbitBladeCount,
  getOrbitBladeRadiusQ10,
  stepProjectiles,
  stepRunnerWeapons,
} from './weapons.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_MASK,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  CLIMAX_BOSS_SPAWN_TICKS,
  CMD_INPUT_DELTA,
  CMD_LAG_SHIELD,
  CORRIDOR_HALF_SPAN_TILES,
  DIAG_NORM_Q10,
  ENDLESS_BOSS_INTERVAL_TICKS,
  ENEMY_AI_TELEGRAPH,
  ENEMY_FLAG_ELITE,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_NULL_MITE,
  ENEMY_SPECIAL_TUNING,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_BOSS_SPAWN,
  FX_KIND_DASH,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  LAG_SHIELD_COOLDOWN_TICKS,
  LAG_SHIELD_DURATION_TICKS,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_ORBIT_BLADES,
  MAX_PLAYER_COUNT,
  MINI_BOSS_SPAWN_TICKS,
  ORBITING_BLADES_TUNING,
  PASSIVE_COUNT,
  RENDER_ENTITY_ENEMY,
  RENDER_ENTITY_ORBIT_BLADE,
  RENDER_ENTITY_PICKUP,
  RENDER_ENTITY_PROJECTILE,
  RENDER_ENTITY_RUNNER,
  RENDER_ENTITY_SLOT_SHIFT,
  RENDER_FLAG_DASHING,
  RENDER_FLAG_DEAD,
  RENDER_FLAG_ELITE,
  RENDER_FLAG_HIT_FLASH,
  RENDER_FLAG_INVULN,
  RENDER_FLAG_LAG_SHIELD,
  RENDER_FLAG_REBOOT_SHIELD,
  RENDER_FLAG_SLOWED,
  RENDER_FLAG_TELEGRAPH,
  RESTORE_ROLLING_INTERVAL_TICKS,
  RESTORE_TOTAL_SLOT_COUNT,
  RUNNER_TUNING,
  SIM_VERSION,
  SPAWN_TUNING,
  STAGE_LAYOUT_OPEN_FIELD,
  STARTER_RUN_TICKS,
  SURGE_INTERVAL_TICKS,
  WEAPON_COUNT,
  WEAPON_METADATA,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
  computeXpForNextLevel,
  validateNullSwarmConfig,
} from './config.ts';
import type {
  NullSwarmBossHud,
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmCrateRevealHud,
  NullSwarmHudTelemetry,
  NullSwarmRunnerHud,
  NullSwarmWorldDelta,
} from './config.ts';
import { buildDraftOfferHud } from './draft.ts';
import {
  deserializeNullSwarmState,
  deserializeNullSwarmStateInPlace,
  getMaxNullSwarmSnapshotByteLength,
  serializeNullSwarmState,
  serializeNullSwarmStateInto,
} from './snapshot.ts';
import { clampAndSlideStagePos } from './stage.ts';
import {
  applySystemRestore,
  captureRestorePoint,
  createNullSwarmState,
  getLatestRestoreTick,
  pushTickFx,
  rebuildEnemySpatialGrid,
  resetTickFx,
  selectBestRestoreSlot,
} from './state.ts';
import type { NullSwarmState } from './state.ts';

function computeRunnerSpawnOffsets(playerCount: number): readonly (readonly [number, number])[] {
  switch (playerCount) {
    case 1:
      return [[0, 0]];
    case 2:
      return [
        [-2, 0],
        [2, 0],
      ];
    case 3:
      return [
        [0, -2],
        [-2, 2],
        [2, 2],
      ];
    default:
      return [
        [-2, -2],
        [2, -2],
        [-2, 2],
        [2, 2],
      ];
  }
}

function packHpWord(hp: number, maxHp: number): number {
  if (maxHp <= 0) return 0;
  if (maxHp <= 0xffff) {
    const h = clampInt(hp, 0, 0xffff);
    const m = clampInt(maxHp, 1, 0xffff);
    return (h & 0xffff) | ((m & 0xffff) << 16);
  }
  const scaledHp = clampInt(Math.trunc((hp * 1000) / maxHp), 0, 1000);
  return (scaledHp & 0xffff) | (1000 << 16);
}

function isVictoryStatus(state: NullSwarmState): boolean {
  return state.matchStatus === MATCH_STATUS_VICTORY;
}

function computeSquadCentroid(
  state: NullSwarmState,
  out: Int32Array,
): boolean {
  const pCount = state.config.playerCount;
  let sumX = 0;
  let sumY = 0;
  let alive = 0;
  for (let p = 0; p < pCount; p++) {
    if ((state.runnerHp[p] ?? 0) > 0) {
      sumX += state.runnerPosX[p] ?? 0;
      sumY += state.runnerPosY[p] ?? 0;
      alive++;
    }
  }
  if (alive === 0) {
    out[0] = 0;
    out[1] = 0;
    return false;
  }
  out[0] = Math.trunc(sumX / alive) | 0;
  out[1] = Math.trunc(sumY / alive) | 0;
  return true;
}

function hashPlayers(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  const pCount = state.config.playerCount;
  h = fnv1aI32(h, pCount);
  for (let p = 0; p < pCount; p++) {
    h = fnv1aI32(h, state.runnerPrevX[p] ?? 0);
    h = fnv1aI32(h, state.runnerPrevY[p] ?? 0);
    h = fnv1aI32(h, state.runnerPosX[p] ?? 0);
    h = fnv1aI32(h, state.runnerPosY[p] ?? 0);
    h = fnv1aI32(h, state.runnerVelX[p] ?? 0);
    h = fnv1aI32(h, state.runnerVelY[p] ?? 0);
    h = fnv1aI32(h, state.runnerFacingX[p] ?? Q10_SCALE);
    h = fnv1aI32(h, state.runnerFacingY[p] ?? 0);
    h = fnv1aI32(h, state.runnerHp[p] ?? 0);
    h = fnv1aI32(h, state.runnerMaxHp[p] ?? 0);
    h = fnv1aU8(h, state.runnerHeldInput[p] ?? 0);
    h = fnv1aU16(h, state.runnerDashTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerDashCooldown[p] ?? 0);
    h = fnv1aU16(h, state.runnerInvulnTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerRebootShieldTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerLagShieldTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerLagShieldCooldown[p] ?? 0);
    h = fnv1aU8(h, state.runnerBladeAngle[p] ?? 0);
    h = fnv1aU16(h, state.runnerUpgradeLevel[p] ?? 0);
    h = fnv1aU16(h, state.runnerDraftCursor[p] ?? 0);
    h = fnv1aU16(h, state.runnerPendingDrafts[p] ?? 0);
    h = fnv1aU8(h, state.runnerWeaponEvolved[p] ?? 0);

    const wBase = p * WEAPON_COUNT;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      h = fnv1aU8(h, state.runnerWeaponLevels[wBase + w] ?? 0);
      h = fnv1aU16(h, state.runnerWeaponOverclock[wBase + w] ?? 0);
      h = fnv1aU16(h, state.runnerWeaponCooldowns[wBase + w] ?? 0);
    }

    const pBase = p * PASSIVE_COUNT;
    for (let k = 0; k < PASSIVE_COUNT; k++) {
      h = fnv1aU16(h, state.runnerPassiveLevels[pBase + k] ?? 0);
    }
  }
  return h;
}

function hashEnemies(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  h = fnv1aI32(h, state.enemyCount);
  h = fnv1aU16(h, state.freeHandleTop);
  for (let i = 0; i < state.enemyCount; i++) {
    h = fnv1aI32(h, state.enemyPosX[i] ?? 0);
    h = fnv1aI32(h, state.enemyPosY[i] ?? 0);
    h = fnv1aI32(h, state.enemyHp[i] ?? 0);
    h = fnv1aU8(h, state.enemyKind[i] ?? 0);
    h = fnv1aU16(h, state.enemyTier[i] ?? 0);
    h = fnv1aU16(h, state.enemySlowTicks[i] ?? 0);
    h = fnv1aU16(h, state.enemyActionTimer[i] ?? 0);
    h = fnv1aU8(h, state.enemyState[i] ?? 0);
    h = fnv1aI32(h, state.enemyLungeVx[i] ?? 0);
    h = fnv1aI32(h, state.enemyLungeVy[i] ?? 0);
    h = fnv1aU8(h, state.enemyBladeCooldown[i] ?? 0);
    h = fnv1aU8(h, state.enemyHitFlashTicks[i] ?? 0);
    h = fnv1aU8(h, state.enemyFlags[i] ?? 0);
    const hSlot = state.enemyHandleSlot[i] ?? 0;
    h = fnv1aU16(h, hSlot);
    h = fnv1aU16(h, state.enemyActiveGen[hSlot] ?? 0);
  }
  return h;
}

function hashProjectilesAndPickups(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  h = fnv1aI32(h, state.projectileCount);
  for (let i = 0; i < state.projectileCount; i++) {
    h = fnv1aI32(h, state.projPosX[i] ?? 0);
    h = fnv1aI32(h, state.projPosY[i] ?? 0);
    h = fnv1aI32(h, state.projVelX[i] ?? 0);
    h = fnv1aI32(h, state.projVelY[i] ?? 0);
    h = fnv1aI32(h, state.projDamage[i] ?? 0);
    h = fnv1aU16(h, state.projTtl[i] ?? 0);
    h = fnv1aU8(h, state.projOwner[i] ?? 0);
    h = fnv1aU8(h, state.projKind[i] ?? 0);
    h = fnv1aU32(h, state.projTargetHandle[i] ?? 0);
    h = fnv1aU16(h, state.projRadiusQ10[i] ?? 0);
    h = fnv1aU16(h, state.projFuseTicks[i] ?? 0);
  }
  h = fnv1aI32(h, state.pickupCount);
  for (let i = 0; i < state.pickupCount; i++) {
    h = fnv1aI32(h, state.pickupPosX[i] ?? 0);
    h = fnv1aI32(h, state.pickupPosY[i] ?? 0);
    h = fnv1aU8(h, state.pickupKind[i] ?? 0);
    h = fnv1aI32(h, state.pickupValue[i] ?? 0);
    h = fnv1aU16(h, state.pickupTtl[i] ?? 0);
    h = fnv1aU8(h, state.pickupPullTicks[i] ?? 0);
  }
  return h;
}

function hashRestoreRing(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  const ring = state.restoreRing;
  h = fnv1aU8(h, ring.rollingWriteCursor);
  const pCount = state.config.playerCount;
  for (let s = 0; s < RESTORE_TOTAL_SLOT_COUNT; s++) {
    const slot = ring.slots[s];
    if (slot === undefined || !slot.valid) {
      h = fnv1aU8(h, 0);
      continue;
    }
    h = fnv1aU8(h, 1);
    h = fnv1aU32(h, slot.capturedTick);
    h = fnv1aI32(h, slot.waveClockTicks);
    h = fnv1aI32(h, slot.surgeWave);
    h = fnv1aI32(h, slot.nextSpawnTick);
    h = fnv1aI32(h, slot.nextBossClockTicks);
    h = fnv1aU8(h, slot.miniBossSpawned ? 1 : 0);
    h = fnv1aU8(h, slot.climaxBossSpawned ? 1 : 0);
    h = fnv1aI32(h, slot.enemyCount);
    h = fnv1aI32(h, slot.anchorX);
    h = fnv1aI32(h, slot.anchorY);
    h = fnv1aU32(h, slot.prngState[0] ?? 0);
    h = fnv1aU32(h, slot.prngState[1] ?? 0);
    h = fnv1aU32(h, slot.prngState[2] ?? 0);
    h = fnv1aU32(h, slot.prngState[3] ?? 0);
    for (let p = 0; p < pCount; p++) {
      h = fnv1aI32(h, slot.runnerPosX[p] ?? 0);
      h = fnv1aI32(h, slot.runnerPosY[p] ?? 0);
      h = fnv1aI32(h, slot.runnerHp[p] ?? 0);
      h = fnv1aU16(h, slot.runnerDashCooldown[p] ?? 0);
    }
    for (let i = 0; i < slot.enemyCount; i++) {
      h = fnv1aI32(h, slot.enemyRelX[i] ?? 0);
      h = fnv1aI32(h, slot.enemyRelY[i] ?? 0);
      h = fnv1aI32(h, slot.enemyHp[i] ?? 0);
      h = fnv1aU8(h, slot.enemyKind[i] ?? 0);
      h = fnv1aU16(h, slot.enemyTier[i] ?? 0);
    }
  }
  return h;
}

function hashMeta(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  const cfg = state.config;
  h = fnv1aI32(h, cfg.tickHz);
  h = fnv1aI32(h, cfg.width);
  h = fnv1aI32(h, cfg.height);
  h = fnv1aI32(h, cfg.maxEnemies);
  h = fnv1aI32(h, cfg.maxProjectiles);
  h = fnv1aI32(h, cfg.maxPickups);
  h = fnv1aI32(h, cfg.playerCount);
  h = fnv1aI32(h, cfg.startingHp);
  h = fnv1aI32(h, cfg.startingRebootCharges);
  h = fnv1aU32(h, cfg.rulesFlags);
  h = fnv1aI32(h, cfg.stageLayout);
  h = fnv1aI32(h, state.resolvedStageLayout);
  h = fnv1aU32(h, state.seed);
  h = fnv1aU32(h, state.tick);
  h = fnv1aI32(h, state.waveClockTicks);
  h = fnv1aI32(h, state.surgeWave);
  h = fnv1aI32(h, state.nextSpawnTick);
  h = fnv1aI32(h, state.nextBossClockTicks);
  h = fnv1aU8(h, state.miniBossSpawned ? 1 : 0);
  h = fnv1aU8(h, state.climaxBossSpawned ? 1 : 0);
  h = fnv1aU8(h, state.climaxBossDefeated ? 1 : 0);
  h = fnv1aI32(h, state.bossDefeatedCount);
  h = fnv1aU8(h, state.matchStatus);
  h = fnv1aU8(h, state.endlessMode ? 1 : 0);
  h = fnv1aI32(h, state.lastCrateRevealTick);
  h = fnv1aU8(h, state.lastCrateRevealSlot);
  h = fnv1aI32(h, state.lastCrateRevealEvolvedWeapon);
  h = fnv1aI32(h, state.lastCrateRevealUpgradedCard);
  h = fnv1aI32(h, state.teamXp);
  h = fnv1aI32(h, state.teamLevel);
  h = fnv1aI32(h, state.rebootCharges);
  h = fnv1aI32(h, state.totalKills);
  h = fnv1aI32(h, state.totalReboots);
  h = fnv1aI32(h, state.lastRebootTick);
  h = fnv1aU16(h, state.draftHistoryCount);
  for (let i = 0; i < state.draftHistoryCount; i++) {
    h = fnv1aU8(h, state.draftHistory[i] ?? 0);
  }
  h = fnv1aU32(h, state.prng.hash());
  return h;
}

export class NullSwarmSim
  implements
    SimModule<
      NullSwarmConfig,
      NullSwarmCommand,
      NullSwarmWorldDelta,
      NullSwarmHudTelemetry
    >
{
  public readonly simVersion = SIM_VERSION;
  private state: NullSwarmState | null = null;

  public init(seed: number, config: NullSwarmConfig): void {
    validateNullSwarmConfig(config);
    const state = createNullSwarmState(seed >>> 0, config);

    const offsets = computeRunnerSpawnOffsets(config.playerCount);

    for (let p = 0; p < config.playerCount; p++) {
      const off = offsets[p] ?? [0, 0];
      const rx = (off[0] * Q10_SCALE) | 0;
      const ry = (off[1] * Q10_SCALE) | 0;
      state.runnerPrevX[p] = rx;
      state.runnerPrevY[p] = ry;
      state.runnerPosX[p] = rx;
      state.runnerPosY[p] = ry;
      state.runnerVelX[p] = 0;
      state.runnerVelY[p] = 0;
      state.runnerFacingX[p] = Q10_SCALE;
      state.runnerFacingY[p] = 0;
      state.runnerHp[p] = config.startingHp;
      state.runnerMaxHp[p] = config.startingHp;
      state.runnerHeldInput[p] = 0;
      state.runnerDashTicks[p] = 0;
      state.runnerDashCooldown[p] = 0;
      state.runnerInvulnTicks[p] = 0;
      state.runnerRebootShieldTicks[p] = 0;
      state.runnerLagShieldTicks[p] = 0;
      state.runnerLagShieldCooldown[p] = 0;
      state.runnerWeaponCooldown[p] = 0;
      state.runnerBladeAngle[p] = 0;
      state.runnerUpgradeLevel[p] = 0;
      state.runnerDraftCursor[p] = 1;
      state.runnerPendingDrafts[p] = 0;

      // Every runner starts with Level 1 Pulse Shard cyber weapon
      const wBase = p * WEAPON_COUNT;
      state.runnerWeaponLevels[wBase + WEAPON_PULSE_SHARD] = 1;
    }

    // Seed tick-0 initial restore point so Smart System Rollback always has a clean floor
    captureRestorePoint(state, false);
    rebuildEnemySpatialGrid(state);
    this.state = state;
  }

  public getState(): NullSwarmState {
    if (this.state === null) {
      throw new Error('NullSwarmSim has not been initialized');
    }
    return this.state;
  }

  public getTick(): number {
    return this.getState().tick;
  }

  public setBranchId(branchId: number): void {
    this.getState().branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly NullSwarmCommand[]): void {
    const state = this.getState();
    const expectedTick = (state.tick + 1) >>> 0;
    if ((tick >>> 0) !== expectedTick) {
      throw new RangeError(
        `NullSwarmSim.step out-of-order tick: got ${tick}, expected ${expectedTick}`,
      );
    }

    state.tick = expectedTick;
    resetTickFx(state);

    const pCount = state.config.playerCount;
    let rebootTriggeredThisTick = false;

    // 1. Apply 1-byte input-delta & deterministic Lag-Shield commands (ordered canonically by caller / Timeline)
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const slotIdx = (cmd.playerId | 0) - 1;
      if (slotIdx < 0 || slotIdx >= pCount) continue;

      if (cmd.kind === CMD_LAG_SHIELD) {
        if (cmd.active) {
          if (
            state.matchStatus === MATCH_STATUS_ACTIVE &&
            (state.runnerHp[slotIdx] ?? 0) > 0 &&
            (state.runnerLagShieldCooldown[slotIdx] ?? 0) === 0
          ) {
            state.runnerLagShieldTicks[slotIdx] = LAG_SHIELD_DURATION_TICKS;
            state.runnerLagShieldCooldown[slotIdx] = LAG_SHIELD_COOLDOWN_TICKS;
            state.runnerHeldInput[slotIdx] = 0;
            state.runnerDashTicks[slotIdx] = 0;
            state.runnerVelX[slotIdx] = 0;
            state.runnerVelY[slotIdx] = 0;
          }
        } else {
          state.runnerLagShieldTicks[slotIdx] = 0;
        }
        continue;
      }

      if (cmd.kind !== CMD_INPUT_DELTA) {
        continue;
      }

      const byte = cmd.inputByte & 0xff;
      if (byte !== 0 && (state.runnerLagShieldTicks[slotIdx] ?? 0) > 0) {
        state.runnerLagShieldTicks[slotIdx] = 0;
      }
      state.runnerHeldInput[slotIdx] = byte & INPUT_MOVE_MASK;

      // Draft card selection (bits 5..6: 1..3) resolved via isolated deriveSeed substream
      const draftPick = (byte & ACTION_DRAFT_MASK) >> ACTION_DRAFT_SHIFT;
      if (draftPick >= 1 && draftPick <= 3) {
        applyDraftChoice(state, slotIdx, draftPick);
      }

      // System Reboot / Endless Continue edge (bit 7)
      if ((byte & ACTION_SYSTEM_REBOOT) !== 0 && !rebootTriggeredThisTick) {
        if (state.matchStatus === MATCH_STATUS_VICTORY && !state.endlessMode) {
          state.endlessMode = true;
          state.matchStatus = MATCH_STATUS_ACTIVE;
          state.nextBossClockTicks =
            (state.waveClockTicks + ENDLESS_BOSS_INTERVAL_TICKS) | 0;
          state.worldVersion = (state.worldVersion + 1) | 0;
          rebootTriggeredThisTick = true;
        } else if (
          state.rebootCharges > 0 &&
          (state.matchStatus === MATCH_STATUS_ACTIVE ||
            state.matchStatus === MATCH_STATUS_DEFEAT)
        ) {
          const restoreSlot = selectBestRestoreSlot(state);
          if (restoreSlot !== null) {
            applySystemRestore(state, restoreSlot);
            rebootTriggeredThisTick = true;
          }
        }
      }

      // Cyber Dash edge (bit 4)
      if (
        (byte & ACTION_DASH) !== 0 &&
        state.matchStatus === MATCH_STATUS_ACTIVE &&
        (state.runnerHp[slotIdx] ?? 0) > 0 &&
        (state.runnerDashCooldown[slotIdx] ?? 0) === 0
      ) {
        state.runnerDashTicks[slotIdx] = RUNNER_TUNING.dashDurationTicks;
        state.runnerDashCooldown[slotIdx] = RUNNER_TUNING.dashCooldownTicks;
        pushTickFx(
          state,
          FX_KIND_DASH,
          state.runnerPosX[slotIdx] ?? 0,
          state.runnerPosY[slotIdx] ?? 0,
          0,
          0,
          slotIdx + 1,
        );
      }
    }

    if (state.matchStatus !== MATCH_STATUS_ACTIVE) {
      return;
    }

    // 2. Step runners (snappy micro-accel movement, facing, dash along facing, wall/pillar slide)
    const layout = state.resolvedStageLayout;
    for (let p = 0; p < pCount; p++) {
      const rx = state.runnerPosX[p] ?? 0;
      const ry = state.runnerPosY[p] ?? 0;
      state.runnerPrevX[p] = rx;
      state.runnerPrevY[p] = ry;

      if ((state.runnerDashCooldown[p] ?? 0) > 0) {
        state.runnerDashCooldown[p] = (state.runnerDashCooldown[p] ?? 1) - 1;
      }
      if ((state.runnerInvulnTicks[p] ?? 0) > 0) {
        state.runnerInvulnTicks[p] = (state.runnerInvulnTicks[p] ?? 1) - 1;
      }
      if ((state.runnerRebootShieldTicks[p] ?? 0) > 0) {
        state.runnerRebootShieldTicks[p] =
          (state.runnerRebootShieldTicks[p] ?? 1) - 1;
      }
      if ((state.runnerLagShieldTicks[p] ?? 0) > 0) {
        state.runnerLagShieldTicks[p] =
          (state.runnerLagShieldTicks[p] ?? 1) - 1;
      }
      if ((state.runnerLagShieldCooldown[p] ?? 0) > 0) {
        state.runnerLagShieldCooldown[p] =
          (state.runnerLagShieldCooldown[p] ?? 1) - 1;
      }

      const wBase = p * WEAPON_COUNT;
      for (let w = 0; w < WEAPON_COUNT; w++) {
        const cd = state.runnerWeaponCooldowns[wBase + w] ?? 0;
        if (cd > 0) {
          state.runnerWeaponCooldowns[wBase + w] = cd - 1;
        }
      }
      state.runnerWeaponCooldown[p] =
        state.runnerWeaponCooldowns[wBase + WEAPON_PULSE_SHARD] ?? 0;

      if ((state.runnerHp[p] ?? 0) <= 0 || (state.runnerLagShieldTicks[p] ?? 0) > 0) {
        state.runnerDashTicks[p] = 0;
        state.runnerVelX[p] = 0;
        state.runnerVelY[p] = 0;
        continue;
      }

      const held = state.runnerHeldInput[p] ?? 0;
      let dx = 0;
      let dy = 0;
      if ((held & INPUT_LEFT) !== 0) dx -= 1;
      if ((held & INPUT_RIGHT) !== 0) dx += 1;
      if ((held & INPUT_UP) !== 0) dy -= 1;
      if ((held & INPUT_DOWN) !== 0) dy += 1;

      if (dx !== 0 || dy !== 0) {
        const norm = dx !== 0 && dy !== 0 ? DIAG_NORM_Q10 : Q10_SCALE;
        state.runnerFacingX[p] = (dx * norm) | 0;
        state.runnerFacingY[p] = (dy * norm) | 0;
      }

      const dashing = (state.runnerDashTicks[p] ?? 0) > 0;
      if (dashing) {
        state.runnerDashTicks[p] = (state.runnerDashTicks[p] ?? 1) - 1;
      }

      let vx = state.runnerVelX[p] ?? 0;
      let vy = state.runnerVelY[p] ?? 0;

      if (dashing) {
        const dashSpeed = computeRunnerSpeedQ10(state, p, true);
        const dirX =
          dx !== 0 || dy !== 0
            ? (dx * (dx !== 0 && dy !== 0 ? DIAG_NORM_Q10 : Q10_SCALE)) | 0
            : (state.runnerFacingX[p] ?? Q10_SCALE);
        const dirY =
          dx !== 0 || dy !== 0
            ? (dy * (dx !== 0 && dy !== 0 ? DIAG_NORM_Q10 : Q10_SCALE)) | 0
            : (state.runnerFacingY[p] ?? 0);
        vx = mulQ10(dirX, dashSpeed);
        vy = mulQ10(dirY, dashSpeed);
      } else if (dx !== 0 || dy !== 0) {
        const speed = computeRunnerSpeedQ10(state, p, false);
        const norm = dx !== 0 && dy !== 0 ? DIAG_NORM_Q10 : Q10_SCALE;
        const targetVx = mulQ10(dx * norm, speed);
        const targetVy = mulQ10(dy * norm, speed);
        vx = lerpQ10(vx, targetVx, RUNNER_TUNING.accelLerpQ10);
        vy = lerpQ10(vy, targetVy, RUNNER_TUNING.accelLerpQ10);
      } else {
        vx = lerpQ10(vx, 0, RUNNER_TUNING.decelLerpQ10);
        vy = lerpQ10(vy, 0, RUNNER_TUNING.decelLerpQ10);
        if (absInt(vx) <= RUNNER_TUNING.velSnapStopQ10) vx = 0;
        if (absInt(vy) <= RUNNER_TUNING.velSnapStopQ10) vy = 0;
      }

      state.runnerVelX[p] = vx;
      state.runnerVelY[p] = vy;

      if (vx !== 0 || vy !== 0) {
        clampAndSlideStagePos(
          state.seed,
          layout,
          (rx + vx) | 0,
          (ry + vy) | 0,
          RUNNER_TUNING.collisionRadiusQ10,
          state.sepForceScratch,
          0,
        );
        state.runnerPosX[p] = state.sepForceScratch[0] ?? rx;
        state.runnerPosY[p] = state.sepForceScratch[1] ?? ry;
      }
    }

    // 3. Advance wave clock, pre-surge / pre-boss pin, enemy spawning & Kernel Warden boss spawns
    state.waveClockTicks = (state.waveClockTicks + 1) | 0;
    const nextSurgeWave = Math.trunc(state.waveClockTicks / SURGE_INTERVAL_TICKS);
    const hasAlive = computeSquadCentroid(state, state.sepForceScratch);
    const centroidX = state.sepForceScratch[0] ?? 0;
    const centroidY = state.sepForceScratch[1] ?? 0;

    if (nextSurgeWave > state.surgeWave) {
      // Pin a clean pre-surge System Restore Point BEFORE spawning the surge wave
      captureRestorePoint(state, true);
      state.surgeWave = nextSurgeWave;
      const burstCount = Math.min(
        SPAWN_TUNING.surgeBurstCap,
        SPAWN_TUNING.surgeBurstBaseCount +
          state.surgeWave * SPAWN_TUNING.surgeBurstPerWave,
      );
      for (let k = 0; k < burstCount; k++) {
        if (spawnEnemyAroundSquad(state, centroidX, centroidY, state.surgeWave) === -1) {
          break;
        }
      }

      // Periodic roving Elite on Surge 3 (1:30) and Surge 7 (3:30) dropping Supply Crates
      if (hasAlive && (state.surgeWave === 3 || state.surgeWave === 7)) {
        spawnEnemyAroundSquad(
          state,
          centroidX,
          centroidY,
          state.surgeWave,
          ENEMY_KIND_FIREWALL_HULK,
          true,
          350,
        );
      }

      // Open Field Encirclement Swarm Ring on even surges >= 2 (classic VS circle cage!)
      if (
        hasAlive &&
        state.resolvedStageLayout === STAGE_LAYOUT_OPEN_FIELD &&
        state.surgeWave >= 2 &&
        state.surgeWave % 2 === 0
      ) {
        const ringCount = Math.min(24, 14 + state.surgeWave);
        const ringRadius = SPAWN_TUNING.spawnOffscreenHalfW_Q10;
        for (let r = 0; r < ringCount; r++) {
          const angle = Math.trunc((r * 256) / ringCount) & 255;
          const rx = (centroidX + mulQ10(cosQ10(angle), ringRadius)) | 0;
          const ry = (centroidY + mulQ10(sinQ10(angle), ringRadius)) | 0;
          if (spawnEnemyAt(state, rx, ry, ENEMY_KIND_NULL_MITE, state.surgeWave) === -1) {
            break;
          }
        }
      }
    }

    // 2:30 Mid-run Mini-Boss (Elite Firewall Hulk dropping a Supply Crate for Weapon Evolution)
    if (
      hasAlive &&
      !state.endlessMode &&
      !state.miniBossSpawned &&
      state.waveClockTicks >= MINI_BOSS_SPAWN_TICKS &&
      state.waveClockTicks < CLIMAX_BOSS_SPAWN_TICKS
    ) {
      captureRestorePoint(state, true);
      state.miniBossSpawned = true;
      const miniIdx = spawnEnemyAroundSquad(
        state,
        centroidX,
        centroidY,
        state.surgeWave,
        ENEMY_KIND_FIREWALL_HULK,
        true,
        600,
      );
      if (miniIdx !== -1) {
        pushTickFx(
          state,
          FX_KIND_BOSS_SPAWN,
          state.enemyPosX[miniIdx] ?? centroidX,
          state.enemyPosY[miniIdx] ?? centroidY,
          0,
          0,
          state.surgeWave,
        );
      }
    }

    // Climax Kernel Warden boss at 4:30 (8,100 ticks) in starter mode
    if (
      hasAlive &&
      !state.endlessMode &&
      !state.climaxBossSpawned &&
      state.waveClockTicks >= CLIMAX_BOSS_SPAWN_TICKS &&
      state.waveClockTicks < STARTER_RUN_TICKS
    ) {
      captureRestorePoint(state, true);
      state.climaxBossSpawned = true;
      state.nextBossClockTicks =
        (CLIMAX_BOSS_SPAWN_TICKS + ENDLESS_BOSS_INTERVAL_TICKS) | 0;
      const bossIdx = spawnEnemyAroundSquad(
        state,
        centroidX,
        centroidY,
        state.surgeWave,
        ENEMY_KIND_KERNEL_WARDEN,
      );
      if (bossIdx !== -1) {
        pushTickFx(
          state,
          FX_KIND_BOSS_SPAWN,
          state.enemyPosX[bossIdx] ?? centroidX,
          state.enemyPosY[bossIdx] ?? centroidY,
          0,
          0,
          state.surgeWave,
        );
      }
    } else if (
      hasAlive &&
      state.endlessMode &&
      state.waveClockTicks >= state.nextBossClockTicks
    ) {
      // Repeating Int32-safe Endless Kernel Wardens
      captureRestorePoint(state, true);
      state.nextBossClockTicks =
        (state.waveClockTicks + ENDLESS_BOSS_INTERVAL_TICKS) | 0;
      const bossIdx = spawnEnemyAroundSquad(
        state,
        centroidX,
        centroidY,
        state.surgeWave,
        ENEMY_KIND_KERNEL_WARDEN,
      );
      if (bossIdx !== -1) {
        pushTickFx(
          state,
          FX_KIND_BOSS_SPAWN,
          state.enemyPosX[bossIdx] ?? centroidX,
          state.enemyPosY[bossIdx] ?? centroidY,
          0,
          0,
          state.surgeWave,
        );
      }
    }

    if (hasAlive && state.waveClockTicks >= state.nextSpawnTick) {
      const interval = Math.max(
        SPAWN_TUNING.minSpawnIntervalTicks,
        SPAWN_TUNING.initialSpawnIntervalTicks - state.surgeWave * 2,
      );
      const batch = Math.min(
        SPAWN_TUNING.maxSpawnsPerCycle,
        SPAWN_TUNING.baseSpawnsPerCycle + Math.trunc(state.surgeWave / 2),
      );
      for (let k = 0; k < batch; k++) {
        if (spawnEnemyAroundSquad(state, centroidX, centroidY, state.surgeWave) === -1) {
          break;
        }
      }
      state.nextSpawnTick = (state.waveClockTicks + interval) | 0;
    }

    // 4. Rebuild enemy SpatialGrid for targeting, weapons, projectiles, and separation
    rebuildEnemySpatialGrid(state);

    // 5. Step all 6 cyber weapons across alive runners
    const weaponKilled = stepRunnerWeapons(state);

    // 6. Step projectiles (Pulse Shard, Logic Bomb, Nano Seeker, Enemy Bolt)
    const projKilled = stepProjectiles(state);

    // Compact all enemies slain this tick in one pass and rebuild SpatialGrid once before enemy AI
    if (weaponKilled || projKilled) {
      compactDeadEnemies(state);
      rebuildEnemySpatialGrid(state);
    }

    // 7. Step enemy AI (4 archetypes + Kernel Warden boss) & contact damage
    stepEnemies(state);

    // 8. Step Q10 magnet data-shard & boss pickups
    stepPickups(state);

    // 9. Evaluate defeat / victory status (boss kill may have already triggered VICTORY)
    let aliveRunners = 0;
    let totalHp = 0;
    let totalMaxHp = 0;
    for (let p = 0; p < pCount; p++) {
      const hp = state.runnerHp[p] ?? 0;
      totalHp += hp;
      totalMaxHp += state.runnerMaxHp[p] ?? state.config.startingHp;
      if (hp > 0) aliveRunners++;
    }

    if (aliveRunners === 0) {
      // Auto-trigger Squad-Wide System Reboot as a Chrono Second Wind when charges remain
      if (state.rebootCharges > 0 && !rebootTriggeredThisTick) {
        const restoreSlot = selectBestRestoreSlot(state);
        if (restoreSlot !== null) {
          applySystemRestore(state, restoreSlot);
          return;
        }
      }
      state.matchStatus = MATCH_STATUS_DEFEAT;
      state.worldVersion = (state.worldVersion + 1) | 0;
      return;
    }

    if (isVictoryStatus(state)) {
      return;
    }

    if (!state.endlessMode && state.waveClockTicks >= STARTER_RUN_TICKS) {
      state.matchStatus = MATCH_STATUS_VICTORY;
      state.worldVersion = (state.worldVersion + 1) | 0;
      return;
    }

    // 10. Periodic 4-second rolling SystemRestoreRing checkpoint (only while squad is healthy >= 25% HP)
    if (
      !rebootTriggeredThisTick &&
      state.tick % RESTORE_ROLLING_INTERVAL_TICKS === 0 &&
      totalHp * 4 >= totalMaxHp
    ) {
      captureRestorePoint(state, false);
    }
  }

  public hash(): StateDigest {
    const state = this.getState();
    return createStateDigest(
      hashPlayers(state),
      hashEnemies(state),
      hashProjectilesAndPickups(state),
      hashRestoreRing(state),
      hashMeta(state),
    );
  }

  public getMaxSnapshotByteLength(): number {
    return getMaxNullSwarmSnapshotByteLength(this.getState().config);
  }

  public serialize(): Uint8Array {
    return serializeNullSwarmState(this.getState());
  }

  public serializeInto(dest: Uint8Array): number {
    return serializeNullSwarmStateInto(this.getState(), dest);
  }

  public deserialize(bytes: Uint8Array): void {
    this.state = deserializeNullSwarmState(bytes);
  }

  public deserializeInPlace(src: Uint8Array): void {
    this.state = deserializeNullSwarmStateInPlace(this.state, src);
  }

  public getRenderBufferByteLength(): number {
    const state = this.getState();
    const maxEntities =
      MAX_PLAYER_COUNT +
      state.config.maxEnemies +
      state.config.maxProjectiles +
      state.config.maxPickups +
      MAX_PLAYER_COUNT * MAX_ORBIT_BLADES;
    return maxEntities * UNIT_STRIDE_BYTES;
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<NullSwarmWorldDelta, NullSwarmHudTelemetry> {
    const state = this.getState();
    const requiredBytes = this.getRenderBufferByteLength();
    if (unitBuf.byteLength < requiredBytes) {
      throw new RangeError(
        `Render unitBuf too small: ${unitBuf.byteLength} < ${requiredBytes}`,
      );
    }

    const out = new Int32Array(unitBuf);
    let written = 0;

    // 1. Pack runners first
    const pCount = state.config.playerCount;
    for (let p = 0; p < pCount; p++) {
      const base = written * UNIT_STRIDE_I32;
      const hp = state.runnerHp[p] ?? 0;
      const maxHp = state.runnerMaxHp[p] ?? state.config.startingHp;
      let flags =
        RENDER_ENTITY_RUNNER | ((p + 1) << RENDER_ENTITY_SLOT_SHIFT);
      if ((state.runnerDashTicks[p] ?? 0) > 0) flags |= RENDER_FLAG_DASHING;
      if ((state.runnerRebootShieldTicks[p] ?? 0) > 0)
        flags |= RENDER_FLAG_REBOOT_SHIELD;
      if ((state.runnerLagShieldTicks[p] ?? 0) > 0)
        flags |= RENDER_FLAG_LAG_SHIELD;
      if ((state.runnerInvulnTicks[p] ?? 0) > 0) flags |= RENDER_FLAG_INVULN;
      if (hp <= 0) flags |= RENDER_FLAG_DEAD;

      out[base] = state.runnerPrevX[p] ?? 0;
      out[base + 1] = state.runnerPrevY[p] ?? 0;
      out[base + 2] = state.runnerPosX[p] ?? 0;
      out[base + 3] = state.runnerPosY[p] ?? 0;
      out[base + 4] = flags;
      out[base + 5] = packHpWord(hp, maxHp);
      written++;
    }

    // 2. Pack enemies (kind in bits 4..7, slow/telegraph flags in bits 12..13)
    for (let i = 0; i < state.enemyCount; i++) {
      const base = written * UNIT_STRIDE_I32;
      const kind = state.enemyKind[i] ?? ENEMY_KIND_NULL_MITE;
      let flags = RENDER_ENTITY_ENEMY | ((kind & 0x0f) << RENDER_ENTITY_SLOT_SHIFT);
      if ((state.enemySlowTicks[i] ?? 0) > 0) flags |= RENDER_FLAG_SLOWED;
      if ((state.enemyState[i] ?? 0) === ENEMY_AI_TELEGRAPH) {
        flags |= RENDER_FLAG_TELEGRAPH;
      }
      if ((state.enemyHitFlashTicks[i] ?? 0) > 0) flags |= RENDER_FLAG_HIT_FLASH;
      if (((state.enemyFlags[i] ?? 0) & ENEMY_FLAG_ELITE) !== 0) {
        flags |= RENDER_FLAG_ELITE;
      }
      out[base] = state.enemyPrevX[i] ?? 0;
      out[base + 1] = state.enemyPrevY[i] ?? 0;
      out[base + 2] = state.enemyPosX[i] ?? 0;
      out[base + 3] = state.enemyPosY[i] ?? 0;
      out[base + 4] = flags;
      out[base + 5] = packHpWord(
        state.enemyHp[i] ?? 0,
        state.enemyMaxHp[i] ?? 1,
      );
      written++;
    }

    // 3. Pack projectiles (projKind in bits 4..7)
    for (let i = 0; i < state.projectileCount; i++) {
      const base = written * UNIT_STRIDE_I32;
      const kind = state.projKind[i] ?? 0;
      out[base] = state.projPrevX[i] ?? 0;
      out[base + 1] = state.projPrevY[i] ?? 0;
      out[base + 2] = state.projPosX[i] ?? 0;
      out[base + 3] = state.projPosY[i] ?? 0;
      out[base + 4] =
        RENDER_ENTITY_PROJECTILE | ((kind & 0x0f) << RENDER_ENTITY_SLOT_SHIFT);
      out[base + 5] = state.projTtl[i] ?? 1;
      written++;
    }

    // 4. Pack pickups (pickupKind in bits 4..7)
    for (let i = 0; i < state.pickupCount; i++) {
      const base = written * UNIT_STRIDE_I32;
      const kind = state.pickupKind[i] ?? 0;
      out[base] = state.pickupPrevX[i] ?? 0;
      out[base + 1] = state.pickupPrevY[i] ?? 0;
      out[base + 2] = state.pickupPosX[i] ?? 0;
      out[base + 3] = state.pickupPosY[i] ?? 0;
      out[base + 4] =
        RENDER_ENTITY_PICKUP | ((kind & 0x0f) << RENDER_ENTITY_SLOT_SHIFT);
      out[base + 5] = state.pickupValue[i] ?? 1;
      written++;
    }

    // 5. Pack active Orbiting Blades for alive runners
    for (let p = 0; p < pCount; p++) {
      if ((state.runnerHp[p] ?? 0) <= 0) continue;
      const wBase = p * WEAPON_COUNT;
      const bladeLvl = state.runnerWeaponLevels[wBase + WEAPON_ORBITING_BLADES] ?? 0;
      if (bladeLvl <= 0) continue;
      const oc = state.runnerWeaponOverclock[wBase + WEAPON_ORBITING_BLADES] ?? 0;
      const bladeEvo = ((state.runnerWeaponEvolved[p] ?? 0) & (1 << WEAPON_ORBITING_BLADES)) !== 0;
      const bladeCount = getOrbitBladeCount(bladeLvl, oc, bladeEvo);
      const radiusQ10 = getOrbitBladeRadiusQ10(bladeLvl) + (bladeEvo ? 640 : 0);
      const currAngle = state.runnerBladeAngle[p] ?? 0;
      const step =
        ORBITING_BLADES_TUNING.baseAngularStep +
        Math.trunc(bladeLvl / 2) +
        (bladeEvo ? 3 : 0);
      const prevAngle = (currAngle - step) & 255;

      const prevRx = state.runnerPrevX[p] ?? 0;
      const prevRy = state.runnerPrevY[p] ?? 0;
      const currRx = state.runnerPosX[p] ?? 0;
      const currRy = state.runnerPosY[p] ?? 0;

      for (let b = 0; b < bladeCount; b++) {
        computeOrbitBladePos(
          prevRx,
          prevRy,
          prevAngle,
          b,
          bladeCount,
          radiusQ10,
          state.sepForceScratch,
          0,
        );
        computeOrbitBladePos(
          currRx,
          currRy,
          currAngle,
          b,
          bladeCount,
          radiusQ10,
          state.sepForceScratch,
          2,
        );
        const base = written * UNIT_STRIDE_I32;
        out[base] = state.sepForceScratch[0] ?? currRx;
        out[base + 1] = state.sepForceScratch[1] ?? currRy;
        out[base + 2] = state.sepForceScratch[2] ?? currRx;
        out[base + 3] = state.sepForceScratch[3] ?? currRy;
        out[base + 4] =
          RENDER_ENTITY_ORBIT_BLADE | ((p + 1) << RENDER_ENTITY_SLOT_SHIFT);
        out[base + 5] = bladeLvl;
        written++;
      }
    }

    const anchorSlot = selectBestRestoreSlot(state);
    const runners: NullSwarmRunnerHud[] = [];
    for (let p = 0; p < pCount; p++) {
      const hp = state.runnerHp[p] ?? 0;
      const wBase = p * WEAPON_COUNT;
      const pBase = p * PASSIVE_COUNT;
      const weaponLevels: number[] = [];
      for (let w = 0; w < WEAPON_COUNT; w++) {
        weaponLevels.push(state.runnerWeaponLevels[wBase + w] ?? 0);
      }
      const passiveLevels: number[] = [];
      for (let k = 0; k < PASSIVE_COUNT; k++) {
        passiveLevels.push(state.runnerPassiveLevels[pBase + k] ?? 0);
      }
      const pendingDrafts = state.runnerPendingDrafts[p] ?? 0;
      const draftOffers =
        pendingDrafts > 0
          ? buildDraftOfferHud(
              state.seed,
              (state.runnerDraftCursor[p] ?? 1) + 1,
              p + 1,
              weaponLevels,
              passiveLevels,
            )
          : [];

      runners.push({
        slot: p + 1,
        hp,
        maxHp: state.runnerMaxHp[p] ?? state.config.startingHp,
        dashCooldownTicks: state.runnerDashCooldown[p] ?? 0,
        rebootShieldTicks: state.runnerRebootShieldTicks[p] ?? 0,
        lagShieldTicks: state.runnerLagShieldTicks[p] ?? 0,
        lagShieldCooldownTicks: state.runnerLagShieldCooldown[p] ?? 0,
        upgradeLevel: state.runnerUpgradeLevel[p] ?? 0,
        pendingDrafts,
        alive: hp > 0,
        facingX: state.runnerFacingX[p] ?? Q10_SCALE,
        facingY: state.runnerFacingY[p] ?? 0,
        anchorX: anchorSlot !== null ? (anchorSlot.runnerPosX[p] ?? 0) : null,
        anchorY: anchorSlot !== null ? (anchorSlot.runnerPosY[p] ?? 0) : null,
        anchorHp: anchorSlot !== null ? (anchorSlot.runnerHp[p] ?? 0) : null,
        evolvedWeaponMask: state.runnerWeaponEvolved[p] ?? 0,
        weaponLevels,
        passiveLevels,
        draftOffers,
      });
    }

    const bossIdx = findActiveBossIndex(state);
    let activeBoss: NullSwarmBossHud | null = null;
    if (bossIdx !== -1) {
      const bossDef = ENEMY_TUNING_BY_KIND[ENEMY_KIND_KERNEL_WARDEN];
      const isTelegraphing = (state.enemyState[bossIdx] ?? 0) === ENEMY_AI_TELEGRAPH;
      activeBoss = {
        name: bossDef.name,
        hp: state.enemyHp[bossIdx] ?? 0,
        maxHp: state.enemyMaxHp[bossIdx] ?? 1,
        tier: state.enemyTier[bossIdx] ?? 0,
        telegraphTicks: isTelegraphing ? (state.enemyActionTimer[bossIdx] ?? 0) : 0,
        telegraphTotalTicks: ENEMY_SPECIAL_TUNING.wardenSlamWindupTicks,
      };
    }

    let lastCrateReveal: NullSwarmCrateRevealHud | null = null;
    if (state.lastCrateRevealTick >= 0) {
      const evoW = state.lastCrateRevealEvolvedWeapon;
      const upgW = state.lastCrateRevealUpgradedCard;
      if (evoW >= 0 && evoW < WEAPON_METADATA.length) {
        const meta = WEAPON_METADATA[evoW] ?? WEAPON_METADATA[0];
        lastCrateReveal = {
          tick: state.lastCrateRevealTick,
          slot: state.lastCrateRevealSlot,
          evolvedWeaponId: evoW,
          upgradedCardId: -1,
          headline: `EVOLVED: ${meta.evolutionName}`,
          detail: meta.evolutionSummary,
        };
      } else {
        const meta = WEAPON_METADATA[upgW] ?? WEAPON_METADATA[0];
        lastCrateReveal = {
          tick: state.lastCrateRevealTick,
          slot: state.lastCrateRevealSlot,
          evolvedWeaponId: -1,
          upgradedCardId: upgW,
          headline: `SUPPLY JACKPOT: ${meta.name}`,
          detail: '+1 Weapon Level, +30 HP Repair & +120 Team XP',
        };
      }
    }

    const latestRestoreTick = getLatestRestoreTick(state);
    const hud: NullSwarmHudTelemetry = {
      tick: state.tick,
      waveClockTicks: state.waveClockTicks,
      surgeWave: state.surgeWave,
      matchStatus: state.matchStatus,
      endlessMode: state.endlessMode,
      resolvedStageLayout: state.resolvedStageLayout,
      activeEnemies: state.enemyCount,
      activeProjectiles: state.projectileCount,
      activePickups: state.pickupCount,
      totalKills: state.totalKills,
      bossDefeatedCount: state.bossDefeatedCount,
      teamXp: state.teamXp,
      teamXpNext: computeXpForNextLevel(state.teamLevel, pCount),
      teamLevel: state.teamLevel,
      rebootCharges: state.rebootCharges,
      totalReboots: state.totalReboots,
      lastRebootTick: state.lastRebootTick,
      hasRestorePoint: latestRestoreTick >= 0,
      latestRestoreTick,
      restoreAnchorTick: anchorSlot !== null ? anchorSlot.capturedTick : -1,
      activeBoss,
      lastCrateReveal,
      runners,
    };

    const worldDelta: NullSwarmWorldDelta | null =
      state.worldVersion !== lastWorldVersion
        ? {
            seed: state.seed,
            stageLayout: state.resolvedStageLayout,
            corridorHalfSpanTiles: CORRIDOR_HALF_SPAN_TILES,
            arenaWidth: state.config.width,
            arenaHeight: state.config.height,
            playerCount: pCount,
            rebootFlashTick: state.lastRebootTick,
          }
        : null;

    const fxEvents =
      state.fxCount > 0
        ? state.fxBuffer.slice(0, state.fxCount * FX_STRIDE_I32)
        : null;

    return {
      tick: state.tick,
      branchId: state.branchId,
      activeUnits: written,
      worldVersion: state.worldVersion,
      worldDelta,
      hud,
      fxEvents,
      hashes: this.hash(),
    };
  }
}

export function createNullSwarmSim(): NullSwarmSim {
  return new NullSwarmSim();
}
