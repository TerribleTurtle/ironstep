import {
  FNV1A_OFFSET_BASIS,
  FX_STRIDE_I32,
  Q10_SCALE,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  clampInt,
  cosQ10,
  createStateDigest,
  distSq,
  fnv1aI32,
  fnv1aU16,
  fnv1aU32,
  fnv1aU8,
  mulQ10,
  scaleVecQ10,
  sinQ10,
  tileCenterQ10,
} from '@terribleturtles/ironstep/sim';
import type {
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import {
  ACTION_DASH,
  ACTION_DRAFT_MASK,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  ARENA_MARGIN_Q10,
  ARENA_MAX_COORD_Q10,
  DIAG_NORM_Q10,
  DRAFT_HISTORY_CAPACITY,
  ENEMY_KIND_NULL_MITE,
  ENEMY_TUNING_BY_KIND,
  FX_KIND_DASH,
  FX_KIND_HIT,
  FX_KIND_KILL,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  PULSE_SHARD_TUNING,
  RENDER_ENTITY_ENEMY_MITE,
  RENDER_ENTITY_PROJECTILE_PULSE,
  RENDER_ENTITY_RUNNER,
  RENDER_ENTITY_SLOT_SHIFT,
  RENDER_FLAG_DASHING,
  RENDER_FLAG_DEAD,
  RENDER_FLAG_INVULN,
  RENDER_FLAG_REBOOT_SHIELD,
  RESTORE_ROLLING_INTERVAL_TICKS,
  RESTORE_TOTAL_SLOT_COUNT,
  RUNNER_TUNING,
  SIM_VERSION,
  SPAWN_TUNING,
  STARTER_RUN_TICKS,
  SURGE_INTERVAL_TICKS,
  clampEndlessStat,
  computeEnemyDamage,
  computeEnemyMaxHp,
  computeXpForNextLevel,
  validateNullSwarmConfig,
} from './config.ts';
import type {
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmHudTelemetry,
  NullSwarmRunnerHud,
  NullSwarmWorldDelta,
} from './config.ts';
import {
  deserializeNullSwarmState,
  serializeNullSwarmState,
} from './snapshot.ts';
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

function swapRemoveEnemy(state: NullSwarmState, idx: number): void {
  const last = state.enemyCount - 1;
  if (idx < last) {
    state.enemyPrevX[idx] = state.enemyPrevX[last] ?? 0;
    state.enemyPrevY[idx] = state.enemyPrevY[last] ?? 0;
    state.enemyPosX[idx] = state.enemyPosX[last] ?? 0;
    state.enemyPosY[idx] = state.enemyPosY[last] ?? 0;
    state.enemyHp[idx] = state.enemyHp[last] ?? 0;
    state.enemyMaxHp[idx] = state.enemyMaxHp[last] ?? 0;
    state.enemyKind[idx] = state.enemyKind[last] ?? 0;
    state.enemyTier[idx] = state.enemyTier[last] ?? 0;
  }
  state.enemyCount = last;
}

function swapRemoveProjectile(state: NullSwarmState, idx: number): void {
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
  }
  state.projectileCount = last;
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
    out[0] = tileCenterQ10(state.config.width >> 1);
    out[1] = tileCenterQ10(state.config.height >> 1);
    return false;
  }
  out[0] = Math.trunc(sumX / alive) | 0;
  out[1] = Math.trunc(sumY / alive) | 0;
  return true;
}

function spawnEnemyAroundSquad(
  state: NullSwarmState,
  centroidX: number,
  centroidY: number,
  surgeTier: number,
): boolean {
  if (state.enemyCount >= state.config.maxEnemies) {
    return false;
  }
  const angle = state.prng.nextInt(256);
  const radius = state.prng.nextRange(
    SPAWN_TUNING.spawnMinRadiusQ10,
    SPAWN_TUNING.spawnMaxRadiusQ10,
  );
  const offsetX = mulQ10(cosQ10(angle), radius);
  const offsetY = mulQ10(sinQ10(angle), radius);
  const maxBound = ARENA_MAX_COORD_Q10 - ARENA_MARGIN_Q10;
  const ex = clampInt(centroidX + offsetX, ARENA_MARGIN_Q10, maxBound);
  const ey = clampInt(centroidY + offsetY, ARENA_MARGIN_Q10, maxBound);

  const idx = state.enemyCount;
  const maxHp = computeEnemyMaxHp(ENEMY_KIND_NULL_MITE, surgeTier);
  state.enemyPrevX[idx] = ex;
  state.enemyPrevY[idx] = ey;
  state.enemyPosX[idx] = ex;
  state.enemyPosY[idx] = ey;
  state.enemyHp[idx] = maxHp;
  state.enemyMaxHp[idx] = maxHp;
  state.enemyKind[idx] = ENEMY_KIND_NULL_MITE;
  state.enemyTier[idx] = clampInt(surgeTier, 0, 65_535);
  state.enemyCount = idx + 1;
  return true;
}

function awardTeamXp(state: NullSwarmState, xpAmount: number): void {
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
    nextReq = computeXpForNextLevel(state.teamLevel, state.config.playerCount);
  }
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
    h = fnv1aI32(h, state.runnerHp[p] ?? 0);
    h = fnv1aI32(h, state.runnerMaxHp[p] ?? 0);
    h = fnv1aU8(h, state.runnerHeldInput[p] ?? 0);
    h = fnv1aU16(h, state.runnerDashTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerDashCooldown[p] ?? 0);
    h = fnv1aU16(h, state.runnerInvulnTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerRebootShieldTicks[p] ?? 0);
    h = fnv1aU16(h, state.runnerWeaponCooldown[p] ?? 0);
    h = fnv1aU16(h, state.runnerUpgradeLevel[p] ?? 0);
    h = fnv1aU16(h, state.runnerPendingDrafts[p] ?? 0);
  }
  return h;
}

function hashEnemies(state: NullSwarmState): number {
  let h: number = FNV1A_OFFSET_BASIS;
  h = fnv1aI32(h, state.enemyCount);
  for (let i = 0; i < state.enemyCount; i++) {
    h = fnv1aI32(h, state.enemyPosX[i] ?? 0);
    h = fnv1aI32(h, state.enemyPosY[i] ?? 0);
    h = fnv1aI32(h, state.enemyHp[i] ?? 0);
    h = fnv1aU8(h, state.enemyKind[i] ?? 0);
    h = fnv1aU16(h, state.enemyTier[i] ?? 0);
  }
  return h;
}

function hashProjectiles(state: NullSwarmState): number {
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
    h = fnv1aI32(h, slot.enemyCount);
    h = fnv1aU32(h, slot.prngState[0] ?? 0);
    h = fnv1aU32(h, slot.prngState[1] ?? 0);
    h = fnv1aU32(h, slot.prngState[2] ?? 0);
    h = fnv1aU32(h, slot.prngState[3] ?? 0);
    for (let p = 0; p < pCount; p++) {
      h = fnv1aU16(h, slot.runnerPosX[p] ?? 0);
      h = fnv1aU16(h, slot.runnerPosY[p] ?? 0);
      h = fnv1aI32(h, slot.runnerHp[p] ?? 0);
      h = fnv1aU16(h, slot.runnerDashCooldown[p] ?? 0);
    }
    for (let i = 0; i < slot.enemyCount; i++) {
      h = fnv1aU16(h, slot.enemyPosX[i] ?? 0);
      h = fnv1aU16(h, slot.enemyPosY[i] ?? 0);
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
  h = fnv1aU32(h, state.seed);
  h = fnv1aU32(h, state.tick);
  h = fnv1aI32(h, state.waveClockTicks);
  h = fnv1aI32(h, state.surgeWave);
  h = fnv1aI32(h, state.nextSpawnTick);
  h = fnv1aU8(h, state.matchStatus);
  h = fnv1aU8(h, state.endlessMode ? 1 : 0);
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

    const centerTileX = config.width >> 1;
    const centerTileY = config.height >> 1;
    const offsets = computeRunnerSpawnOffsets(config.playerCount);

    for (let p = 0; p < config.playerCount; p++) {
      const off = offsets[p] ?? [0, 0];
      const rx = tileCenterQ10(centerTileX + off[0]);
      const ry = tileCenterQ10(centerTileY + off[1]);
      state.runnerPrevX[p] = rx;
      state.runnerPrevY[p] = ry;
      state.runnerPosX[p] = rx;
      state.runnerPosY[p] = ry;
      state.runnerHp[p] = config.startingHp;
      state.runnerMaxHp[p] = config.startingHp;
      state.runnerHeldInput[p] = 0;
      state.runnerDashTicks[p] = 0;
      state.runnerDashCooldown[p] = 0;
      state.runnerInvulnTicks[p] = 0;
      state.runnerRebootShieldTicks[p] = 0;
      state.runnerWeaponCooldown[p] = 0;
      state.runnerUpgradeLevel[p] = 0;
      state.runnerPendingDrafts[p] = 0;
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

    // 1. Apply 1-byte input-delta commands (ordered canonically by caller / Timeline)
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const slotIdx = (cmd.playerId | 0) - 1;
      if (slotIdx < 0 || slotIdx >= pCount) continue;

      const byte = cmd.inputByte & 0xff;
      state.runnerHeldInput[slotIdx] = byte & INPUT_MOVE_MASK;

      // Draft card selection (bits 5..6: 1..3)
      const draftPick = (byte & ACTION_DRAFT_MASK) >> ACTION_DRAFT_SHIFT;
      if (draftPick >= 1 && draftPick <= 3) {
        const pending = state.runnerPendingDrafts[slotIdx] ?? 0;
        if (pending > 0) {
          state.runnerPendingDrafts[slotIdx] = pending - 1;
          state.runnerUpgradeLevel[slotIdx] = Math.min(
            65_535,
            (state.runnerUpgradeLevel[slotIdx] ?? 0) + 1,
          );
          if (state.draftHistoryCount < DRAFT_HISTORY_CAPACITY) {
            state.draftHistory[state.draftHistoryCount] =
              ((slotIdx & 0x03) << 2) | (draftPick & 0x03);
            state.draftHistoryCount++;
          }
        }
      }

      // System Reboot / Endless Continue edge (bit 7)
      if ((byte & ACTION_SYSTEM_REBOOT) !== 0 && !rebootTriggeredThisTick) {
        if (state.matchStatus === MATCH_STATUS_VICTORY && !state.endlessMode) {
          state.endlessMode = true;
          state.matchStatus = MATCH_STATUS_ACTIVE;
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

    // 2. Step runners (movement, cooldowns, bounds clamping)
    const maxBound = ARENA_MAX_COORD_Q10 - ARENA_MARGIN_Q10;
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
      if ((state.runnerWeaponCooldown[p] ?? 0) > 0) {
        state.runnerWeaponCooldown[p] = (state.runnerWeaponCooldown[p] ?? 1) - 1;
      }

      if ((state.runnerHp[p] ?? 0) <= 0) {
        state.runnerDashTicks[p] = 0;
        continue;
      }

      const held = state.runnerHeldInput[p] ?? 0;
      let dx = 0;
      let dy = 0;
      if ((held & INPUT_LEFT) !== 0) dx -= 1;
      if ((held & INPUT_RIGHT) !== 0) dx += 1;
      if ((held & INPUT_UP) !== 0) dy -= 1;
      if ((held & INPUT_DOWN) !== 0) dy += 1;

      const dashing = (state.runnerDashTicks[p] ?? 0) > 0;
      if (dashing) {
        state.runnerDashTicks[p] = (state.runnerDashTicks[p] ?? 1) - 1;
      }

      if (dx !== 0 || dy !== 0) {
        const speed = dashing
          ? RUNNER_TUNING.dashSpeedQ10PerTick
          : RUNNER_TUNING.speedQ10PerTick;
        const norm = dx !== 0 && dy !== 0 ? DIAG_NORM_Q10 : Q10_SCALE;
        const stepX = mulQ10(dx * norm, speed);
        const stepY = mulQ10(dy * norm, speed);
        state.runnerPosX[p] = clampInt(rx + stepX, ARENA_MARGIN_Q10, maxBound);
        state.runnerPosY[p] = clampInt(ry + stepY, ARENA_MARGIN_Q10, maxBound);
      }
    }

    // 3. Advance wave clock, pre-surge pin, and deterministic enemy spawning
    state.waveClockTicks = (state.waveClockTicks + 1) | 0;
    const nextSurgeWave = Math.trunc(state.waveClockTicks / SURGE_INTERVAL_TICKS);
    const hasAlive = computeSquadCentroid(state, state.sepForceScratch);
    const centroidX = state.sepForceScratch[0] ?? 0;
    const centroidY = state.sepForceScratch[1] ?? 0;

    if (nextSurgeWave > state.surgeWave) {
      // Pin a clean pre-surge System Restore Point BEFORE spawning the surge wave!
      captureRestorePoint(state, true);
      state.surgeWave = nextSurgeWave;
      const burstCount = Math.min(
        SPAWN_TUNING.surgeBurstCap,
        SPAWN_TUNING.surgeBurstBaseCount +
          state.surgeWave * SPAWN_TUNING.surgeBurstPerWave,
      );
      for (let k = 0; k < burstCount; k++) {
        if (!spawnEnemyAroundSquad(state, centroidX, centroidY, state.surgeWave)) {
          break;
        }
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
        if (!spawnEnemyAroundSquad(state, centroidX, centroidY, state.surgeWave)) {
          break;
        }
      }
      state.nextSpawnTick = (state.waveClockTicks + interval) | 0;
    }

    // 4. Rebuild enemy SpatialGrid for targeting, projectile hits, and separation
    rebuildEnemySpatialGrid(state);

    // 5. Auto-fire starter Pulse Shard weapon from each alive runner
    for (let p = 0; p < pCount; p++) {
      if ((state.runnerHp[p] ?? 0) <= 0) continue;
      if ((state.runnerWeaponCooldown[p] ?? 0) > 0) continue;
      if (state.projectileCount >= state.config.maxProjectiles) continue;

      const rx = state.runnerPosX[p] ?? 0;
      const ry = state.runnerPosY[p] ?? 0;
      const targetIdx = state.spatialGrid.findNearest(
        rx,
        ry,
        PULSE_SHARD_TUNING.rangeQ10,
        state.enemyPosX,
        state.enemyPosY,
      );
      if (targetIdx === -1) continue;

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

      const upgradeLvl = state.runnerUpgradeLevel[p] ?? 0;
      const dmg = clampEndlessStat(
        PULSE_SHARD_TUNING.baseDamage +
          upgradeLvl * PULSE_SHARD_TUNING.damagePerUpgrade,
        1,
      );
      const cooldown = Math.max(
        PULSE_SHARD_TUNING.minCooldownTicks,
        PULSE_SHARD_TUNING.baseCooldownTicks - Math.trunc(upgradeLvl / 2),
      );

      const projIdx = state.projectileCount;
      state.projPrevX[projIdx] = rx;
      state.projPrevY[projIdx] = ry;
      state.projPosX[projIdx] = rx;
      state.projPosY[projIdx] = ry;
      state.projVelX[projIdx] = vx;
      state.projVelY[projIdx] = vy;
      state.projDamage[projIdx] = dmg;
      state.projTtl[projIdx] = PULSE_SHARD_TUNING.ttlTicks;
      state.projOwner[projIdx] = p + 1;
      state.projectileCount = projIdx + 1;
      state.runnerWeaponCooldown[p] = cooldown;
    }

    // 6. Step projectiles & resolve enemy hits (via SpatialGrid)
    let enemiesMutated = false;
    for (let i = state.projectileCount - 1; i >= 0; i--) {
      const px = state.projPosX[i] ?? 0;
      const py = state.projPosY[i] ?? 0;
      state.projPrevX[i] = px;
      state.projPrevY[i] = py;

      const nx = (px + (state.projVelX[i] ?? 0)) | 0;
      const ny = (py + (state.projVelY[i] ?? 0)) | 0;
      const ttl = (state.projTtl[i] ?? 1) - 1;

      if (
        ttl <= 0 ||
        nx < 0 ||
        ny < 0 ||
        nx > ARENA_MAX_COORD_Q10 ||
        ny > ARENA_MAX_COORD_Q10
      ) {
        swapRemoveProjectile(state, i);
        continue;
      }

      state.projPosX[i] = nx;
      state.projPosY[i] = ny;
      state.projTtl[i] = ttl;

      if (enemiesMutated) {
        rebuildEnemySpatialGrid(state);
        enemiesMutated = false;
      }

      const hitEnemy = state.spatialGrid.findNearest(
        nx,
        ny,
        PULSE_SHARD_TUNING.hitRadiusQ10,
        state.enemyPosX,
        state.enemyPosY,
      );
      if (hitEnemy !== -1) {
        const dmg = state.projDamage[i] ?? 1;
        const nextHp = ((state.enemyHp[hitEnemy] ?? 0) - dmg) | 0;
        const ex = state.enemyPosX[hitEnemy] ?? nx;
        const ey = state.enemyPosY[hitEnemy] ?? ny;
        swapRemoveProjectile(state, i);

        if (nextHp <= 0) {
          const kind = state.enemyKind[hitEnemy] ?? ENEMY_KIND_NULL_MITE;
          const def =
            ENEMY_TUNING_BY_KIND[kind] ??
            ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
          swapRemoveEnemy(state, hitEnemy);
          enemiesMutated = true;
          state.totalKills = clampEndlessStat(state.totalKills + 1, 0);
          awardTeamXp(state, def.xpValue);
          pushTickFx(state, FX_KIND_KILL, ex, ey, 0, 0, kind);
        } else {
          state.enemyHp[hitEnemy] = nextHp;
          pushTickFx(state, FX_KIND_HIT, ex, ey, 0, 0, dmg);
        }
      }
    }

    if (enemiesMutated) {
      rebuildEnemySpatialGrid(state);
    }

    // 7. Step enemy chase + SpatialGrid separation + runner contact damage
    const enemyCount = state.enemyCount;
    const miteDef = ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
    const contactDist =
      RUNNER_TUNING.collisionRadiusQ10 + miteDef.collisionRadiusQ10;
    const contactDistSq = contactDist * contactDist;

    for (let i = 0; i < enemyCount; i++) {
      const ex = state.enemyPosX[i] ?? 0;
      const ey = state.enemyPosY[i] ?? 0;
      state.enemyPrevX[i] = ex;
      state.enemyPrevY[i] = ey;

      // Nearest alive runner (deterministic lowest-slot tie-break)
      let targetP = -1;
      let bestDSq = Number.MAX_SAFE_INTEGER;
      for (let p = 0; p < pCount; p++) {
        if ((state.runnerHp[p] ?? 0) <= 0) continue;
        const dSq = distSq((state.runnerPosX[p] ?? 0) - ex, (state.runnerPosY[p] ?? 0) - ey);
        if (dSq < bestDSq) {
          bestDSq = dSq;
          targetP = p;
        }
      }

      if (targetP === -1) continue;

      const rx = state.runnerPosX[targetP] ?? ex;
      const ry = state.runnerPosY[targetP] ?? ey;
      scaleVecQ10(rx - ex, ry - ey, Q10_SCALE, state.sepForceScratch, 0);
      const chaseX = state.sepForceScratch[0] ?? 0;
      const chaseY = state.sepForceScratch[1] ?? 0;

      state.spatialGrid.computeSeparationQ10(
        i,
        state.enemyPosX,
        state.enemyPosY,
        miteDef.separationRadiusQ10,
        miteDef.separationMaxNeighbors,
        state.sepForceScratch,
        0,
      );
      const sepX = mulQ10(
        state.sepForceScratch[0] ?? 0,
        miteDef.separationWeightQ10,
      );
      const sepY = mulQ10(
        state.sepForceScratch[1] ?? 0,
        miteDef.separationWeightQ10,
      );

      scaleVecQ10(
        chaseX + sepX,
        chaseY + sepY,
        miteDef.speedQ10PerTick,
        state.sepForceScratch,
        0,
      );
      const nx = clampInt(
        ex + (state.sepForceScratch[0] ?? 0),
        ARENA_MARGIN_Q10,
        maxBound,
      );
      const ny = clampInt(
        ey + (state.sepForceScratch[1] ?? 0),
        ARENA_MARGIN_Q10,
        maxBound,
      );
      state.enemyPosX[i] = nx;
      state.enemyPosY[i] = ny;

      // Contact damage check against nearest runner
      const newDSq = distSq(rx - nx, ry - ny);
      if (
        newDSq <= contactDistSq &&
        (state.runnerInvulnTicks[targetP] ?? 0) === 0 &&
        (state.runnerRebootShieldTicks[targetP] ?? 0) === 0 &&
        (state.runnerDashTicks[targetP] ?? 0) === 0
      ) {
        const dmg = computeEnemyDamage(
          state.enemyKind[i] ?? ENEMY_KIND_NULL_MITE,
          state.enemyTier[i] ?? 0,
        );
        const curHp = state.runnerHp[targetP] ?? 0;
        const nextHp = Math.max(0, (curHp - dmg) | 0);
        state.runnerHp[targetP] = nextHp;
        state.runnerInvulnTicks[targetP] = RUNNER_TUNING.hitInvulnTicks;
        pushTickFx(state, FX_KIND_HIT, rx, ry, nx, ny, dmg);
      }
    }

    // 8. Evaluate defeat / victory status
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
      state.matchStatus = MATCH_STATUS_DEFEAT;
      state.worldVersion = (state.worldVersion + 1) | 0;
      return;
    }

    if (!state.endlessMode && state.waveClockTicks >= STARTER_RUN_TICKS) {
      state.matchStatus = MATCH_STATUS_VICTORY;
      state.worldVersion = (state.worldVersion + 1) | 0;
      return;
    }

    // 9. Periodic 4-second rolling SystemRestoreRing checkpoint (only while squad is healthy >= 25% HP)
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
      hashProjectiles(state),
      hashRestoreRing(state),
      hashMeta(state),
    );
  }

  public serialize(): Uint8Array {
    return serializeNullSwarmState(this.getState());
  }

  public deserialize(bytes: Uint8Array): void {
    this.state = deserializeNullSwarmState(bytes);
  }

  public getRenderBufferByteLength(): number {
    const state = this.getState();
    const maxEntities =
      MAX_PLAYER_COUNT + state.config.maxEnemies + state.config.maxProjectiles;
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

    // Pack runners first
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

    // Pack enemies
    for (let i = 0; i < state.enemyCount; i++) {
      const base = written * UNIT_STRIDE_I32;
      const kind = state.enemyKind[i] ?? ENEMY_KIND_NULL_MITE;
      out[base] = state.enemyPrevX[i] ?? 0;
      out[base + 1] = state.enemyPrevY[i] ?? 0;
      out[base + 2] = state.enemyPosX[i] ?? 0;
      out[base + 3] = state.enemyPosY[i] ?? 0;
      out[base + 4] =
        RENDER_ENTITY_ENEMY_MITE | ((kind & 0x0f) << RENDER_ENTITY_SLOT_SHIFT);
      out[base + 5] = packHpWord(
        state.enemyHp[i] ?? 0,
        state.enemyMaxHp[i] ?? 1,
      );
      written++;
    }

    // Pack projectiles
    for (let i = 0; i < state.projectileCount; i++) {
      const base = written * UNIT_STRIDE_I32;
      const owner = state.projOwner[i] ?? 1;
      out[base] = state.projPrevX[i] ?? 0;
      out[base + 1] = state.projPrevY[i] ?? 0;
      out[base + 2] = state.projPosX[i] ?? 0;
      out[base + 3] = state.projPosY[i] ?? 0;
      out[base + 4] =
        RENDER_ENTITY_PROJECTILE_PULSE |
        ((owner & 0x0f) << RENDER_ENTITY_SLOT_SHIFT);
      out[base + 5] = state.projTtl[i] ?? 1;
      written++;
    }

    const runners: NullSwarmRunnerHud[] = [];
    for (let p = 0; p < pCount; p++) {
      const hp = state.runnerHp[p] ?? 0;
      runners.push({
        slot: p + 1,
        hp,
        maxHp: state.runnerMaxHp[p] ?? state.config.startingHp,
        dashCooldownTicks: state.runnerDashCooldown[p] ?? 0,
        rebootShieldTicks: state.runnerRebootShieldTicks[p] ?? 0,
        upgradeLevel: state.runnerUpgradeLevel[p] ?? 0,
        pendingDrafts: state.runnerPendingDrafts[p] ?? 0,
        alive: hp > 0,
      });
    }

    const latestRestoreTick = getLatestRestoreTick(state);
    const hud: NullSwarmHudTelemetry = {
      tick: state.tick,
      waveClockTicks: state.waveClockTicks,
      surgeWave: state.surgeWave,
      matchStatus: state.matchStatus,
      endlessMode: state.endlessMode,
      activeEnemies: state.enemyCount,
      activeProjectiles: state.projectileCount,
      totalKills: state.totalKills,
      teamXp: state.teamXp,
      teamXpNext: computeXpForNextLevel(state.teamLevel, pCount),
      teamLevel: state.teamLevel,
      rebootCharges: state.rebootCharges,
      totalReboots: state.totalReboots,
      lastRebootTick: state.lastRebootTick,
      hasRestorePoint: latestRestoreTick >= 0,
      latestRestoreTick,
      runners,
    };

    const worldDelta: NullSwarmWorldDelta | null =
      state.worldVersion !== lastWorldVersion
        ? {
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
