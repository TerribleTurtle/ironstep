import {
  FX_STRIDE_I32,
  Prng,
  Q10_SCALE,
  Q10_SHIFT,
  clampInt,
  distSq,
  isqrt,
  mulQ10,
  nextHandleGen,
  scaleVecQ10,
} from '@terribleturtles/ironstep/sim';
import { SpatialGrid } from '@terribleturtles/ironstep/spatial';
import {
  CLIMAX_BOSS_SPAWN_TICKS,
  DRAFT_HISTORY_CAPACITY,
  ENEMY_AI_CHASE,
  ENEMY_FLAG_NONE,
  ENEMY_FLAG_REVERTED,
  ENEMY_KIND_NULL_MITE,
  ENEMY_TUNING_BY_KIND,
  FX_CRITICAL_RESERVED_SLOTS,
  FX_KIND_REBOOT_EMP,
  MATCH_STATUS_ACTIVE,
  MAX_PLAYER_COUNT,
  MAX_TICK_FX_EVENTS,
  PASSIVE_COUNT,
  REBOOT_EMP_PUSH_Q10,
  REBOOT_EMP_RADIUS_Q10,
  REBOOT_SHIELD_TICKS,
  RESTORE_PIN_SLOT_INDEX,
  RESTORE_ROLLING_SLOT_COUNT,
  RESTORE_TARGET_MIN_AGE_TICKS,
  RESTORE_TOTAL_SLOT_COUNT,
  WEAPON_COUNT,
  WORLD_MAX_COORD_Q10,
  WORLD_MIN_COORD_Q10,
  computeEnemyMaxHp,
  isCriticalFxKind,
} from './config.ts';
import type {
  MatchStatus,
  NullSwarmConfig,
  ResolvedStageLayoutId,
} from './config.ts';
import { clampAndSlideStagePos, resolveStageLayout } from './stage.ts';

/**
 * Single pre-allocated zero-GC restore checkpoint slot (`22,600 B` typed arrays at maxEnemies = 2048).
 * Total `4`-slot ring = `90,400 B` (`88.3 KB`, strictly `< 96 KB`!).
 * Stores exact `Int32` world anchor & runner coords + lossless `Int16` relative enemy Q10 offsets (`+/- 31.9` tiles).
 */
export interface SystemRestoreSlot {
  valid: boolean;
  isPin: boolean;
  capturedTick: number;
  waveClockTicks: number;
  surgeWave: number;
  nextSpawnTick: number;
  nextBossClockTicks: number;
  miniBossSpawned: boolean;
  climaxBossSpawned: boolean;
  enemyCount: number;
  anchorX: number;
  anchorY: number;
  readonly prngState: Uint32Array;
  readonly runnerPosX: Int32Array;
  readonly runnerPosY: Int32Array;
  readonly runnerHp: Int32Array;
  readonly runnerDashCooldown: Uint16Array;
  readonly enemyRelX: Int16Array;
  readonly enemyRelY: Int16Array;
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

/**
 * Pre-allocated cold-chunk byte cache for a single `SystemRestoreSlot`.
 * Avoids re-serializing unchanged 4-slot restore chunks on every 30 Hz rollback tick.
 */
export interface RestoreSlotColdChunk {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  byteLength: number;
  dirty: boolean;
}

export interface NullSwarmState {
  readonly config: NullSwarmConfig;
  readonly seed: number;
  readonly resolvedStageLayout: ResolvedStageLayoutId;
  readonly prng: Prng;
  readonly spatialGrid: SpatialGrid;
  readonly restoreRing: SystemRestoreRing;
  readonly restoreRingCache: readonly RestoreSlotColdChunk[];

  gridOriginX: number;
  gridOriginY: number;
  tick: number;
  branchId: number;
  worldVersion: number;
  waveClockTicks: number;
  surgeWave: number;
  nextSpawnTick: number;
  nextBossClockTicks: number;
  miniBossSpawned: boolean;
  climaxBossSpawned: boolean;
  climaxBossDefeated: boolean;
  bossDefeatedCount: number;
  matchStatus: MatchStatus;
  endlessMode: boolean;

  /** Last Supply Crate evolution/jackpot reveal metadata (pure integers, 0-GC). */
  lastCrateRevealTick: number;
  lastCrateRevealSlot: number;
  lastCrateRevealEvolvedWeapon: number;
  lastCrateRevealUpgradedCard: number;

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
  readonly runnerVelX: Int32Array;
  readonly runnerVelY: Int32Array;
  readonly runnerFacingX: Int16Array;
  readonly runnerFacingY: Int16Array;
  readonly runnerHp: Int32Array;
  readonly runnerMaxHp: Int32Array;
  readonly runnerHeldInput: Uint8Array;
  readonly runnerDashTicks: Uint16Array;
  readonly runnerDashCooldown: Uint16Array;
  readonly runnerInvulnTicks: Uint16Array;
  readonly runnerRebootShieldTicks: Uint16Array;
  readonly runnerLagShieldTicks: Uint16Array;
  readonly runnerLagShieldCooldown: Uint16Array;
  readonly runnerWeaponCooldown: Uint16Array; // Legacy alias kept synced with Pulse Shard cooldown
  readonly runnerWeaponCooldowns: Uint16Array; // MAX_PLAYER_COUNT * WEAPON_COUNT
  readonly runnerWeaponLevels: Uint8Array; // MAX_PLAYER_COUNT * WEAPON_COUNT
  readonly runnerWeaponOverclock: Uint16Array; // MAX_PLAYER_COUNT * WEAPON_COUNT
  readonly runnerWeaponEvolved: Uint8Array; // MAX_PLAYER_COUNT bitmask (bits 0..5)
  readonly runnerPassiveLevels: Uint16Array; // MAX_PLAYER_COUNT * PASSIVE_COUNT
  readonly runnerBladeAngle: Uint8Array; // 0..255 Q10 LUT angle
  readonly runnerUpgradeLevel: Uint16Array;
  readonly runnerDraftCursor: Uint16Array;
  readonly runnerPendingDrafts: Uint16Array;

  /** Enemies SoA (dense swap-remove `0 .. enemyCount - 1`). */
  enemyCount: number;
  readonly enemyPrevX: Int32Array;
  readonly enemyPrevY: Int32Array;
  readonly enemyPosX: Int32Array;
  readonly enemyPosY: Int32Array;
  readonly enemyGridX: Int32Array;
  readonly enemyGridY: Int32Array;
  readonly enemyHp: Int32Array;
  readonly enemyMaxHp: Int32Array;
  readonly enemyKind: Uint8Array;
  readonly enemyTier: Uint16Array;
  readonly enemySlowTicks: Uint16Array;
  readonly enemyActionTimer: Uint16Array;
  readonly enemyState: Uint8Array;
  readonly enemyLungeVx: Int32Array;
  readonly enemyLungeVy: Int32Array;
  readonly enemyBladeCooldown: Uint8Array;
  readonly enemyHitFlashTicks: Uint8Array;
  readonly enemyFlags: Uint8Array;

  /** Generational `(slot, gen)` `u32` handle pool for enemies (`0`-GC swap-remove safe). */
  readonly enemyHandleSlot: Uint16Array; // denseIdx -> hSlot
  readonly handleSlotToEnemy: Int16Array; // hSlot -> denseIdx (-1 if dead)
  readonly enemyActiveGen: Uint16Array; // hSlot -> live gen (1..65535) or 0 if dead (for isHandleAlive)
  readonly enemyLastGen: Uint16Array; // hSlot -> last assigned gen (never resets on death)
  readonly freeHandleSlots: Uint16Array; // O(1) free slot stack
  freeHandleTop: number;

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
  readonly projKind: Uint8Array;
  readonly projTargetHandle: Uint32Array;
  readonly projRadiusQ10: Uint16Array;
  readonly projFuseTicks: Uint16Array;

  /** Pickups SoA (dense swap-remove `0 .. pickupCount - 1`). */
  pickupCount: number;
  readonly pickupPrevX: Int32Array;
  readonly pickupPrevY: Int32Array;
  readonly pickupPosX: Int32Array;
  readonly pickupPosY: Int32Array;
  readonly pickupKind: Uint8Array;
  readonly pickupValue: Int32Array;
  readonly pickupTtl: Uint16Array;
  readonly pickupPullTicks: Uint8Array;

  /** Scratch buffers (`0` hot-path allocations). */
  readonly sepForceScratch: Int32Array;
  readonly queryScratch: Int32Array;
  readonly chainVisitedScratch: Int32Array;
  readonly handleScratch: Uint32Array;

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
    nextBossClockTicks: CLIMAX_BOSS_SPAWN_TICKS,
    miniBossSpawned: false,
    climaxBossSpawned: false,
    enemyCount: 0,
    anchorX: 0,
    anchorY: 0,
    prngState: new Uint32Array(4),
    runnerPosX: new Int32Array(MAX_PLAYER_COUNT),
    runnerPosY: new Int32Array(MAX_PLAYER_COUNT),
    runnerHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerDashCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    enemyRelX: new Int16Array(maxEnemies),
    enemyRelY: new Int16Array(maxEnemies),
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
    slot.enemyRelX.byteLength +
    slot.enemyRelY.byteLength +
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

/** Initialize the O(1) free handle stack in descending order so pop yields slot 0, 1, 2... */
export function resetEnemyHandlePool(
  state: NullSwarmState,
  preserveLastGen: boolean,
): void {
  const maxEnemies = state.config.maxEnemies;
  state.handleSlotToEnemy.fill(-1);
  state.enemyActiveGen.fill(0);
  if (!preserveLastGen) {
    state.enemyLastGen.fill(0);
  }
  for (let i = 0; i < maxEnemies; i++) {
    state.freeHandleSlots[i] = maxEnemies - 1 - i;
  }
  state.freeHandleTop = maxEnemies;
}

function createRestoreRingColdCache(maxEnemies: number): readonly RestoreSlotColdChunk[] {
  // Max bytes for a single serialized SystemRestoreSlot:
  // 1 (valid) + 48 (scalars+PRNG) + MAX_PLAYER_COUNT * 14 + maxEnemies * 11
  const maxSlotBytes = 1 + 48 + MAX_PLAYER_COUNT * 14 + maxEnemies * 11;
  const chunks: RestoreSlotColdChunk[] = [];
  for (let i = 0; i < RESTORE_TOTAL_SLOT_COUNT; i++) {
    const bytes = new Uint8Array(maxSlotBytes);
    chunks.push({
      bytes,
      view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      byteLength: 0,
      dirty: true,
    });
  }
  return chunks;
}

export function createNullSwarmState(
  seed: number,
  config: NullSwarmConfig,
): NullSwarmState {
  const maxEnemies = config.maxEnemies;
  const maxProjectiles = config.maxProjectiles;
  const maxPickups = config.maxPickups;

  const resolvedStageLayout = resolveStageLayout(seed >>> 0, config.stageLayout);

  const state: NullSwarmState = {
    config,
    seed: seed >>> 0,
    resolvedStageLayout,
    prng: new Prng(seed >>> 0),
    spatialGrid: new SpatialGrid(config.width, config.height, maxEnemies, Q10_SHIFT),
    restoreRing: createSystemRestoreRing(maxEnemies),
    restoreRingCache: createRestoreRingColdCache(maxEnemies),

    gridOriginX: -(config.width >> 1) << Q10_SHIFT,
    gridOriginY: -(config.height >> 1) << Q10_SHIFT,
    tick: 0,
    branchId: 0,
    worldVersion: 1,
    waveClockTicks: 0,
    surgeWave: 0,
    nextSpawnTick: 15,
    nextBossClockTicks: CLIMAX_BOSS_SPAWN_TICKS,
    miniBossSpawned: false,
    climaxBossSpawned: false,
    climaxBossDefeated: false,
    bossDefeatedCount: 0,
    matchStatus: MATCH_STATUS_ACTIVE,
    endlessMode: false,

    lastCrateRevealTick: -1,
    lastCrateRevealSlot: 0,
    lastCrateRevealEvolvedWeapon: -1,
    lastCrateRevealUpgradedCard: -1,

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
    runnerVelX: new Int32Array(MAX_PLAYER_COUNT),
    runnerVelY: new Int32Array(MAX_PLAYER_COUNT),
    runnerFacingX: new Int16Array(MAX_PLAYER_COUNT).fill(Q10_SCALE),
    runnerFacingY: new Int16Array(MAX_PLAYER_COUNT),
    runnerHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerMaxHp: new Int32Array(MAX_PLAYER_COUNT),
    runnerHeldInput: new Uint8Array(MAX_PLAYER_COUNT),
    runnerDashTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerDashCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    runnerInvulnTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerRebootShieldTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerLagShieldTicks: new Uint16Array(MAX_PLAYER_COUNT),
    runnerLagShieldCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    runnerWeaponCooldown: new Uint16Array(MAX_PLAYER_COUNT),
    runnerWeaponCooldowns: new Uint16Array(MAX_PLAYER_COUNT * WEAPON_COUNT),
    runnerWeaponLevels: new Uint8Array(MAX_PLAYER_COUNT * WEAPON_COUNT),
    runnerWeaponOverclock: new Uint16Array(MAX_PLAYER_COUNT * WEAPON_COUNT),
    runnerWeaponEvolved: new Uint8Array(MAX_PLAYER_COUNT),
    runnerPassiveLevels: new Uint16Array(MAX_PLAYER_COUNT * PASSIVE_COUNT),
    runnerBladeAngle: new Uint8Array(MAX_PLAYER_COUNT),
    runnerUpgradeLevel: new Uint16Array(MAX_PLAYER_COUNT),
    runnerDraftCursor: new Uint16Array(MAX_PLAYER_COUNT),
    runnerPendingDrafts: new Uint16Array(MAX_PLAYER_COUNT),

    enemyCount: 0,
    enemyPrevX: new Int32Array(maxEnemies),
    enemyPrevY: new Int32Array(maxEnemies),
    enemyPosX: new Int32Array(maxEnemies),
    enemyPosY: new Int32Array(maxEnemies),
    enemyGridX: new Int32Array(maxEnemies),
    enemyGridY: new Int32Array(maxEnemies),
    enemyHp: new Int32Array(maxEnemies),
    enemyMaxHp: new Int32Array(maxEnemies),
    enemyKind: new Uint8Array(maxEnemies),
    enemyTier: new Uint16Array(maxEnemies),
    enemySlowTicks: new Uint16Array(maxEnemies),
    enemyActionTimer: new Uint16Array(maxEnemies),
    enemyState: new Uint8Array(maxEnemies),
    enemyLungeVx: new Int32Array(maxEnemies),
    enemyLungeVy: new Int32Array(maxEnemies),
    enemyBladeCooldown: new Uint8Array(maxEnemies),
    enemyHitFlashTicks: new Uint8Array(maxEnemies),
    enemyFlags: new Uint8Array(maxEnemies),

    enemyHandleSlot: new Uint16Array(maxEnemies),
    handleSlotToEnemy: new Int16Array(maxEnemies),
    enemyActiveGen: new Uint16Array(maxEnemies),
    enemyLastGen: new Uint16Array(maxEnemies),
    freeHandleSlots: new Uint16Array(maxEnemies),
    freeHandleTop: maxEnemies,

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
    projKind: new Uint8Array(maxProjectiles),
    projTargetHandle: new Uint32Array(maxProjectiles),
    projRadiusQ10: new Uint16Array(maxProjectiles),
    projFuseTicks: new Uint16Array(maxProjectiles),

    pickupCount: 0,
    pickupPrevX: new Int32Array(maxPickups),
    pickupPrevY: new Int32Array(maxPickups),
    pickupPosX: new Int32Array(maxPickups),
    pickupPosY: new Int32Array(maxPickups),
    pickupKind: new Uint8Array(maxPickups),
    pickupValue: new Int32Array(maxPickups),
    pickupTtl: new Uint16Array(maxPickups),
    pickupPullTicks: new Uint8Array(maxPickups),

    sepForceScratch: new Int32Array(4),
    queryScratch: new Int32Array(64),
    chainVisitedScratch: new Int32Array(16),
    handleScratch: new Uint32Array(64),

    fxCount: 0,
    fxBuffer: new Int32Array(MAX_TICK_FX_EVENTS * FX_STRIDE_I32),
  };

  resetEnemyHandlePool(state, false);
  return state;
}

export function rebuildEnemySpatialGrid(state: NullSwarmState): void {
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
  const cx = alive > 0 ? (Math.trunc(sumX / alive) | 0) : (state.runnerPosX[0] ?? 0);
  const cy = alive > 0 ? (Math.trunc(sumY / alive) | 0) : (state.runnerPosY[0] ?? 0);

  const originX = (((cx >> Q10_SHIFT) - (state.config.width >> 1)) << Q10_SHIFT) | 0;
  const originY = (((cy >> Q10_SHIFT) - (state.config.height >> 1)) << Q10_SHIFT) | 0;
  state.gridOriginX = originX;
  state.gridOriginY = originY;

  const eCount = state.enemyCount;
  const enemyPosX = state.enemyPosX;
  const enemyPosY = state.enemyPosY;
  const enemyGridX = state.enemyGridX;
  const enemyGridY = state.enemyGridY;
  for (let i = 0; i < eCount; i++) {
    enemyGridX[i] = ((enemyPosX[i] ?? 0) - originX) | 0;
    enemyGridY[i] = ((enemyPosY[i] ?? 0) - originY) | 0;
  }

  state.spatialGrid.rebuild(enemyGridX, enemyGridY, eCount);
}

/** Query enemies within `radiusQ10` of world `(worldX, worldY)` using the sliding `SpatialGrid`. */
export function queryEnemiesInRadius(
  state: NullSwarmState,
  worldX: number,
  worldY: number,
  radiusQ10: number,
  outUnitIds: Int32Array,
  maxResults: number = outUnitIds.length,
  excludeUnitId = -1,
): number {
  return state.spatialGrid.queryRadius(
    (worldX - state.gridOriginX) | 0,
    (worldY - state.gridOriginY) | 0,
    radiusQ10,
    state.enemyGridX,
    state.enemyGridY,
    outUnitIds,
    maxResults,
    excludeUnitId,
  );
}

/** Find nearest enemy within `maxRadiusQ10` of world `(worldX, worldY)` using the sliding `SpatialGrid`. */
export function findNearestEnemy(
  state: NullSwarmState,
  worldX: number,
  worldY: number,
  maxRadiusQ10: number,
  excludeUnitId = -1,
  predicate?: (unitId: number) => boolean,
): number {
  return state.spatialGrid.findNearest(
    (worldX - state.gridOriginX) | 0,
    (worldY - state.gridOriginY) | 0,
    maxRadiusQ10,
    state.enemyGridX,
    state.enemyGridY,
    excludeUnitId,
    predicate,
  );
}

/** Compute separation force for dense enemy `enemyIdx` using the sliding `SpatialGrid`. */
export function computeEnemySeparation(
  state: NullSwarmState,
  enemyIdx: number,
  sepRadiusQ10: number,
  maxNeighbors: number,
  outForce: Int32Array,
  outOffset = 0,
): number {
  return state.spatialGrid.computeSeparationQ10(
    enemyIdx,
    state.enemyGridX,
    state.enemyGridY,
    sepRadiusQ10,
    maxNeighbors,
    outForce,
    outOffset,
  );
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
  const cap = isCriticalFxKind(kind)
    ? MAX_TICK_FX_EVENTS
    : MAX_TICK_FX_EVENTS - FX_CRITICAL_RESERVED_SLOTS;
  if (state.fxCount >= cap) {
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
  slot.nextBossClockTicks = state.nextBossClockTicks | 0;
  slot.miniBossSpawned = state.miniBossSpawned;
  slot.climaxBossSpawned = state.climaxBossSpawned;
  slot.enemyCount = state.enemyCount | 0;
  state.prng.writeTo(slot.prngState, 0);

  const pCount = state.config.playerCount;
  let sumX = 0;
  let sumY = 0;
  let alive = 0;
  for (let p = 0; p < pCount; p++) {
    const rx = clampInt(state.runnerPosX[p] ?? 0, WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    const ry = clampInt(state.runnerPosY[p] ?? 0, WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    slot.runnerPosX[p] = rx;
    slot.runnerPosY[p] = ry;
    slot.runnerHp[p] = state.runnerHp[p] ?? 0;
    slot.runnerDashCooldown[p] = state.runnerDashCooldown[p] ?? 0;
    if ((state.runnerHp[p] ?? 0) > 0) {
      sumX += rx;
      sumY += ry;
      alive++;
    }
  }

  const anchorX = alive > 0 ? (Math.trunc(sumX / alive) | 0) : (slot.runnerPosX[0] ?? 0);
  const anchorY = alive > 0 ? (Math.trunc(sumY / alive) | 0) : (slot.runnerPosY[0] ?? 0);
  slot.anchorX = anchorX;
  slot.anchorY = anchorY;

  const eCount = state.enemyCount;
  for (let i = 0; i < eCount; i++) {
    slot.enemyRelX[i] = clampInt((state.enemyPosX[i] ?? 0) - anchorX, -32_767, 32_767);
    slot.enemyRelY[i] = clampInt((state.enemyPosY[i] ?? 0) - anchorY, -32_767, 32_767);
    slot.enemyHp[i] = state.enemyHp[i] ?? 0;
    slot.enemyKind[i] = state.enemyKind[i] ?? 0;
    slot.enemyTier[i] = state.enemyTier[i] ?? 0;
  }

  if (!asPin) {
    ring.rollingWriteCursor = (ring.rollingWriteCursor + 1) % RESTORE_ROLLING_SLOT_COUNT;
  }
  const cacheChunk = state.restoreRingCache[slotIndex];
  if (cacheChunk !== undefined) {
    cacheChunk.dirty = true;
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
 * - Restores runner positions/HP/cooldowns, enemy swarm SoA, wave/boss clock, and PRNG state from `slot`.
 * - Purges all active projectiles and uncollected pickups; marks reverted enemies `ENEMY_FLAG_REVERTED` (no XP re-farming).
 * - Preserves `teamXp`, `teamLevel`, all weapon/passive levels, `runnerDraftCursor`, `runnerPendingDrafts`,
 *   `draftHistory`, `totalKills`, `bossDefeatedCount`, `endlessMode`, and monotonic `state.tick`.
 * - Grants `45` ticks (`1.5 s`) of Reboot Shield invulnerability and fires a radial Q10 EMP knockback.
 */
export function applySystemRestore(
  state: NullSwarmState,
  slot: SystemRestoreSlot,
): void {
  const pCount = state.config.playerCount;

  for (let p = 0; p < pCount; p++) {
    const rx = clampInt(slot.runnerPosX[p] ?? 0, WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    const ry = clampInt(slot.runnerPosY[p] ?? 0, WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    const maxHp = state.runnerMaxHp[p] ?? state.config.startingHp;
    const restoredHp = clampInt(slot.runnerHp[p] ?? maxHp, 1, maxHp);

    state.runnerPrevX[p] = rx;
    state.runnerPrevY[p] = ry;
    state.runnerPosX[p] = rx;
    state.runnerPosY[p] = ry;
    state.runnerVelX[p] = 0;
    state.runnerVelY[p] = 0;
    state.runnerHp[p] = restoredHp;
    state.runnerDashTicks[p] = 0;
    state.runnerDashCooldown[p] = slot.runnerDashCooldown[p] ?? 0;
    state.runnerInvulnTicks[p] = 0;
    state.runnerRebootShieldTicks[p] = REBOOT_SHIELD_TICKS;
    state.runnerWeaponCooldown[p] = 0;
    const wBase = p * WEAPON_COUNT;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      state.runnerWeaponCooldowns[wBase + w] = 0;
    }
  }

  // Rebuild enemy handle pool preserving lastGen so pre-rollback handles are always stale
  resetEnemyHandlePool(state, true);

  const restoredEnemies = clampInt(slot.enemyCount, 0, state.config.maxEnemies);
  state.enemyCount = restoredEnemies;
  const empRadiusSq = REBOOT_EMP_RADIUS_Q10 * REBOOT_EMP_RADIUS_Q10;
  const anchorX = slot.anchorX | 0;
  const anchorY = slot.anchorY | 0;
  const layout = state.resolvedStageLayout;

  for (let i = 0; i < restoredEnemies; i++) {
    let ex = (anchorX + (slot.enemyRelX[i] ?? 0)) | 0;
    let ey = (anchorY + (slot.enemyRelY[i] ?? 0)) | 0;
    const kind = slot.enemyKind[i] ?? ENEMY_KIND_NULL_MITE;
    const tier = slot.enemyTier[i] ?? 0;
    const def = ENEMY_TUNING_BY_KIND[kind] ?? ENEMY_TUNING_BY_KIND[ENEMY_KIND_NULL_MITE];
    const maxHp = computeEnemyMaxHp(kind, tier);
    const hp = clampInt(slot.enemyHp[i] ?? maxHp, 1, maxHp);

    // Apply per-runner radial Q10 EMP knockback away from the nearest restored runner
    let nearestP = 0;
    let nearestDSq = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < pCount; p++) {
      const dxp = ex - (state.runnerPosX[p] ?? 0);
      const dyp = ey - (state.runnerPosY[p] ?? 0);
      const dSq = distSq(dxp, dyp);
      if (dSq < nearestDSq) {
        nearestDSq = dSq;
        nearestP = p;
      }
    }

    if (nearestDSq < empRadiusSq) {
      const rx = state.runnerPosX[nearestP] ?? 0;
      const ry = state.runnerPosY[nearestP] ?? 0;
      const dx = ex - rx;
      const dy = ey - ry;
      const scaledPush = Math.max(1, mulQ10(REBOOT_EMP_PUSH_Q10, def.empPushResistQ10));
      if (nearestDSq === 0) {
        ex = (ex + scaledPush) | 0;
      } else {
        const dist = isqrt(nearestDSq);
        const pushMag = Math.max(
          1,
          Math.trunc(((REBOOT_EMP_RADIUS_Q10 - dist) * scaledPush) / REBOOT_EMP_RADIUS_Q10),
        );
        scaleVecQ10(dx, dy, pushMag, state.sepForceScratch, 0);
        ex = (ex + (state.sepForceScratch[0] ?? 0)) | 0;
        ey = (ey + (state.sepForceScratch[1] ?? 0)) | 0;
      }
    }

    clampAndSlideStagePos(
      state.seed,
      layout,
      ex,
      ey,
      def.collisionRadiusQ10,
      state.sepForceScratch,
      0,
    );
    ex = state.sepForceScratch[0] ?? ex;
    ey = state.sepForceScratch[1] ?? ey;

    // Pop deterministic handle slot and bump generation
    const hSlot = state.freeHandleSlots[--state.freeHandleTop] ?? i;
    const nextGen = nextHandleGen(state.enemyLastGen[hSlot] ?? 0);
    state.enemyLastGen[hSlot] = nextGen;
    state.enemyActiveGen[hSlot] = nextGen;
    state.enemyHandleSlot[i] = hSlot;
    state.handleSlotToEnemy[hSlot] = i;

    state.enemyPrevX[i] = ex;
    state.enemyPrevY[i] = ey;
    state.enemyPosX[i] = ex;
    state.enemyPosY[i] = ey;
    state.enemyHp[i] = hp;
    state.enemyMaxHp[i] = maxHp;
    state.enemyKind[i] = kind;
    state.enemyTier[i] = tier;
    state.enemySlowTicks[i] = 0;
    state.enemyActionTimer[i] = 0;
    state.enemyState[i] = ENEMY_AI_CHASE;
    state.enemyLungeVx[i] = 0;
    state.enemyLungeVy[i] = 0;
    state.enemyBladeCooldown[i] = 0;
    state.enemyHitFlashTicks[i] = 0;
    state.enemyFlags[i] = ENEMY_FLAG_REVERTED;
  }

  // Purge all projectiles and uncollected pickups cleanly (0 XP re-farming)
  state.projectileCount = 0;
  state.pickupCount = 0;

  // Restore wave/surge/boss pacing & PRNG stream (note: state.tick stays strictly monotonic!)
  state.waveClockTicks = slot.waveClockTicks | 0;
  state.surgeWave = slot.surgeWave | 0;
  state.nextSpawnTick = slot.nextSpawnTick | 0;
  state.nextBossClockTicks = slot.nextBossClockTicks | 0;
  state.miniBossSpawned = slot.miniBossSpawned;
  state.climaxBossSpawned = slot.climaxBossSpawned;
  state.prng.readFrom(slot.prngState, 0);

  state.matchStatus = MATCH_STATUS_ACTIVE;
  state.rebootCharges = Math.max(0, (state.rebootCharges | 0) - 1);
  state.totalReboots = (state.totalReboots + 1) | 0;
  state.lastRebootTick = state.tick | 0;
  state.worldVersion = (state.worldVersion + 1) | 0;

  rebuildEnemySpatialGrid(state);
  // Emit an EMP shockwave FX ring around EVERY runner's restored position
  for (let p = 0; p < pCount; p++) {
    pushTickFx(
      state,
      FX_KIND_REBOOT_EMP,
      state.runnerPosX[p] ?? 0,
      state.runnerPosY[p] ?? 0,
      REBOOT_EMP_RADIUS_Q10,
      REBOOT_SHIELD_TICKS,
      slot.capturedTick,
    );
  }
}

/** Clear reverted flag helper (exported for tests & clean state transitions). */
export function clearEnemyFlags(state: NullSwarmState, idx: number): void {
  state.enemyFlags[idx] = ENEMY_FLAG_NONE;
}
