import { BinaryReader, BinaryWriter, clampInt } from '@terribleturtles/ironstep/sim';
import {
  NULLSWARM_CONFIG_BYTE_LENGTH,
  isValidSemver,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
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
import type { NullSwarmState } from './state.ts';

/** Snapshot magic "NSS3" (Null Swarm Snapshot v3) in little-endian u32. */
export const SNAPSHOT_MAGIC = 0x3353534e as const;
export const SNAPSHOT_FORMAT_VERSION = 3 as const;
export const SNAPSHOT_PAYLOAD_FLAG_RAW_FULL = 0 as const;

const SNAPSHOT_MAX_VERSION_LEN = 64 as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

function writeI16LE(writer: BinaryWriter, val: number): void {
  writer.writeU16LE(val & 0xffff);
}

function readI16LE(reader: BinaryReader): number {
  const u = reader.readU16LE();
  return u >= 0x8000 ? u - 0x10000 : u;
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

/** Validate and inspect Null Swarm Snapshot v2 header (for LockstepRoomDO ingress checks). */
export function inspectNullSwarmSnapshotHeader(
  bytes: Uint8Array,
  expectedSimVersion: string = SIM_VERSION,
): NullSwarmSnapshotHeaderInfo {
  const { header } = readHeaderPrefix(bytes, expectedSimVersion);
  return header;
}

/** Serialize full authoritative NullSwarmState (including weapons, handles, pickups & SystemRestoreRing) into Snapshot v2 binary. */
export function serializeNullSwarmState(state: NullSwarmState): Uint8Array {
  const versionBytes = TEXT_ENCODER.encode(SIM_VERSION);
  const writer = new BinaryWriter(8192);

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
  writer.writeU16LE(state.pickupCount);

  // Core scalars, boss cadence & persistent progression
  writer.writeI32LE(state.worldVersion);
  writer.writeI32LE(state.waveClockTicks);
  writer.writeI32LE(state.surgeWave);
  writer.writeI32LE(state.nextSpawnTick);
  writer.writeI32LE(state.nextBossClockTicks);
  writer.writeByte(state.miniBossSpawned ? 1 : 0);
  writer.writeByte(state.climaxBossSpawned ? 1 : 0);
  writer.writeByte(state.climaxBossDefeated ? 1 : 0);
  writer.writeI32LE(state.bossDefeatedCount);
  writer.writeByte(state.endlessMode ? 1 : 0);
  writer.writeI32LE(state.lastCrateRevealTick);
  writer.writeByte(state.lastCrateRevealSlot & 0xff);
  writer.writeI32LE(state.lastCrateRevealEvolvedWeapon);
  writer.writeI32LE(state.lastCrateRevealUpgradedCard);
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

  // Runners SoA (with velocity, facing, 6 weapons + 4 passives + draft cursor)
  const pCount = state.config.playerCount;
  for (let p = 0; p < pCount; p++) {
    writer.writeI32LE(state.runnerPrevX[p] ?? 0);
    writer.writeI32LE(state.runnerPrevY[p] ?? 0);
    writer.writeI32LE(state.runnerPosX[p] ?? 0);
    writer.writeI32LE(state.runnerPosY[p] ?? 0);
    writer.writeI32LE(state.runnerVelX[p] ?? 0);
    writer.writeI32LE(state.runnerVelY[p] ?? 0);
    writeI16LE(writer, state.runnerFacingX[p] ?? 1024);
    writeI16LE(writer, state.runnerFacingY[p] ?? 0);
    writer.writeI32LE(state.runnerHp[p] ?? 0);
    writer.writeI32LE(state.runnerMaxHp[p] ?? 0);
    writer.writeByte(state.runnerHeldInput[p] ?? 0);
    writer.writeU16LE(state.runnerDashTicks[p] ?? 0);
    writer.writeU16LE(state.runnerDashCooldown[p] ?? 0);
    writer.writeU16LE(state.runnerInvulnTicks[p] ?? 0);
    writer.writeU16LE(state.runnerRebootShieldTicks[p] ?? 0);
    writer.writeByte(state.runnerBladeAngle[p] ?? 0);
    writer.writeU16LE(state.runnerUpgradeLevel[p] ?? 0);
    writer.writeU16LE(state.runnerDraftCursor[p] ?? 1);
    writer.writeU16LE(state.runnerPendingDrafts[p] ?? 0);
    writer.writeByte(state.runnerWeaponEvolved[p] ?? 0);

    const wBase = p * WEAPON_COUNT;
    for (let w = 0; w < WEAPON_COUNT; w++) {
      writer.writeByte(state.runnerWeaponLevels[wBase + w] ?? 0);
      writer.writeU16LE(state.runnerWeaponOverclock[wBase + w] ?? 0);
      writer.writeU16LE(state.runnerWeaponCooldowns[wBase + w] ?? 0);
    }

    const pBase = p * PASSIVE_COUNT;
    for (let k = 0; k < PASSIVE_COUNT; k++) {
      writer.writeU16LE(state.runnerPassiveLevels[pBase + k] ?? 0);
    }
  }

  // Enemies SoA (with AI state, slow, lunge, flags & handle slot)
  for (let i = 0; i < state.enemyCount; i++) {
    writer.writeI32LE(state.enemyPrevX[i] ?? 0);
    writer.writeI32LE(state.enemyPrevY[i] ?? 0);
    writer.writeI32LE(state.enemyPosX[i] ?? 0);
    writer.writeI32LE(state.enemyPosY[i] ?? 0);
    writer.writeI32LE(state.enemyHp[i] ?? 0);
    writer.writeI32LE(state.enemyMaxHp[i] ?? 0);
    writer.writeByte(state.enemyKind[i] ?? 0);
    writer.writeU16LE(state.enemyTier[i] ?? 0);
    writer.writeU16LE(state.enemySlowTicks[i] ?? 0);
    writer.writeU16LE(state.enemyActionTimer[i] ?? 0);
    writer.writeByte(state.enemyState[i] ?? 0);
    writer.writeI32LE(state.enemyLungeVx[i] ?? 0);
    writer.writeI32LE(state.enemyLungeVy[i] ?? 0);
    writer.writeByte(state.enemyBladeCooldown[i] ?? 0);
    writer.writeByte(state.enemyHitFlashTicks[i] ?? 0);
    writer.writeByte(state.enemyFlags[i] ?? 0);
    writer.writeU16LE(state.enemyHandleSlot[i] ?? 0);
  }

  // Generational Enemy Handle Pool (exact generation & free-slot preservation)
  const maxEnemies = state.config.maxEnemies;
  for (let s = 0; s < maxEnemies; s++) {
    writer.writeU16LE(state.enemyLastGen[s] ?? 0);
  }
  writer.writeU16LE(state.freeHandleTop);
  for (let i = 0; i < state.freeHandleTop; i++) {
    writer.writeU16LE(state.freeHandleSlots[i] ?? 0);
  }

  // Projectiles SoA (with kind, generational target handle, radius & fuse)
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
    writer.writeByte(state.projKind[i] ?? 0);
    writer.writeU32LE(state.projTargetHandle[i] ?? 0);
    writer.writeU16LE(state.projRadiusQ10[i] ?? 0);
    writer.writeU16LE(state.projFuseTicks[i] ?? 0);
  }

  // Pickups SoA
  for (let i = 0; i < state.pickupCount; i++) {
    writer.writeI32LE(state.pickupPrevX[i] ?? 0);
    writer.writeI32LE(state.pickupPrevY[i] ?? 0);
    writer.writeI32LE(state.pickupPosX[i] ?? 0);
    writer.writeI32LE(state.pickupPosY[i] ?? 0);
    writer.writeByte(state.pickupKind[i] ?? 0);
    writer.writeI32LE(state.pickupValue[i] ?? 0);
    writer.writeU16LE(state.pickupTtl[i] ?? 0);
    writer.writeByte(state.pickupPullTicks[i] ?? 0);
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
    writer.writeI32LE(slot.nextBossClockTicks);
    writer.writeByte(slot.miniBossSpawned ? 1 : 0);
    writer.writeByte(slot.climaxBossSpawned ? 1 : 0);
    writer.writeU16LE(slot.enemyCount);
    writer.writeI32LE(slot.anchorX);
    writer.writeI32LE(slot.anchorY);
    writer.writeU32LE(slot.prngState[0] ?? 0);
    writer.writeU32LE(slot.prngState[1] ?? 0);
    writer.writeU32LE(slot.prngState[2] ?? 0);
    writer.writeU32LE(slot.prngState[3] ?? 0);

    for (let p = 0; p < pCount; p++) {
      writer.writeI32LE(slot.runnerPosX[p] ?? 0);
      writer.writeI32LE(slot.runnerPosY[p] ?? 0);
      writer.writeI32LE(slot.runnerHp[p] ?? 0);
      writer.writeU16LE(slot.runnerDashCooldown[p] ?? 0);
    }

    for (let i = 0; i < slot.enemyCount; i++) {
      writeI16LE(writer, slot.enemyRelX[i] ?? 0);
      writeI16LE(writer, slot.enemyRelY[i] ?? 0);
      writer.writeI32LE(slot.enemyHp[i] ?? 0);
      writer.writeByte(slot.enemyKind[i] ?? 0);
      writer.writeU16LE(slot.enemyTier[i] ?? 0);
    }
  }

  return writer.toUint8Array();
}

function readBoolByte(reader: BinaryReader, label: string): boolean {
  const raw = reader.readByte();
  if (raw !== 0 && raw !== 1) {
    throw new RangeError(`Invalid boolean flag "${label}" in snapshot: ${raw}`);
  }
  return raw === 1;
}

/** Deserialize Snapshot v2 binary into a fresh validated `NullSwarmState` with rebuilt `SpatialGrid` & handle pool. */
export function deserializeNullSwarmState(bytes: Uint8Array): NullSwarmState {
  const { header, reader } = readHeaderPrefix(bytes, SIM_VERSION);
  const state = createNullSwarmState(header.seed, header.config);

  state.tick = header.tick >>> 0;
  state.branchId = header.branchId >>> 0;
  state.matchStatus = header.matchStatus;
  state.enemyCount = header.enemyCount;
  state.projectileCount = header.projectileCount;
  state.pickupCount = header.pickupCount;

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

  const pCount = header.config.playerCount;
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

  const maxEnemies = header.config.maxEnemies;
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

  // Restore generational handle pool & validate partition of live vs free slots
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
  const seenFree = new Uint8Array(maxEnemies);
  for (let i = 0; i < freeTop; i++) {
    const fSlot = reader.readU16LE();
    if (fSlot >= maxEnemies) {
      throw new RangeError(`Snapshot freeHandleSlot out of range: ${fSlot}`);
    }
    if ((state.handleSlotToEnemy[fSlot] ?? -1) !== -1 || seenFree[fSlot] === 1) {
      throw new RangeError(`Snapshot colliding/duplicate freeHandleSlot: ${fSlot}`);
    }
    seenFree[fSlot] = 1;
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
    slot.valid = readBoolByte(reader, `restoreSlot[${s}].valid`);
    slot.isPin = s === RESTORE_PIN_SLOT_INDEX;
    if (!slot.valid) {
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
    if (slotEnemies > header.config.maxEnemies) {
      throw new RangeError(
        `Restore slot ${s} enemyCount ${slotEnemies} exceeds maxEnemies ${header.config.maxEnemies}`,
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
