import {
  FX_STRIDE_I32,
  Prng,
  Q10_SHIFT,
  clampInt,
  distSq,
  isqrt,
  scaleVecQ10,
} from '@terribleturtles/ironstep/sim';
import { SpatialGrid } from '@terribleturtles/ironstep/spatial';
import {
  ARENA_MARGIN_Q10,
  ARENA_MAX_COORD_Q10,
  DRAFT_HISTORY_CAPACITY,
  FX_KIND_REBOOT_EMP,
  MATCH_STATUS_ACTIVE,
  MAX_PLAYER_COUNT,
  MAX_TICK_FX_EVENTS,
  REBOOT_EMP_PUSH_Q10,
  REBOOT_EMP_RADIUS_Q10,
  REBOOT_SHIELD_TICKS,
  RESTORE_PIN_SLOT_INDEX,
  RESTORE_ROLLING_SLOT_COUNT,
  RESTORE_TARGET_MIN_AGE_TICKS,
  RESTORE_TOTAL_SLOT_COUNT,
  computeEnemyMaxHp,
} from './config.ts';
import type { MatchStatus, NullSwarmConfig } from './config.ts';

/**
 * Single pre-allocated zero-GC restore checkpoint slot (`< 23 KB` at maxEnemies = 2048).
 * Stores lossless Q10 arena coordinates (`Uint16Array`, 0..65535) and Int32 enemy HP.
 */
export interface SystemRestoreSlot {
  valid: boolean;
  isPin: boolean;
  capturedTick: number;
  waveClockTicks: number;
  surgeWave: number;
  nextSpawnTick: number;
  enemyCount: number;
  readonly prngState: Uint32Array;
  readonly runnerPosX: Uint16Array;
  readonly runnerPosY: Uint16Array;
  readonly runnerHp: Int32Array;
  readonly runnerDashCooldown: Uint16Array;
  readonly enemyPosX: Uint16Array;
  readonly enemyPosY: Uint16Array;
  readonly enemyHp: Int32Array;
  readonly enemyKind: Uint8Array;
  readonly enemyTier: Uint16Array;
}

/**
 * Authoritative 0-GC `SystemRestoreRing` (`3` rolling ping-pong slots + `1` pre-surge/boss pin,
 * strictly `< 96 KB` static typed arrays at `maxEnemies = 2048`).
 */
export interface SystemRestoreRing {
  readonly slots: readonly SystemRestoreSlot[];
  rollingWriteCursor: number;
  readonly totalStaticBytes: number;
}

export interface NullSwarmState {
  readonly config: NullSwarmConfig;
  readonly seed: number;
  readonly prng: Prng;
  readonly spatialGrid: SpatialGrid;
  readonly restoreRing: SystemRestoreRing;

  tick: number;
  branchId: number;
  worldVersion: number;
  waveClockTicks: number;
  surgeWave: number;
  nextSpawnTick: number;
  matchStatus: MatchStatus;
  endlessMode: boolean;

  /** Persistent progression preserved across Smart System Rollbacks. */
  teamXp: number;
  teamLevel: number;
  rebootCharges: number;
  totalKills: number;
  totalReboots: number;
  lastRebootTick: number;
  draftHistoryCount: number;
  readonly draftHistory: Uint8Array;

  /** Runners SoA (indexed `0 .. playerCount - 1`). */
  readonly runnerPrevX: Int32Array;
  readonly runnerPrevY: Int32Array;
  readonly runnerPosX: Int32Array;
  readonly runnerPosY: Int32Array;
  readonly runnerHp: Int32Array;
  readonly runnerMaxHp: Int32Array;
  readonly runnerHeldInput: Uint8Array;
  readonly runnerDashTicks: Uint16Array;
  readonly runnerDashCooldown: Uint16Array;
  readonly runnerInvulnTicks: Uint16Array;
  readonly runnerRebootShieldTicks: Uint16Array;
  readonly runnerWeaponCooldown: Uint16Array;
  readonly runnerUpgradeLevel: Uint16Array;
  readonly runnerPendingDrafts: Uint16Array;

  /** Enemies SoA (dense swap-remove `0 .. enemyCount - 1`). */
  enemyCount: number;
  readonly enemyPrevX: Int32Array;
  readonly enemyPrevY: Int32Array;
  readonly enemyPosX: Int32Array;
  readonly enemyPosY: Int32Array;
  readonly enemyHp: Int32Array;
  readonly enemyMaxHp: Int32Array;
  readonly enemyKind: Uint8Array;
  readonly enemyTier: Uint16Array;

  /** Projectiles SoA (dense swap-remove `0 .. projectileCount - 1`). */
  projectileCount: number;
  readonly projPrevX: Int32Array;
  readonly projPrevY: Int32Array;
  readonly projPosX: Int32Array;
  readonly projPosY: Int32Array;
  readonly projVelX: Int32Array;
  readonly projVelY: Int32Array;
  readonly projDamage: Int32Array;
  readonly projTtl: Uint16Array;
  readonly projOwner: Uint8Array;

  /** Scratch buffers (`0` hot-path allocations). */
  readonly sepForceScratch: Int32Array;
  readonly queryScratch: Int32Array;

  /** Compact per-tick FX events (`FX_STRIDE_I32 = 6`). */
  fxCount: number;
  readonly fxBuffer: Int32Array;
}

function createRestoreSlot(maxEnemies: number, isPin: boolean): SystemRestoreSlot {
  return {
    valid: false,
    isPin,
    capturedTick: 0,
    waveClockTicks: 0,
    surgeWave: 0,
    nextSpawnTick: 0,
    enemyCount: 0,
    prngState: new Uint32Array(4),
    runnerPosX: new Uint16Array(MAX_PLAYER_COUNT),
    runnerPosY: new Uint16Array(MAX_PLAYER_COUNT),
    runnerHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerDashCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    enemyPosX: new Uint16Array(maxEnemies),
    enemyPosY: new Uint16Array(maxEnemies),
    enemyHp: new Int32Array(maxEnemies),
    enemyKind: new Uint8Array(maxEnemies),
    enemyTier: new Uint16Array(maxEnemies),
  };
}

function computeSlotStaticBytes(slot: SystemRestoreSlot): number {
  return (
    slot.prngState.byteLength +
    slot.runnerPosX.byteLength +
    slot.runnerPosY.byteLength +
    slot.runnerHp.byteLength +
    slot.runnerDashCooldown.byteLength +
    slot.enemyPosX.byteLength +
    slot.enemyPosY.byteLength +
    slot.enemyHp.byteLength +
    slot.enemyKind.byteLength +
    slot.enemyTier.byteLength
  );
}

export function createSystemRestoreRing(maxEnemies: number): SystemRestoreRing {
  const slots: SystemRestoreSlot[] = [];
  let totalStaticBytes = 0;
  for (let i = 0; i < RESTORE_TOTAL_SLOT_COUNT; i++) {
    const slot = createRestoreSlot(maxEnemies, i === RESTORE_PIN_SLOT_INDEX);
    slots.push(slot);
    totalStaticBytes += computeSlotStaticBytes(slot);
  }
  return {
    slots,
    rollingWriteCursor: 0,
    totalStaticBytes,
  };
}

export function createNullSwarmState(
  seed: number,
  config: NullSwarmConfig,
): NullSwarmState {
  const maxEnemies = config.maxEnemies;
  const maxProjectiles = config.maxProjectiles;
  return {
    config,
    seed: seed >>> 0,
    prng: new Prng(seed >>> 0),
    spatialGrid: new SpatialGrid(config.width, config.height, maxEnemies, Q10_SHIFT),
    restoreRing: createSystemRestoreRing(maxEnemies),

    tick: 0,
    branchId: 0,
    worldVersion: 1,
    waveClockTicks: 0,
    surgeWave: 0,
    nextSpawnTick: 15,
    matchStatus: MATCH_STATUS_ACTIVE,
    endlessMode: false,

    teamXp: 0,
    teamLevel: 1,
    rebootCharges: config.startingRebootCharges,
    totalKills: 0,
    totalReboots: 0,
    lastRebootTick: -1,
    draftHistoryCount: 0,
    draftHistory: new Uint8Array(DRAFT_HISTORY_CAPACITY),

    runnerPrevX: new Int32Array(MAX_PLAYER_COUNT),
    runnerPrevY: new Int32Array(MAX_PLAYER_COUNT),
    runnerPosX: new Int32Array(MAX_PLAYER_COUNT),
    runnerPosY: new Int32Array(MAX_PLAYER_COUNT),
    runnerHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerMaxHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerHeldInput: new Uint8Array(MAX_PLAYER_COUNT),
    runnerDashTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerDashCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    runnerInvulnTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerRebootShieldTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerWeaponCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    runnerUpgradeLevel: new Uint16Array(MAX_PLAYER_COUNT),
    runnerPendingDrafts: new Uint16Array(MAX_PLAYER_COUNT),

    enemyCount: 0,
    enemyPrevX: new Int32Array(maxEnemies),
    enemyPrevY: new Int32Array(maxEnemies),
    enemyPosX: new Int32Array(maxEnemies),
    enemyPosY: new Int32Array(maxEnemies),
    enemyHp: new Int32Array(maxEnemies),
    enemyMaxHp: new Int32Array(maxEnemies),
    enemyKind: new Uint8Array(maxEnemies),
    enemyTier: new Uint16Array(maxEnemies),

    projectileCount: 0,
    projPrevX: new Int32Array(maxProjectiles),
    projPrevY: new Int32Array(maxProjectiles),
    projPosX: new Int32Array(maxProjectiles),
    projPosY: new Int32Array(maxProjectiles),
    projVelX: new Int32Array(maxProjectiles),
    projVelY: new Int32Array(maxProjectiles),
    projDamage: new Int32Array(maxProjectiles),
    projTtl: new Uint16Array(maxProjectiles),
    projOwner: new Uint8Array(maxProjectiles),

    sepForceScratch: new Int32Array(2),
    queryScratch: new Int32Array(16),

    fxCount: 0,
    fxBuffer: new Int32Array(MAX_TICK_FX_EVENTS * FX_STRIDE_I32),
  };
}

export function rebuildEnemySpatialGrid(state: NullSwarmState): void {
  state.spatialGrid.rebuild(state.enemyPosX, state.enemyPosY, state.enemyCount);
}

export function resetTickFx(state: NullSwarmState): void {
  state.fxCount = 0;
}

export function pushTickFx(
  state: NullSwarmState,
  kind: number,
  srcX: number,
  srcY: number,
  dstX: number,
  dstY: number,
  paramWord: number,
): void {
  if (state.fxCount >= MAX_TICK_FX_EVENTS) {
    return;
  }
  const base = state.fxCount * FX_STRIDE_I32;
  state.fxBuffer[base] = kind | 0;
  state.fxBuffer[base + 1] = srcX | 0;
  state.fxBuffer[base + 2] = srcY | 0;
  state.fxBuffer[base + 3] = dstX | 0;
  state.fxBuffer[base + 4] = dstY | 0;
  state.fxBuffer[base + 5] = paramWord | 0;
  state.fxCount++;
}

/**
 * Capture an authoritative 0-GC System Restore Point into either the 3-slot rolling ring
 * or the dedicated pre-surge/boss pin slot.
 */
export function captureRestorePoint(
  state: NullSwarmState,
  asPin: boolean,
): void {
  const ring = state.restoreRing;
  const slotIndex = asPin
    ? RESTORE_PIN_SLOT_INDEX
    : ring.rollingWriteCursor % RESTORE_ROLLING_SLOT_COUNT;
  const slot = ring.slots[slotIndex];
  if (slot === undefined) {
    return;
  }

  slot.valid = true;
  slot.isPin = asPin;
  slot.capturedTick = state.tick >>> 0;
  slot.waveClockTicks = state.waveClockTicks | 0;
  slot.surgeWave = state.surgeWave | 0;
  slot.nextSpawnTick = state.nextSpawnTick | 0;
  slot.enemyCount = state.enemyCount | 0;
  state.prng.writeTo(slot.prngState, 0);

  const pCount = state.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    slot.runnerPosX[p] = clampInt(state.runnerPosX[p] ?? 0, 0, ARENA_MAX_COORD_Q10);
    slot.runnerPosY[p] = clampInt(state.runnerPosY[p] ?? 0, 0, ARENA_MAX_COORD_Q10);
    slot.runnerHp[p] = state.runnerHp[p] ?? 0;
    slot.runnerDashCooldown[p] = state.runnerDashCooldown[p] ?? 0;
  }

  const eCount = state.enemyCount;
  for (let i = 0; i < eCount; i++) {
    slot.enemyPosX[i] = clampInt(state.enemyPosX[i] ?? 0, 0, ARENA_MAX_COORD_Q10);
    slot.enemyPosY[i] = clampInt(state.enemyPosY[i] ?? 0, 0, ARENA_MAX_COORD_Q10);
    slot.enemyHp[i] = state.enemyHp[i] ?? 0;
    slot.enemyKind[i] = state.enemyKind[i] ?? 0;
    slot.enemyTier[i] = state.enemyTier[i] ?? 0;
  }

  if (!asPin) {
    ring.rollingWriteCursor = (ring.rollingWriteCursor + 1) % RESTORE_ROLLING_SLOT_COUNT;
  }
}

/**
 * Choose the cleanest System Restore Point:
 * 1. Prefer the freshest rolling slot with age `>= 120` ticks (`>= 4 s`, naturally landing `-4..8 s`).
 * 2. Else if a valid pre-surge/boss pin exists with age `>= 120` ticks, use it.
 * 3. Else fall back to the oldest valid slot (e.g., tick 0 early in a match).
 */
export function selectBestRestoreSlot(state: NullSwarmState): SystemRestoreSlot | null {
  const ring = state.restoreRing;
  const nowTick = state.tick >>> 0;

  let bestAgedRolling: SystemRestoreSlot | null = null;
  let oldestValid: SystemRestoreSlot | null = null;

  for (let i = 0; i < RESTORE_ROLLING_SLOT_COUNT; i++) {
    const slot = ring.slots[i];
    if (slot === undefined || !slot.valid) continue;
    if (oldestValid === null || slot.capturedTick < oldestValid.capturedTick) {
      oldestValid = slot;
    }
    const age = nowTick >= slot.capturedTick ? nowTick - slot.capturedTick : 0;
    if (age >= RESTORE_TARGET_MIN_AGE_TICKS) {
      if (
        bestAgedRolling === null ||
        slot.capturedTick > bestAgedRolling.capturedTick
      ) {
        bestAgedRolling = slot;
      }
    }
  }

  if (bestAgedRolling !== null) {
    return bestAgedRolling;
  }

  const pinSlot = ring.slots[RESTORE_PIN_SLOT_INDEX];
  if (pinSlot !== undefined && pinSlot.valid) {
    const pinAge =
      nowTick >= pinSlot.capturedTick ? nowTick - pinSlot.capturedTick : 0;
    if (pinAge >= RESTORE_TARGET_MIN_AGE_TICKS) {
      return pinSlot;
    }
    if (oldestValid === null || pinSlot.capturedTick < oldestValid.capturedTick) {
      oldestValid = pinSlot;
    }
  }

  return oldestValid;
}

/** Return the most recent valid restore checkpoint tick, or `-1` if none exists. */
export function getLatestRestoreTick(state: NullSwarmState): number {
  let latest = -1;
  for (let i = 0; i < RESTORE_TOTAL_SLOT_COUNT; i++) {
    const slot = state.restoreRing.slots[i];
    if (slot !== undefined && slot.valid && slot.capturedTick > latest) {
      latest = slot.capturedTick;
    }
  }
  return latest;
}

/**
 * Execute authoritative **Smart System Rollback** (`0` heap allocations):
 * - Restores runner positions/HP/cooldowns, enemy swarm SoA, wave clock, and PRNG state from `slot`.
 * - Purges all active projectiles.
 * - Preserves `teamXp`, `teamLevel`, `runnerUpgradeLevel`, `runnerPendingDrafts`, `draftHistory`,
 *   `totalKills`, `endlessMode`, and monotonic `state.tick` (keeping linear tick-0 replay exact!).
 * - Grants `45` ticks (`1.5 s`) of Reboot Shield invulnerability and fires a radial Q10 EMP knockback.
 */
export function applySystemRestore(
  state: NullSwarmState,
  slot: SystemRestoreSlot,
): void {
  const pCount = state.config.playerCount;
  let centroidX = 0;
  let centroidY = 0;

  for (let p = 0; p < pCount; p++) {
    const rx = slot.runnerPosX[p] ?? (ARENA_MAX_COORD_Q10 >> 1);
    const ry = slot.runnerPosY[p] ?? (ARENA_MAX_COORD_Q10 >> 1);
    const maxHp = state.runnerMaxHp[p] ?? state.config.startingHp;
    const restoredHp = clampInt(slot.runnerHp[p] ?? maxHp, 1, maxHp);

    state.runnerPrevX[p] = rx;
    state.runnerPrevY[p] = ry;
    state.runnerPosX[p] = rx;
    state.runnerPosY[p] = ry;
    state.runnerHp[p] = restoredHp;
    state.runnerDashTicks[p] = 0;
    state.runnerDashCooldown[p] = slot.runnerDashCooldown[p] ?? 0;
    state.runnerInvulnTicks[p] = 0;
    state.runnerRebootShieldTicks[p] = REBOOT_SHIELD_TICKS;
    state.runnerWeaponCooldown[p] = 0;

    centroidX += rx;
    centroidY += ry;
  }

  centroidX = Math.trunc(centroidX / pCount) | 0;
  centroidY = Math.trunc(centroidY / pCount) | 0;

  const restoredEnemies = clampInt(slot.enemyCount, 0, state.config.maxEnemies);
  state.enemyCount = restoredEnemies;
  const empRadiusSq = REBOOT_EMP_RADIUS_Q10 * REBOOT_EMP_RADIUS_Q10;
  const maxBound = ARENA_MAX_COORD_Q10 - ARENA_MARGIN_Q10;

  for (let i = 0; i < restoredEnemies; i++) {
    let ex = slot.enemyPosX[i] ?? 0;
    let ey = slot.enemyPosY[i] ?? 0;
    const kind = slot.enemyKind[i] ?? 0;
    const tier = slot.enemyTier[i] ?? 0;
    const maxHp = computeEnemyMaxHp(kind, tier);
    const hp = clampInt(slot.enemyHp[i] ?? maxHp, 1, maxHp);

    // Apply radial Q10 EMP knockback away from squad centroid
    const dx = ex - centroidX;
    const dy = ey - centroidY;
    const dSq = distSq(dx, dy);
    if (dSq < empRadiusSq) {
      if (dSq === 0) {
        ex = clampInt(ex + REBOOT_EMP_PUSH_Q10, ARENA_MARGIN_Q10, maxBound);
      } else {
        const dist = isqrt(dSq);
        const pushMag = Math.max(
          1,
          Math.trunc(((REBOOT_EMP_RADIUS_Q10 - dist) * REBOOT_EMP_PUSH_Q10) / REBOOT_EMP_RADIUS_Q10),
        );
        scaleVecQ10(dx, dy, pushMag, state.sepForceScratch, 0);
        ex = clampInt(ex + (state.sepForceScratch[0] ?? 0), ARENA_MARGIN_Q10, maxBound);
        ey = clampInt(ey + (state.sepForceScratch[1] ?? 0), ARENA_MARGIN_Q10, maxBound);
      }
    }

    state.enemyPrevX[i] = ex;
    state.enemyPrevY[i] = ey;
    state.enemyPosX[i] = ex;
    state.enemyPosY[i] = ey;
    state.enemyHp[i] = hp;
    state.enemyMaxHp[i] = maxHp;
    state.enemyKind[i] = kind;
    state.enemyTier[i] = tier;
  }

  // Purge all projectiles cleanly
  state.projectileCount = 0;

  // Restore wave/surge pacing & PRNG stream (note: state.tick stays strictly monotonic!)
  state.waveClockTicks = slot.waveClockTicks | 0;
  state.surgeWave = slot.surgeWave | 0;
  state.nextSpawnTick = slot.nextSpawnTick | 0;
  state.prng.readFrom(slot.prngState, 0);

  state.matchStatus = MATCH_STATUS_ACTIVE;
  state.rebootCharges = Math.max(0, (state.rebootCharges | 0) - 1);
  state.totalReboots = (state.totalReboots + 1) | 0;
  state.lastRebootTick = state.tick | 0;
  state.worldVersion = (state.worldVersion + 1) | 0;

  rebuildEnemySpatialGrid(state);
  pushTickFx(
    state,
    FX_KIND_REBOOT_EMP,
    centroidX,
    centroidY,
    REBOOT_EMP_RADIUS_Q10,
    REBOOT_SHIELD_TICKS,
    slot.capturedTick,
  );
}
