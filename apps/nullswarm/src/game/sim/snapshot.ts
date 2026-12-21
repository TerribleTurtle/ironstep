import { BinaryReader, BinaryWriter, clampInt } from '@terribleturtles/ironstep/sim';
import {
  NULLSWARM_CONFIG_BYTE_LENGTH,
  isValidSemver,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  ARENA_MAX_COORD_Q10,
  DRAFT_HISTORY_CAPACITY,
  ENEMY_KIND_COUNT,
  MAX_REBOOT_CHARGES,
  RESTORE_PIN_SLOT_INDEX,
  RESTORE_ROLLING_SLOT_COUNT,
  RESTORE_TOTAL_SLOT_COUNT,
  SIM_VERSION,
  computeEnemyMaxHp,
  isValidMatchStatus,
} from './config.ts';
import type { MatchStatus, NullSwarmConfig } from './config.ts';
import {
  createNullSwarmState,
  rebuildEnemySpatialGrid,
  resetTickFx,
} from './state.ts';
import type { NullSwarmState } from './state.ts';

/** Snapshot magic "NSS1" (Null Swarm Snapshot v1) in little-endian u32. */
export const SNAPSHOT_MAGIC = 0x3153534e as const;
export const SNAPSHOT_FORMAT_VERSION = 1 as const;
export const SNAPSHOT_PAYLOAD_FLAG_RAW_FULL = 0 as const;

const SNAPSHOT_MAX_VERSION_LEN = 64 as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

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
    },
    reader,
  };
}

/** Validate and inspect Null Swarm Snapshot v1 header (for LockstepRoomDO ingress checks). */
export function inspectNullSwarmSnapshotHeader(
  bytes: Uint8Array,
  expectedSimVersion: string = SIM_VERSION,
): NullSwarmSnapshotHeaderInfo {
  const { header } = readHeaderPrefix(bytes, expectedSimVersion);
  return header;
}

/** Serialize full authoritative NullSwarmState (including SystemRestoreRing) into Snapshot v1 binary. */
export function serializeNullSwarmState(state: NullSwarmState): Uint8Array {
  const versionBytes = TEXT_ENCODER.encode(SIM_VERSION);
  const writer = new BinaryWriter(2048);

  writer.writeU32LE(SNAPSHOT_MAGIC);
  writer.writeU16LE(SNAPSHOT_FORMAT_VERSION);
  writer.writeU16LE(versionBytes.byteLength);
  writer.writeU16LE(SNAPSHOT_PAYLOAD_FLAG_RAW_FULL);
  writer.writeU16LE(0); // reserved
  writer.writeBytes(versionBytes);
  writer.writeBytes(writeNullSwarmConfigLE(state.config));

  writer.writeU32LE(state.seed >>> 0);
  writer.writeU32LE(state.tick >>> 0);
  writer.writeU32LE(state.branchId >>> 0);
  writer.writeByte(state.matchStatus);
  writer.writeU16LE(state.enemyCount);
  writer.writeU16LE(state.projectileCount);

  // Core scalars & persistent progression
  writer.writeI32LE(state.worldVersion);
  writer.writeI32LE(state.waveClockTicks);
  writer.writeI32LE(state.surgeWave);
  writer.writeI32LE(state.nextSpawnTick);
  writer.writeByte(state.endlessMode ? 1 : 0);
  writer.writeI32LE(state.teamXp);
  writer.writeI32LE(state.teamLevel);
  writer.writeI32LE(state.rebootCharges);
  writer.writeI32LE(state.totalKills);
  writer.writeI32LE(state.totalReboots);
  writer.writeI32LE(state.lastRebootTick);

  const [s0, s1, s2, s3] = state.prng.getState();
  writer.writeU32LE(s0);
  writer.writeU32LE(s1);
  writer.writeU32LE(s2);
  writer.writeU32LE(s3);

  writer.writeU16LE(state.draftHistoryCount);
  for (let i = 0; i < state.draftHistoryCount; i++) {
    writer.writeByte(state.draftHistory[i] ?? 0);
  }

  // Runners SoA
  const pCount = state.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    writer.writeI32LE(state.runnerPrevX[p] ?? 0);
    writer.writeI32LE(state.runnerPrevY[p] ?? 0);
    writer.writeI32LE(state.runnerPosX[p] ?? 0);
    writer.writeI32LE(state.runnerPosY[p] ?? 0);
    writer.writeI32LE(state.runnerHp[p] ?? 0);
    writer.writeI32LE(state.runnerMaxHp[p] ?? 0);
    writer.writeByte(state.runnerHeldInput[p] ?? 0);
    writer.writeU16LE(state.runnerDashTicks[p] ?? 0);
    writer.writeU16LE(state.runnerDashCooldown[p] ?? 0);
    writer.writeU16LE(state.runnerInvulnTicks[p] ?? 0);
    writer.writeU16LE(state.runnerRebootShieldTicks[p] ?? 0);
    writer.writeU16LE(state.runnerWeaponCooldown[p] ?? 0);
    writer.writeU16LE(state.runnerUpgradeLevel[p] ?? 0);
    writer.writeU16LE(state.runnerPendingDrafts[p] ?? 0);
  }

  // Enemies SoA
  for (let i = 0; i < state.enemyCount; i++) {
    writer.writeI32LE(state.enemyPrevX[i] ?? 0);
    writer.writeI32LE(state.enemyPrevY[i] ?? 0);
    writer.writeI32LE(state.enemyPosX[i] ?? 0);
    writer.writeI32LE(state.enemyPosY[i] ?? 0);
    writer.writeI32LE(state.enemyHp[i] ?? 0);
    writer.writeI32LE(state.enemyMaxHp[i] ?? 0);
    writer.writeByte(state.enemyKind[i] ?? 0);
    writer.writeU16LE(state.enemyTier[i] ?? 0);
  }

  // Projectiles SoA
  for (let i = 0; i < state.projectileCount; i++) {
    writer.writeI32LE(state.projPrevX[i] ?? 0);
    writer.writeI32LE(state.projPrevY[i] ?? 0);
    writer.writeI32LE(state.projPosX[i] ?? 0);
    writer.writeI32LE(state.projPosY[i] ?? 0);
    writer.writeI32LE(state.projVelX[i] ?? 0);
    writer.writeI32LE(state.projVelY[i] ?? 0);
    writer.writeI32LE(state.projDamage[i] ?? 0);
    writer.writeU16LE(state.projTtl[i] ?? 0);
    writer.writeByte(state.projOwner[i] ?? 0);
  }

  // Authoritative SystemRestoreRing
  writer.writeByte(state.restoreRing.rollingWriteCursor);
  for (let s = 0; s < RESTORE_TOTAL_SLOT_COUNT; s++) {
    const slot = state.restoreRing.slots[s];
    if (slot === undefined || !slot.valid) {
      writer.writeByte(0);
      continue;
    }
    writer.writeByte(1);
    writer.writeU32LE(slot.capturedTick >>> 0);
    writer.writeI32LE(slot.waveClockTicks);
    writer.writeI32LE(slot.surgeWave);
    writer.writeI32LE(slot.nextSpawnTick);
    writer.writeU16LE(slot.enemyCount);
    writer.writeU32LE(slot.prngState[0] ?? 0);
    writer.writeU32LE(slot.prngState[1] ?? 0);
    writer.writeU32LE(slot.prngState[2] ?? 0);
    writer.writeU32LE(slot.prngState[3] ?? 0);

    for (let p = 0; p < pCount; p++) {
      writer.writeU16LE(slot.runnerPosX[p] ?? 0);
      writer.writeU16LE(slot.runnerPosY[p] ?? 0);
      writer.writeI32LE(slot.runnerHp[p] ?? 0);
      writer.writeU16LE(slot.runnerDashCooldown[p] ?? 0);
    }

    for (let i = 0; i < slot.enemyCount; i++) {
      writer.writeU16LE(slot.enemyPosX[i] ?? 0);
      writer.writeU16LE(slot.enemyPosY[i] ?? 0);
      writer.writeI32LE(slot.enemyHp[i] ?? 0);
      writer.writeByte(slot.enemyKind[i] ?? 0);
      writer.writeU16LE(slot.enemyTier[i] ?? 0);
    }
  }

  return writer.toUint8Array();
}

/** Deserialize Snapshot v1 binary into a fresh validated `NullSwarmState` with rebuilt `SpatialGrid`. */
export function deserializeNullSwarmState(bytes: Uint8Array): NullSwarmState {
  const { header, reader } = readHeaderPrefix(bytes, SIM_VERSION);
  const state = createNullSwarmState(header.seed, header.config);

  state.tick = header.tick >>> 0;
  state.branchId = header.branchId >>> 0;
  state.matchStatus = header.matchStatus;
  state.enemyCount = header.enemyCount;
  state.projectileCount = header.projectileCount;

  state.worldVersion = reader.readI32LE();
  state.waveClockTicks = reader.readI32LE();
  state.surgeWave = reader.readI32LE();
  state.nextSpawnTick = reader.readI32LE();
  const rawEndless = reader.readByte();
  if (rawEndless !== 0 && rawEndless !== 1) {
    throw new RangeError(`Invalid endlessMode flag in snapshot: ${rawEndless}`);
  }
  state.endlessMode = rawEndless === 1;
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

  const pCount = header.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    state.runnerPrevX[p] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.runnerPrevY[p] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.runnerPosX[p] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.runnerPosY[p] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.runnerHp[p] = reader.readI32LE();
    state.runnerMaxHp[p] = Math.max(1, reader.readI32LE());
    state.runnerHeldInput[p] = reader.readByte() & 0x0f;
    state.runnerDashTicks[p] = reader.readU16LE();
    state.runnerDashCooldown[p] = reader.readU16LE();
    state.runnerInvulnTicks[p] = reader.readU16LE();
    state.runnerRebootShieldTicks[p] = reader.readU16LE();
    state.runnerWeaponCooldown[p] = reader.readU16LE();
    state.runnerUpgradeLevel[p] = reader.readU16LE();
    state.runnerPendingDrafts[p] = reader.readU16LE();
  }

  for (let i = 0; i < state.enemyCount; i++) {
    state.enemyPrevX[i] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.enemyPrevY[i] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.enemyPosX[i] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.enemyPosY[i] = clampInt(reader.readI32LE(), 0, ARENA_MAX_COORD_Q10);
    state.enemyHp[i] = reader.readI32LE();
    state.enemyMaxHp[i] = Math.max(1, reader.readI32LE());
    const kind = reader.readByte();
    if (kind >= ENEMY_KIND_COUNT) {
      throw new RangeError(`Snapshot invalid enemyKind: ${kind}`);
    }
    state.enemyKind[i] = kind;
    state.enemyTier[i] = reader.readU16LE();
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
    const validByte = reader.readByte();
    if (validByte !== 0 && validByte !== 1) {
      throw new RangeError(`Invalid restore slot valid flag: ${validByte}`);
    }
    slot.valid = validByte === 1;
    slot.isPin = s === RESTORE_PIN_SLOT_INDEX;
    if (!slot.valid) {
      continue;
    }
    slot.capturedTick = reader.readU32LE();
    slot.waveClockTicks = reader.readI32LE();
    slot.surgeWave = reader.readI32LE();
    slot.nextSpawnTick = reader.readI32LE();
    const slotEnemies = reader.readU16LE();
    if (slotEnemies > header.config.maxEnemies) {
      throw new RangeError(
        `Restore slot ${s} enemyCount ${slotEnemies} exceeds maxEnemies ${header.config.maxEnemies}`,
      );
    }
    slot.enemyCount = slotEnemies;
    slot.prngState[0] = reader.readU32LE();
    slot.prngState[1] = reader.readU32LE();
    slot.prngState[2] = reader.readU32LE();
    slot.prngState[3] = reader.readU32LE();

    for (let p = 0; p < pCount; p++) {
      slot.runnerPosX[p] = reader.readU16LE();
      slot.runnerPosY[p] = reader.readU16LE();
      slot.runnerHp[p] = reader.readI32LE();
      slot.runnerDashCooldown[p] = reader.readU16LE();
    }

    for (let i = 0; i < slotEnemies; i++) {
      slot.enemyPosX[i] = reader.readU16LE();
      slot.enemyPosY[i] = reader.readU16LE();
      slot.enemyHp[i] = reader.readI32LE();
      const kind = reader.readByte();
      if (kind >= ENEMY_KIND_COUNT) {
        throw new RangeError(`Restore slot ${s} invalid enemyKind: ${kind}`);
      }
      slot.enemyKind[i] = kind;
      slot.enemyTier[i] = reader.readU16LE();
      // Validate deterministic maxHp calculation doesn't fail
      computeEnemyMaxHp(kind, slot.enemyTier[i] ?? 0);
    }
  }

  if (reader.remaining() !== 0) {
    throw new RangeError(
      `Trailing ${reader.remaining()} unread bytes in Null Swarm snapshot`,
    );
  }

  resetTickFx(state);
  rebuildEnemySpatialGrid(state);
  return state;
}
