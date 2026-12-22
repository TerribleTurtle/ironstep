import { BinaryReader, clampInt } from '@terribleturtles/ironstep/sim';
import {
  NULLSWARM_CONFIG_BYTE_LENGTH,
  isValidSemver,
  nullSwarmConfigsEqual,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  DEFAULT_MAX_ENEMIES,
  DRAFT_HISTORY_CAPACITY,
  ENEMY_KIND_COUNT,
  MAX_REBOOT_CHARGES,
  PASSIVE_COUNT,
  PICKUP_KIND_COUNT,
  PROJ_KIND_COUNT,
  RESTORE_PIN_SLOT_INDEX,
  RESTORE_ROLLING_SLOT_COUNT,
  RESTORE_TOTAL_SLOT_COUNT,
  SIM_VERSION,
  WEAPON_COUNT,
  WEAPON_MAX_LEVEL,
  WEAPON_PULSE_SHARD,
  WORLD_MAX_COORD_Q10,
  WORLD_MIN_COORD_Q10,
  computeEnemyMaxHp,
  isValidMatchStatus,
} from './config.ts';
import type { MatchStatus, NullSwarmConfig } from './config.ts';
import {
  createNullSwarmState,
  rebuildEnemySpatialGrid,
  resetTickFx,
} from './state.ts';
import type {
  NullSwarmState,
  RestoreSlotColdChunk,
  SystemRestoreSlot,
} from './state.ts';

/** Snapshot magic "NSS4" (Null Swarm Snapshot v4) in little-endian u32. */
export const SNAPSHOT_MAGIC = 0x3453534e as const;
export const SNAPSHOT_FORMAT_VERSION = 4 as const;
export const SNAPSHOT_PAYLOAD_FLAG_RAW_FULL = 0 as const;

const SNAPSHOT_MAX_VERSION_LEN = 64 as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const SIM_VERSION_BYTES = TEXT_ENCODER.encode(SIM_VERSION);

/** Reusable zero-GC scratch arrays for in-place snapshot validation/serialization. */
const SEEN_FREE_SCRATCH = new Uint8Array(DEFAULT_MAX_ENEMIES);
const CONFIG_COMPARE_SCRATCH = new Uint8Array(NULLSWARM_CONFIG_BYTE_LENGTH);

function readI16LE(reader: BinaryReader): number {
  const u = reader.readU16LE();
  return u >= 0x8000 ? u - 0x10000 : u;
}

function readBoolByte(reader: BinaryReader, label: string): boolean {
  const raw = reader.readByte();
  if (raw !== 0 && raw !== 1) {
    throw new RangeError(`Invalid boolean flag "${label}" in snapshot: ${raw}`);
  }
  return raw === 1;
}

function bytesRangeEqual(
  src: Uint8Array,
  srcOffset: number,
  cached: Uint8Array,
  byteLength: number,
): boolean {
  if (srcOffset + byteLength > src.byteLength) {
    return false;
  }
  for (let i = 0; i < byteLength; i++) {
    if (src[srcOffset + i] !== cached[i]) {
      return false;
    }
  }
  return true;
}

export interface NullSwarmSnapshotHeaderInfo {
  readonly magic: number;
  readonly formatVersion: number;
  readonly payloadFlags: number;
  readonly simVersion: string;
  readonly seed: number;
  readonly tick: number;
  readonly branchId: number;
  readonly config: NullSwarmConfig;
  readonly matchStatus: MatchStatus;
  readonly enemyCount: number;
  readonly projectileCount: number;
  readonly pickupCount: number;
}

/**
 * Exact upper-bound byte size for a serialized `NullSwarmState` under `config`.
 * Used by `RollbackSnapshotRing` to pre-allocate zero-GC POD snapshot slots.
 */
export function getMaxNullSwarmSnapshotByteLength(
  config: NullSwarmConfig,
): number {
  const headerBytes = 75 + SIM_VERSION_BYTES.byteLength;
  const scalarBytes = 211;
  const runnerBytes = config.playerCount * 95;
  const enemyBytes = config.maxEnemies * 45;
  const handlePoolBytes = config.maxEnemies * 4 + 2;
  const projectileBytes = config.maxProjectiles * 40;
  const pickupBytes = config.maxPickups * 24;
  const restoreSlotMaxBytes =
    1 + 48 + config.playerCount * 14 + config.maxEnemies * 11;
  const restoreRingBytes = 1 + RESTORE_TOTAL_SLOT_COUNT * restoreSlotMaxBytes;
  return (
    headerBytes +
    scalarBytes +
    runnerBytes +
    enemyBytes +
    handlePoolBytes +
    projectileBytes +
    pickupBytes +
    restoreRingBytes
  );
}

function serializeRestoreSlotToCache(
  slot: SystemRestoreSlot | undefined,
  pCount: number,
  chunk: RestoreSlotColdChunk,
): number {
  const buf = chunk.bytes;
  const view = chunk.view;
  if (slot === undefined || !slot.valid) {
    buf[0] = 0;
    chunk.byteLength = 1;
    chunk.dirty = false;
    return 1;
  }

  let off = 0;
  buf[off++] = 1;
  view.setUint32(off, slot.capturedTick >>> 0, true);
  off += 4;
  view.setInt32(off, slot.waveClockTicks | 0, true);
  off += 4;
  view.setInt32(off, slot.surgeWave | 0, true);
  off += 4;
  view.setInt32(off, slot.nextSpawnTick | 0, true);
  off += 4;
  view.setInt32(off, slot.nextBossClockTicks | 0, true);
  off += 4;
  buf[off++] = slot.miniBossSpawned ? 1 : 0;
  buf[off++] = slot.climaxBossSpawned ? 1 : 0;
  view.setUint16(off, slot.enemyCount & 0xffff, true);
  off += 2;
  view.setInt32(off, slot.anchorX | 0, true);
  off += 4;
  view.setInt32(off, slot.anchorY | 0, true);
  off += 4;
  view.setUint32(off, (slot.prngState[0] ?? 0) >>> 0, true);
  off += 4;
  view.setUint32(off, (slot.prngState[1] ?? 0) >>> 0, true);
  off += 4;
  view.setUint32(off, (slot.prngState[2] ?? 0) >>> 0, true);
  off += 4;
  view.setUint32(off, (slot.prngState[3] ?? 0) >>> 0, true);
  off += 4;

  for (let p = 0; p < pCount; p++) {
    view.setInt32(off, (slot.runnerPosX[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (slot.runnerPosY[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (slot.runnerHp[p] ?? 0) | 0, true);
    off += 4;
    view.setUint16(off, (slot.runnerDashCooldown[p] ?? 0) & 0xffff, true);
    off += 2;
  }

  for (let i = 0; i < slot.enemyCount; i++) {
    view.setInt16(off, (slot.enemyRelX[i] ?? 0) | 0, true);
    off += 2;
    view.setInt16(off, (slot.enemyRelY[i] ?? 0) | 0, true);
    off += 2;
    view.setInt32(off, (slot.enemyHp[i] ?? 0) | 0, true);
    off += 4;
    buf[off++] = (slot.enemyKind[i] ?? 0) & 0xff;
    view.setUint16(off, (slot.enemyTier[i] ?? 0) & 0xffff, true);
    off += 2;
  }

  chunk.byteLength = off;
  chunk.dirty = false;
  return off;
}

/**
 * Zero-GC serialization of full `NullSwarmState` directly into a caller-supplied `dest` buffer.
 * Reuses pre-serialized `SystemRestoreRing` cold chunks (`TypedArray.set` memcpy) whenever
 * a restore slot has not changed since the last capture or deserialize.
 */
export function serializeNullSwarmStateInto(
  state: NullSwarmState,
  dest: Uint8Array,
): number {
  const maxBytes = getMaxNullSwarmSnapshotByteLength(state.config);
  if (dest.byteLength < maxBytes) {
    throw new RangeError(
      `serializeNullSwarmStateInto dest too small: ${dest.byteLength} < ${maxBytes}`,
    );
  }

  const view = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
  let off = 0;

  view.setUint32(off, SNAPSHOT_MAGIC, true);
  off += 4;
  view.setUint16(off, SNAPSHOT_FORMAT_VERSION, true);
  off += 2;
  view.setUint16(off, SIM_VERSION_BYTES.byteLength, true);
  off += 2;
  view.setUint16(off, SNAPSHOT_PAYLOAD_FLAG_RAW_FULL, true);
  off += 2;
  view.setUint16(off, 0, true); // reserved
  off += 2;
  dest.set(SIM_VERSION_BYTES, off);
  off += SIM_VERSION_BYTES.byteLength;
  writeNullSwarmConfigLE(state.config, dest, off);
  off += NULLSWARM_CONFIG_BYTE_LENGTH;

  view.setUint32(off, state.seed >>> 0, true);
  off += 4;
  view.setUint32(off, state.tick >>> 0, true);
  off += 4;
  view.setUint32(off, state.branchId >>> 0, true);
  off += 4;
  dest[off++] = state.matchStatus & 0xff;
  view.setUint16(off, state.enemyCount & 0xffff, true);
  off += 2;
  view.setUint16(off, state.projectileCount & 0xffff, true);
  off += 2;
  view.setUint16(off, state.pickupCount & 0xffff, true);
  off += 2;

  // Core scalars, boss cadence & persistent progression
  view.setInt32(off, state.worldVersion | 0, true);
  off += 4;
  view.setInt32(off, state.waveClockTicks | 0, true);
  off += 4;
  view.setInt32(off, state.surgeWave | 0, true);
  off += 4;
  view.setInt32(off, state.nextSpawnTick | 0, true);
  off += 4;
  view.setInt32(off, state.nextBossClockTicks | 0, true);
  off += 4;
  dest[off++] = state.miniBossSpawned ? 1 : 0;
  dest[off++] = state.climaxBossSpawned ? 1 : 0;
  dest[off++] = state.climaxBossDefeated ? 1 : 0;
  view.setInt32(off, state.bossDefeatedCount | 0, true);
  off += 4;
  dest[off++] = state.endlessMode ? 1 : 0;
  view.setInt32(off, state.lastCrateRevealTick | 0, true);
  off += 4;
  dest[off++] = state.lastCrateRevealSlot & 0xff;
  view.setInt32(off, state.lastCrateRevealEvolvedWeapon | 0, true);
  off += 4;
  view.setInt32(off, state.lastCrateRevealUpgradedCard | 0, true);
  off += 4;
  view.setInt32(off, state.teamXp | 0, true);
  off += 4;
  view.setInt32(off, state.teamLevel | 0, true);
  off += 4;
  view.setInt32(off, state.rebootCharges | 0, true);
  off += 4;
  view.setInt32(off, state.totalKills | 0, true);
  off += 4;
  view.setInt32(off, state.totalReboots | 0, true);
  off += 4;
  view.setInt32(off, state.lastRebootTick | 0, true);
  off += 4;

  const [s0, s1, s2, s3] = state.prng.getState();
  view.setUint32(off, s0 >>> 0, true);
  off += 4;
  view.setUint32(off, s1 >>> 0, true);
  off += 4;
  view.setUint32(off, s2 >>> 0, true);
  off += 4;
  view.setUint32(off, s3 >>> 0, true);
  off += 4;

  view.setUint16(off, state.draftHistoryCount & 0xffff, true);
  off += 2;
  for (let i = 0; i < state.draftHistoryCount; i++) {
    dest[off++] = state.draftHistory[i] ?? 0;
  }

  // Runners SoA (with velocity, facing, Lag-Shield + cooldown, 6 weapons + 4 passives + draft cursor)
  const pCount = state.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    view.setInt32(off, (state.runnerPrevX[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerPrevY[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerPosX[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerPosY[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerVelX[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerVelY[p] ?? 0) | 0, true);
    off += 4;
    view.setInt16(off, (state.runnerFacingX[p] ?? 1024) | 0, true);
    off += 2;
    view.setInt16(off, (state.runnerFacingY[p] ?? 0) | 0, true);
    off += 2;
    view.setInt32(off, (state.runnerHp[p] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.runnerMaxHp[p] ?? 0) | 0, true);
    off += 4;
    dest[off++] = (state.runnerHeldInput[p] ?? 0) & 0xff;
    view.setUint16(off, (state.runnerDashTicks[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerDashCooldown[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerInvulnTicks[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerRebootShieldTicks[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerLagShieldTicks[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerLagShieldCooldown[p] ?? 0) & 0xffff, true);
    off += 2;
    dest[off++] = (state.runnerBladeAngle[p] ?? 0) & 0xff;
    view.setUint16(off, (state.runnerUpgradeLevel[p] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerDraftCursor[p] ?? 1) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.runnerPendingDrafts[p] ?? 0) & 0xffff, true);
    off += 2;
    dest[off++] = (state.runnerWeaponEvolved[p] ?? 0) & 0xff;

    const wBase = p * WEAPON_COUNT;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      dest[off++] = (state.runnerWeaponLevels[wBase + w] ?? 0) & 0xff;
      view.setUint16(off, (state.runnerWeaponOverclock[wBase + w] ?? 0) & 0xffff, true);
      off += 2;
      view.setUint16(off, (state.runnerWeaponCooldowns[wBase + w] ?? 0) & 0xffff, true);
      off += 2;
    }

    const pBase = p * PASSIVE_COUNT;
    for (let k = 0; k < PASSIVE_COUNT; k++) {
      view.setUint16(off, (state.runnerPassiveLevels[pBase + k] ?? 0) & 0xffff, true);
      off += 2;
    }
  }

  // Enemies SoA
  for (let i = 0; i < state.enemyCount; i++) {
    view.setInt32(off, (state.enemyPrevX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyPrevY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyPosX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyPosY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyHp[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyMaxHp[i] ?? 0) | 0, true);
    off += 4;
    dest[off++] = (state.enemyKind[i] ?? 0) & 0xff;
    view.setUint16(off, (state.enemyTier[i] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.enemySlowTicks[i] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.enemyActionTimer[i] ?? 0) & 0xffff, true);
    off += 2;
    dest[off++] = (state.enemyState[i] ?? 0) & 0xff;
    view.setInt32(off, (state.enemyLungeVx[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.enemyLungeVy[i] ?? 0) | 0, true);
    off += 4;
    dest[off++] = (state.enemyBladeCooldown[i] ?? 0) & 0xff;
    dest[off++] = (state.enemyHitFlashTicks[i] ?? 0) & 0xff;
    dest[off++] = (state.enemyFlags[i] ?? 0) & 0xff;
    view.setUint16(off, (state.enemyHandleSlot[i] ?? 0) & 0xffff, true);
    off += 2;
  }

  // Generational Enemy Handle Pool
  const maxEnemies = state.config.maxEnemies;
  for (let s = 0; s < maxEnemies; s++) {
    view.setUint16(off, (state.enemyLastGen[s] ?? 0) & 0xffff, true);
    off += 2;
  }
  view.setUint16(off, state.freeHandleTop & 0xffff, true);
  off += 2;
  for (let i = 0; i < state.freeHandleTop; i++) {
    view.setUint16(off, (state.freeHandleSlots[i] ?? 0) & 0xffff, true);
    off += 2;
  }

  // Projectiles SoA
  for (let i = 0; i < state.projectileCount; i++) {
    view.setInt32(off, (state.projPrevX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projPrevY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projPosX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projPosY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projVelX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projVelY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.projDamage[i] ?? 0) | 0, true);
    off += 4;
    view.setUint16(off, (state.projTtl[i] ?? 0) & 0xffff, true);
    off += 2;
    dest[off++] = (state.projOwner[i] ?? 0) & 0xff;
    dest[off++] = (state.projKind[i] ?? 0) & 0xff;
    view.setUint32(off, (state.projTargetHandle[i] ?? 0) >>> 0, true);
    off += 4;
    view.setUint16(off, (state.projRadiusQ10[i] ?? 0) & 0xffff, true);
    off += 2;
    view.setUint16(off, (state.projFuseTicks[i] ?? 0) & 0xffff, true);
    off += 2;
  }

  // Pickups SoA
  for (let i = 0; i < state.pickupCount; i++) {
    view.setInt32(off, (state.pickupPrevX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.pickupPrevY[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.pickupPosX[i] ?? 0) | 0, true);
    off += 4;
    view.setInt32(off, (state.pickupPosY[i] ?? 0) | 0, true);
    off += 4;
    dest[off++] = (state.pickupKind[i] ?? 0) & 0xff;
    view.setInt32(off, (state.pickupValue[i] ?? 0) | 0, true);
    off += 4;
    view.setUint16(off, (state.pickupTtl[i] ?? 0) & 0xffff, true);
    off += 2;
    dest[off++] = (state.pickupPullTicks[i] ?? 0) & 0xff;
  }

  // Authoritative SystemRestoreRing (cold-chunk cached per slot)
  dest[off++] = state.restoreRing.rollingWriteCursor & 0xff;
  for (let s = 0; s < RESTORE_TOTAL_SLOT_COUNT; s++) {
    const slot = state.restoreRing.slots[s];
    const chunk = state.restoreRingCache[s];
    if (chunk !== undefined) {
      if (chunk.dirty || chunk.byteLength === 0) {
        serializeRestoreSlotToCache(slot, pCount, chunk);
      }
      dest.set(chunk.bytes.subarray(0, chunk.byteLength), off);
      off += chunk.byteLength;
    }
  }

  return off;
}

function readHeaderPrefix(
  bytes: Uint8Array,
  expectedSimVersion?: string,
): {
  readonly header: NullSwarmSnapshotHeaderInfo;
  readonly reader: BinaryReader;
} {
  if (bytes.byteLength < 12 + NULLSWARM_CONFIG_BYTE_LENGTH) {
    throw new RangeError(
      `Null Swarm snapshot truncated: ${bytes.byteLength} bytes`,
    );
  }
  const reader = new BinaryReader(bytes);
  const magic = reader.readU32LE();
  if (magic !== SNAPSHOT_MAGIC) {
    throw new RangeError(
      `Invalid Null Swarm snapshot magic: 0x${magic.toString(16)}`,
    );
  }
  const formatVersion = reader.readU16LE();
  if (formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new RangeError(
      `Unsupported Null Swarm snapshot format version: ${formatVersion} (expected ${SNAPSHOT_FORMAT_VERSION})`,
    );
  }
  const versionLen = reader.readU16LE();
  if (versionLen === 0 || versionLen > SNAPSHOT_MAX_VERSION_LEN) {
    throw new RangeError(
      `Invalid Null Swarm snapshot simVersion byte length: ${versionLen}`,
    );
  }
  const payloadFlags = reader.readU16LE();
  if (payloadFlags !== SNAPSHOT_PAYLOAD_FLAG_RAW_FULL) {
    throw new RangeError(
      `Unsupported Null Swarm snapshot payloadFlags: 0x${payloadFlags.toString(16)}`,
    );
  }
  const reserved = reader.readU16LE();
  if (reserved !== 0) {
    throw new RangeError(
      `Non-zero reserved field in Null Swarm snapshot header: 0x${reserved.toString(16)}`,
    );
  }

  const versionBytes = reader.readBytes(versionLen);
  let simVersion: string;
  try {
    simVersion = TEXT_DECODER.decode(versionBytes);
  } catch {
    throw new RangeError('Invalid UTF-8 simVersion in Null Swarm snapshot');
  }
  if (!isValidSemver(simVersion)) {
    throw new RangeError(`Invalid semver in Null Swarm snapshot: "${simVersion}"`);
  }
  if (expectedSimVersion !== undefined && simVersion !== expectedSimVersion) {
    throw new RangeError(
      `Null Swarm snapshot simVersion mismatch: got "${simVersion}", expected "${expectedSimVersion}"`,
    );
  }

  const configBytes = reader.readBytes(NULLSWARM_CONFIG_BYTE_LENGTH);
  const config = readNullSwarmConfigLE(configBytes);

  const seed = reader.readU32LE();
  const tick = reader.readU32LE();
  const branchId = reader.readU32LE();
  const rawMatchStatus = reader.readByte();
  if (!isValidMatchStatus(rawMatchStatus)) {
    throw new RangeError(`Invalid matchStatus in Null Swarm snapshot: ${rawMatchStatus}`);
  }
  const enemyCount = reader.readU16LE();
  if (enemyCount > config.maxEnemies) {
    throw new RangeError(
      `Snapshot enemyCount ${enemyCount} exceeds maxEnemies ${config.maxEnemies}`,
    );
  }
  const projectileCount = reader.readU16LE();
  if (projectileCount > config.maxProjectiles) {
    throw new RangeError(
      `Snapshot projectileCount ${projectileCount} exceeds maxProjectiles ${config.maxProjectiles}`,
    );
  }
  const pickupCount = reader.readU16LE();
  if (pickupCount > config.maxPickups) {
    throw new RangeError(
      `Snapshot pickupCount ${pickupCount} exceeds maxPickups ${config.maxPickups}`,
    );
  }

  return {
    header: {
      magic,
      formatVersion,
      payloadFlags,
      simVersion,
      seed,
      tick,
      branchId,
      config,
      matchStatus: rawMatchStatus,
      enemyCount,
      projectileCount,
      pickupCount,
    },
    reader,
  };
}

/** Validate and inspect Null Swarm Snapshot v4 header (for LockstepRoomDO ingress checks). */
export function inspectNullSwarmSnapshotHeader(
  bytes: Uint8Array,
  expectedSimVersion: string = SIM_VERSION,
): NullSwarmSnapshotHeaderInfo {
  const { header } = readHeaderPrefix(bytes, expectedSimVersion);
  return header;
}

/** Serialize full authoritative NullSwarmState into Snapshot v4 binary (bit-exact with `serializeNullSwarmStateInto`). */
export function serializeNullSwarmState(state: NullSwarmState): Uint8Array {
  const buf = new Uint8Array(getMaxNullSwarmSnapshotByteLength(state.config));
  const written = serializeNullSwarmStateInto(state, buf);
  return buf.slice(0, written);
}

function readStateBodyInto(
  state: NullSwarmState,
  bytes: Uint8Array,
  reader: BinaryReader,
  tick: number,
  branchId: number,
  matchStatus: MatchStatus,
  enemyCount: number,
  projectileCount: number,
  pickupCount: number,
): void {
  state.tick = tick >>> 0;
  state.branchId = branchId >>> 0;
  state.matchStatus = matchStatus;
  state.enemyCount = enemyCount;
  state.projectileCount = projectileCount;
  state.pickupCount = pickupCount;

  state.worldVersion = reader.readI32LE();
  state.waveClockTicks = reader.readI32LE();
  state.surgeWave = reader.readI32LE();
  state.nextSpawnTick = reader.readI32LE();
  state.nextBossClockTicks = reader.readI32LE();
  state.miniBossSpawned = readBoolByte(reader, 'miniBossSpawned');
  state.climaxBossSpawned = readBoolByte(reader, 'climaxBossSpawned');
  state.climaxBossDefeated = readBoolByte(reader, 'climaxBossDefeated');
  state.bossDefeatedCount = Math.max(0, reader.readI32LE());
  state.endlessMode = readBoolByte(reader, 'endlessMode');
  state.lastCrateRevealTick = reader.readI32LE();
  state.lastCrateRevealSlot = reader.readByte();
  state.lastCrateRevealEvolvedWeapon = reader.readI32LE();
  state.lastCrateRevealUpgradedCard = reader.readI32LE();
  state.teamXp = reader.readI32LE();
  state.teamLevel = Math.max(1, reader.readI32LE());
  state.rebootCharges = clampInt(reader.readI32LE(), 0, MAX_REBOOT_CHARGES);
  state.totalKills = Math.max(0, reader.readI32LE());
  state.totalReboots = Math.max(0, reader.readI32LE());
  state.lastRebootTick = reader.readI32LE();

  const s0 = reader.readU32LE();
  const s1 = reader.readU32LE();
  const s2 = reader.readU32LE();
  const s3 = reader.readU32LE();
  state.prng.setState(s0, s1, s2, s3);

  const draftHistoryCount = reader.readU16LE();
  if (draftHistoryCount > DRAFT_HISTORY_CAPACITY) {
    throw new RangeError(
      `Snapshot draftHistoryCount ${draftHistoryCount} exceeds capacity ${DRAFT_HISTORY_CAPACITY}`,
    );
  }
  state.draftHistoryCount = draftHistoryCount;
  for (let i = 0; i < draftHistoryCount; i++) {
    state.draftHistory[i] = reader.readByte();
  }

  const pCount = state.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    state.runnerPrevX[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.runnerPrevY[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.runnerPosX[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.runnerPosY[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.runnerVelX[p] = reader.readI32LE();
    state.runnerVelY[p] = reader.readI32LE();
    state.runnerFacingX[p] = readI16LE(reader);
    state.runnerFacingY[p] = readI16LE(reader);
    state.runnerHp[p] = reader.readI32LE();
    state.runnerMaxHp[p] = Math.max(1, reader.readI32LE());
    state.runnerHeldInput[p] = reader.readByte() & 0x0f;
    state.runnerDashTicks[p] = reader.readU16LE();
    state.runnerDashCooldown[p] = reader.readU16LE();
    state.runnerInvulnTicks[p] = reader.readU16LE();
    state.runnerRebootShieldTicks[p] = reader.readU16LE();
    state.runnerLagShieldTicks[p] = reader.readU16LE();
    state.runnerLagShieldCooldown[p] = reader.readU16LE();
    state.runnerBladeAngle[p] = reader.readByte();
    state.runnerUpgradeLevel[p] = reader.readU16LE();
    state.runnerDraftCursor[p] = Math.max(1, reader.readU16LE());
    state.runnerPendingDrafts[p] = reader.readU16LE();
    state.runnerWeaponEvolved[p] = reader.readByte() & 0x3f;

    const wBase = p * WEAPON_COUNT;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      const lvl = reader.readByte();
      if (lvl > WEAPON_MAX_LEVEL) {
        throw new RangeError(`Snapshot invalid weapon level ${lvl} for slot ${p} weapon ${w}`);
      }
      state.runnerWeaponLevels[wBase + w] = lvl;
      state.runnerWeaponOverclock[wBase + w] = reader.readU16LE();
      state.runnerWeaponCooldowns[wBase + w] = reader.readU16LE();
    }
    state.runnerWeaponCooldown[p] =
      state.runnerWeaponCooldowns[wBase + WEAPON_PULSE_SHARD] ?? 0;

    const pBase = p * PASSIVE_COUNT;
    for (let k = 0; k < PASSIVE_COUNT; k++) {
      state.runnerPassiveLevels[pBase + k] = reader.readU16LE();
    }
  }

  const maxEnemies = state.config.maxEnemies;
  state.handleSlotToEnemy.fill(-1);
  state.enemyActiveGen.fill(0);

  for (let i = 0; i < state.enemyCount; i++) {
    state.enemyPrevX[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.enemyPrevY[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.enemyPosX[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.enemyPosY[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.enemyHp[i] = reader.readI32LE();
    state.enemyMaxHp[i] = Math.max(1, reader.readI32LE());
    const kind = reader.readByte();
    if (kind >= ENEMY_KIND_COUNT) {
      throw new RangeError(`Snapshot invalid enemyKind: ${kind}`);
    }
    state.enemyKind[i] = kind;
    state.enemyTier[i] = reader.readU16LE();
    state.enemySlowTicks[i] = reader.readU16LE();
    state.enemyActionTimer[i] = reader.readU16LE();
    state.enemyState[i] = reader.readByte();
    state.enemyLungeVx[i] = reader.readI32LE();
    state.enemyLungeVy[i] = reader.readI32LE();
    state.enemyBladeCooldown[i] = reader.readByte();
    state.enemyHitFlashTicks[i] = reader.readByte();
    state.enemyFlags[i] = reader.readByte();
    const hSlot = reader.readU16LE();
    if (hSlot >= maxEnemies) {
      throw new RangeError(`Snapshot invalid enemyHandleSlot: ${hSlot}`);
    }
    if ((state.handleSlotToEnemy[hSlot] ?? -1) !== -1) {
      throw new RangeError(`Snapshot duplicate enemyHandleSlot: ${hSlot}`);
    }
    state.enemyHandleSlot[i] = hSlot;
    state.handleSlotToEnemy[hSlot] = i;
  }

  // Restore generational handle pool & validate partition of live vs free slots (0-GC)
  for (let s = 0; s < maxEnemies; s++) {
    state.enemyLastGen[s] = reader.readU16LE();
  }
  const freeTop = reader.readU16LE();
  if (freeTop !== maxEnemies - state.enemyCount) {
    throw new RangeError(
      `Snapshot freeHandleTop ${freeTop} mismatches maxEnemies - enemyCount (${maxEnemies - state.enemyCount})`,
    );
  }
  state.freeHandleTop = freeTop;
  SEEN_FREE_SCRATCH.fill(0, 0, maxEnemies);
  for (let i = 0; i < freeTop; i++) {
    const fSlot = reader.readU16LE();
    if (fSlot >= maxEnemies) {
      throw new RangeError(`Snapshot freeHandleSlot out of range: ${fSlot}`);
    }
    if ((state.handleSlotToEnemy[fSlot] ?? -1) !== -1 || SEEN_FREE_SCRATCH[fSlot] === 1) {
      throw new RangeError(`Snapshot colliding/duplicate freeHandleSlot: ${fSlot}`);
    }
    SEEN_FREE_SCRATCH[fSlot] = 1;
    state.freeHandleSlots[i] = fSlot;
  }
  for (let i = 0; i < state.enemyCount; i++) {
    const hSlot = state.enemyHandleSlot[i] ?? 0;
    const gen = state.enemyLastGen[hSlot] ?? 0;
    if (gen === 0) {
      throw new RangeError(`Snapshot live enemy handle slot ${hSlot} has zero generation`);
    }
    state.enemyActiveGen[hSlot] = gen;
  }

  for (let i = 0; i < state.projectileCount; i++) {
    state.projPrevX[i] = reader.readI32LE();
    state.projPrevY[i] = reader.readI32LE();
    state.projPosX[i] = reader.readI32LE();
    state.projPosY[i] = reader.readI32LE();
    state.projVelX[i] = reader.readI32LE();
    state.projVelY[i] = reader.readI32LE();
    state.projDamage[i] = reader.readI32LE();
    state.projTtl[i] = reader.readU16LE();
    state.projOwner[i] = reader.readByte();
    const kind = reader.readByte();
    if (kind >= PROJ_KIND_COUNT) {
      throw new RangeError(`Snapshot invalid projKind: ${kind}`);
    }
    state.projKind[i] = kind;
    state.projTargetHandle[i] = reader.readU32LE();
    state.projRadiusQ10[i] = reader.readU16LE();
    state.projFuseTicks[i] = reader.readU16LE();
  }

  for (let i = 0; i < state.pickupCount; i++) {
    state.pickupPrevX[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.pickupPrevY[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.pickupPosX[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    state.pickupPosY[i] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    const kind = reader.readByte();
    if (kind >= PICKUP_KIND_COUNT) {
      throw new RangeError(`Snapshot invalid pickupKind: ${kind}`);
    }
    state.pickupKind[i] = kind;
    state.pickupValue[i] = reader.readI32LE();
    state.pickupTtl[i] = reader.readU16LE();
    state.pickupPullTicks[i] = reader.readByte();
  }

  const cursor = reader.readByte();
  if (cursor >= RESTORE_ROLLING_SLOT_COUNT) {
    throw new RangeError(`Snapshot invalid restoreRing rollingWriteCursor: ${cursor}`);
  }
  state.restoreRing.rollingWriteCursor = cursor;

  for (let s = 0; s < RESTORE_TOTAL_SLOT_COUNT; s++) {
    const slot = state.restoreRing.slots[s];
    if (slot === undefined) {
      throw new RangeError(`Missing restoreRing slot ${s}`);
    }
    const chunk = state.restoreRingCache[s];
    const slotStartOffset = reader.offset;

    // Cold-chunk fast path: if this slot's cached bytes match the incoming snapshot byte-for-byte,
    // skip unpacking up to 2,048 enemy records into SoA arrays on rollback!
    if (
      chunk !== undefined &&
      !chunk.dirty &&
      chunk.byteLength > 0 &&
      bytesRangeEqual(bytes, slotStartOffset, chunk.bytes, chunk.byteLength)
    ) {
      reader.readBytes(chunk.byteLength);
      continue;
    }

    slot.valid = readBoolByte(reader, `restoreSlot[${s}].valid`);
    slot.isPin = s === RESTORE_PIN_SLOT_INDEX;
    if (!slot.valid) {
      if (chunk !== undefined) {
        chunk.bytes[0] = 0;
        chunk.byteLength = 1;
        chunk.dirty = false;
      }
      continue;
    }
    slot.capturedTick = reader.readU32LE();
    if (slot.capturedTick > state.tick) {
      throw new RangeError(
        `Restore slot ${s} capturedTick ${slot.capturedTick} exceeds snapshot tick ${state.tick}`,
      );
    }
    slot.waveClockTicks = reader.readI32LE();
    slot.surgeWave = reader.readI32LE();
    slot.nextSpawnTick = reader.readI32LE();
    slot.nextBossClockTicks = reader.readI32LE();
    if (
      slot.waveClockTicks < 0 ||
      slot.surgeWave < 0 ||
      slot.nextSpawnTick < 0 ||
      slot.nextBossClockTicks < 0
    ) {
      throw new RangeError(`Restore slot ${s} contains negative clock or wave state`);
    }
    slot.miniBossSpawned = readBoolByte(reader, `restoreSlot[${s}].miniBossSpawned`);
    slot.climaxBossSpawned = readBoolByte(reader, `restoreSlot[${s}].climaxBossSpawned`);
    const slotEnemies = reader.readU16LE();
    if (slotEnemies > maxEnemies) {
      throw new RangeError(
        `Restore slot ${s} enemyCount ${slotEnemies} exceeds maxEnemies ${maxEnemies}`,
      );
    }
    slot.enemyCount = slotEnemies;
    slot.anchorX = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    slot.anchorY = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
    slot.prngState[0] = reader.readU32LE();
    slot.prngState[1] = reader.readU32LE();
    slot.prngState[2] = reader.readU32LE();
    slot.prngState[3] = reader.readU32LE();

    for (let p = 0; p < pCount; p++) {
      slot.runnerPosX[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
      slot.runnerPosY[p] = clampInt(reader.readI32LE(), WORLD_MIN_COORD_Q10, WORLD_MAX_COORD_Q10);
      const rHp = reader.readI32LE();
      if (rHp < 0) {
        throw new RangeError(`Restore slot ${s} negative runnerHp: ${rHp}`);
      }
      slot.runnerHp[p] = rHp;
      slot.runnerDashCooldown[p] = reader.readU16LE();
    }

    for (let i = 0; i < slotEnemies; i++) {
      slot.enemyRelX[i] = readI16LE(reader);
      slot.enemyRelY[i] = readI16LE(reader);
      const eHp = reader.readI32LE();
      if (eHp < 0) {
        throw new RangeError(`Restore slot ${s} negative enemyHp: ${eHp}`);
      }
      slot.enemyHp[i] = eHp;
      const kind = reader.readByte();
      if (kind >= ENEMY_KIND_COUNT) {
        throw new RangeError(`Restore slot ${s} invalid enemyKind: ${kind}`);
      }
      slot.enemyKind[i] = kind;
      slot.enemyTier[i] = reader.readU16LE();
      computeEnemyMaxHp(kind, slot.enemyTier[i] ?? 0);
    }

    if (chunk !== undefined) {
      const slotByteLen = reader.offset - slotStartOffset;
      chunk.bytes.set(bytes.subarray(slotStartOffset, reader.offset), 0);
      chunk.byteLength = slotByteLen;
      chunk.dirty = false;
    }
  }

  if (reader.remaining() !== 0) {
    throw new RangeError(
      `Trailing ${reader.remaining()} unread bytes in Null Swarm snapshot`,
    );
  }

  resetTickFx(state);
  rebuildEnemySpatialGrid(state);
}

/** Deserialize Snapshot v4 binary into a fresh validated `NullSwarmState` with rebuilt `SpatialGrid` & handle pool. */
export function deserializeNullSwarmState(bytes: Uint8Array): NullSwarmState {
  const { header, reader } = readHeaderPrefix(bytes, SIM_VERSION);
  const state = createNullSwarmState(header.seed, header.config);
  readStateBodyInto(
    state,
    bytes,
    reader,
    header.tick,
    header.branchId,
    header.matchStatus,
    header.enemyCount,
    header.projectileCount,
    header.pickupCount,
  );
  return state;
}

/**
 * Zero-GC in-place deserialization into an existing `NullSwarmState` when `seed` and `config`
 * match (fast path for 30 Hz rollback restores), seamlessly falling back to fresh state allocation
 * if `existing` is `null` or differs in `seed`/`config`.
 */
export function deserializeNullSwarmStateInPlace(
  existing: NullSwarmState | null,
  bytes: Uint8Array,
): NullSwarmState {
  if (existing !== null) {
    const minHeaderLen = 12 + SIM_VERSION_BYTES.byteLength + NULLSWARM_CONFIG_BYTE_LENGTH + 19;
    if (bytes.byteLength >= minHeaderLen) {
      const reader = new BinaryReader(bytes);
      const magic = reader.readU32LE();
      const formatVersion = reader.readU16LE();
      const versionLen = reader.readU16LE();
      const payloadFlags = reader.readU16LE();
      const reserved = reader.readU16LE();

      if (
        magic === SNAPSHOT_MAGIC &&
        formatVersion === SNAPSHOT_FORMAT_VERSION &&
        versionLen === SIM_VERSION_BYTES.byteLength &&
        payloadFlags === SNAPSHOT_PAYLOAD_FLAG_RAW_FULL &&
        reserved === 0 &&
        bytesRangeEqual(bytes, reader.offset, SIM_VERSION_BYTES, versionLen)
      ) {
        reader.readBytes(versionLen);
        writeNullSwarmConfigLE(existing.config, CONFIG_COMPARE_SCRATCH, 0);
        if (
          bytesRangeEqual(
            bytes,
            reader.offset,
            CONFIG_COMPARE_SCRATCH,
            NULLSWARM_CONFIG_BYTE_LENGTH,
          )
        ) {
          reader.readBytes(NULLSWARM_CONFIG_BYTE_LENGTH);
          const seed = reader.readU32LE();
          if (seed === existing.seed) {
            const tick = reader.readU32LE();
            const branchId = reader.readU32LE();
            const rawMatchStatus = reader.readByte();
            if (!isValidMatchStatus(rawMatchStatus)) {
              throw new RangeError(
                `Invalid matchStatus in Null Swarm snapshot: ${rawMatchStatus}`,
              );
            }
            const enemyCount = reader.readU16LE();
            if (enemyCount > existing.config.maxEnemies) {
              throw new RangeError(
                `Snapshot enemyCount ${enemyCount} exceeds maxEnemies ${existing.config.maxEnemies}`,
              );
            }
            const projectileCount = reader.readU16LE();
            if (projectileCount > existing.config.maxProjectiles) {
              throw new RangeError(
                `Snapshot projectileCount ${projectileCount} exceeds maxProjectiles ${existing.config.maxProjectiles}`,
              );
            }
            const pickupCount = reader.readU16LE();
            if (pickupCount > existing.config.maxPickups) {
              throw new RangeError(
                `Snapshot pickupCount ${pickupCount} exceeds maxPickups ${existing.config.maxPickups}`,
              );
            }
            readStateBodyInto(
              existing,
              bytes,
              reader,
              tick,
              branchId,
              rawMatchStatus,
              enemyCount,
              projectileCount,
              pickupCount,
            );
            return existing;
          }
        }
      }
    }
  }

  const { header, reader } = readHeaderPrefix(bytes, SIM_VERSION);
  const target =
    existing !== null &&
    existing.seed === header.seed &&
    nullSwarmConfigsEqual(existing.config, header.config)
      ? existing
      : createNullSwarmState(header.seed, header.config);
  readStateBodyInto(
    target,
    bytes,
    reader,
    header.tick,
    header.branchId,
    header.matchStatus,
    header.enemyCount,
    header.projectileCount,
    header.pickupCount,
  );
  return target;
}
