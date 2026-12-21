import { Q10_SHIFT } from '@terribleturtles/ironstep/sim';
import {
  SWARM_CONFIG_BYTE_LENGTH,
  isValidSemver,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from './codec.ts';
import {
  BUILDING_CORE,
  BUILDING_DEF_BY_ID,
  BUILDING_NONE,
  KNOWN_UNIT_FLAGS_MASK,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
  SIM_VERSION,
  SPAWN_FRONT_ALL,
  SPAWN_FRONT_PORTAL_MASKS,
  TILE_DEF_BY_ID,
  UNIT_KIND_COUNT,
  WAVE_SPAWN_BURSTS,
  getBuildingDef,
} from './config.ts';
import type { MatchStatus, SwarmSimConfig } from './config.ts';
import { createSwarmState, rebuildTopology, resetTickFx } from './state.ts';
import type { SwarmState } from './state.ts';

/** Snapshot magic "PFSS" (Pylon Fall Sim Snapshot) in little-endian u32. */
export const SNAPSHOT_MAGIC = 0x53534650 as const;
export const SNAPSHOT_FORMAT_VERSION = 7 as const;

/** Snapshot v7 payload mode bitmask (`0 = raw full` uncompressed static + mutable sections). */
export const SNAPSHOT_PAYLOAD_FLAG_RAW_FULL = 0 as const;

/** Fixed prefix bytes before padded `simVersion`: magic(4) + formatVersion(2) + versionLen(2) + payloadFlags(2) + reserved(2). */
export const SNAPSHOT_FIXED_PREFIX_BYTES = 12 as const;

/** Total 32-bit header words after padded `simVersion` (31 static words including 25-word SwarmSimConfig + 25 mutable words). */
export const SNAPSHOT_SCALAR_I32_COUNT = 56 as const;

const SNAPSHOT_MAX_VERSION_LEN = 64 as const;
const SNAPSHOT_STATIC_TILE_BYTES_PER_CELL = 1 as const;
const SNAPSHOT_MUTABLE_BUILDING_BYTES_PER_CELL = 7 as const;
const SNAPSHOT_WORLD_BYTES_PER_CELL =
  SNAPSHOT_STATIC_TILE_BYTES_PER_CELL + SNAPSHOT_MUTABLE_BUILDING_BYTES_PER_CELL;
const SNAPSHOT_UNIT_BYTES = 32 as const;
/** Bytes per serialized portal: 2 x Int32 coords (8) + 1 x Uint8 frontMask (1). */
const SNAPSHOT_PORTAL_BYTES = 9 as const;

export interface SnapshotHeaderInfo {
  readonly magic: number;
  readonly formatVersion: number;
  readonly payloadFlags: number;
  readonly simVersion: string;
  readonly headerByteLength: number;
  readonly expectedByteLength: number;
  readonly seed: number;
  readonly tick: number;
  readonly branchId: number;
  readonly worldVersion: number;
  readonly terrainVersion: number;
  readonly config: SwarmSimConfig;
  readonly matchStatus: MatchStatus;
  readonly turretCount: number;
  readonly activeUnits: number;
  readonly portalCount: number;
}

interface ParsedSnapshotHeader extends SnapshotHeaderInfo {
  readonly coreTileX: number;
  readonly coreTileY: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly credits: number;
  readonly incomeAccumTicks: number;
  readonly wave: number;
  readonly nextWaveBurstIndex: number;
  readonly matchEndTick: number;
  readonly totalSpawned: number;
  readonly totalKilled: number;
  readonly buildingsBuilt: number;
  readonly buildingsDestroyed: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
  readonly s0: number;
  readonly s1: number;
  readonly s2: number;
  readonly s3: number;
  readonly peakIncomePerSec: number;
  readonly coreDamageTaken: number;
  readonly pylonsLost: number;
}

/** Host endianness check so little-endian CPUs can use bulk typed-array copies safely. */
const IS_HOST_LITTLE_ENDIAN =
  (new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] ?? 0) === 0xff;

function align4(n: number): number {
  return (n + 3) & ~3;
}

function writeU16SliceLE(
  outBytes: Uint8Array,
  view: DataView,
  byteOffset: number,
  src: Uint16Array,
  count: number,
): number {
  const byteLen = count * 2;
  if (IS_HOST_LITTLE_ENDIAN) {
    outBytes.set(new Uint8Array(src.buffer, src.byteOffset, byteLen), byteOffset);
  } else {
    let off = byteOffset;
    for (let i = 0; i < count; i++) {
      view.setUint16(off, src[i] ?? 0, true);
      off += 2;
    }
  }
  return byteOffset + byteLen;
}

function readU16SliceLE(
  inBytes: Uint8Array,
  view: DataView,
  byteOffset: number,
  dst: Uint16Array,
  count: number,
): number {
  const byteLen = count * 2;
  if (IS_HOST_LITTLE_ENDIAN) {
    new Uint8Array(dst.buffer, dst.byteOffset, byteLen).set(
      inBytes.subarray(byteOffset, byteOffset + byteLen),
    );
  } else {
    let off = byteOffset;
    for (let i = 0; i < count; i++) {
      dst[i] = view.getUint16(off, true);
      off += 2;
    }
  }
  return byteOffset + byteLen;
}

function writeI32SliceLE(
  outBytes: Uint8Array,
  view: DataView,
  byteOffset: number,
  src: Int32Array,
  count: number,
): number {
  const byteLen = count * 4;
  if (IS_HOST_LITTLE_ENDIAN) {
    outBytes.set(new Uint8Array(src.buffer, src.byteOffset, byteLen), byteOffset);
  } else {
    let off = byteOffset;
    for (let i = 0; i < count; i++) {
      view.setInt32(off, src[i] ?? 0, true);
      off += 4;
    }
  }
  return byteOffset + byteLen;
}

function readI32SliceLE(
  inBytes: Uint8Array,
  view: DataView,
  byteOffset: number,
  dst: Int32Array,
  count: number,
): number {
  const byteLen = count * 4;
  if (IS_HOST_LITTLE_ENDIAN) {
    new Uint8Array(dst.buffer, dst.byteOffset, byteLen).set(
      inBytes.subarray(byteOffset, byteOffset + byteLen),
    );
  } else {
    let off = byteOffset;
    for (let i = 0; i < count; i++) {
      dst[i] = view.getInt32(off, true);
      off += 4;
    }
  }
  return byteOffset + byteLen;
}

function decodeMatchStatus(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_ACTIVE) return MATCH_STATUS_ACTIVE;
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  throw new Error(`SwarmSim.deserialize: invalid matchStatus ${raw}`);
}

function parseSnapshotHeaderInternal(
  bytes: Uint8Array,
  expectedSimVersion: string | null,
): ParsedSnapshotHeader {
  if (bytes.byteLength < SNAPSHOT_FIXED_PREFIX_BYTES) {
    throw new Error(`SwarmSim.deserialize: snapshot too short (${bytes.byteLength} bytes)`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;

  const magic = view.getUint32(off, true);
  off += 4;
  if (magic !== SNAPSHOT_MAGIC) {
    throw new Error(`SwarmSim.deserialize: invalid magic 0x${magic.toString(16)}`);
  }

  const formatVersion = view.getUint16(off, true);
  off += 2;
  if (formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new Error(
      `SwarmSim.deserialize: unsupported formatVersion ${formatVersion} (expected ${SNAPSHOT_FORMAT_VERSION})`,
    );
  }

  const versionLen = view.getUint16(off, true);
  off += 2;
  if (versionLen === 0 || versionLen > SNAPSHOT_MAX_VERSION_LEN) {
    throw new RangeError(
      `SwarmSim.deserialize: invalid simVersion length ${versionLen}`,
    );
  }

  const payloadFlags = view.getUint16(off, true);
  off += 2;
  if (payloadFlags !== SNAPSHOT_PAYLOAD_FLAG_RAW_FULL) {
    throw new RangeError(
      `SwarmSim.deserialize: unsupported payloadFlags 0x${payloadFlags.toString(16)} (expected 0)`,
    );
  }

  const reserved = view.getUint16(off, true);
  off += 2;
  if (reserved !== 0) {
    throw new RangeError(
      `SwarmSim.deserialize: non-zero reserved header word 0x${reserved.toString(16)}`,
    );
  }

  const versionPaddedLen = align4(versionLen);
  const headerBytes =
    SNAPSHOT_FIXED_PREFIX_BYTES + versionPaddedLen + SNAPSHOT_SCALAR_I32_COUNT * 4;
  if (bytes.byteLength < headerBytes) {
    throw new Error(
      `SwarmSim.deserialize: truncated header (${bytes.byteLength} < ${headerBytes} bytes)`,
    );
  }

  let decodedVersion = '';
  for (let i = 0; i < versionLen; i++) {
    decodedVersion += String.fromCharCode(bytes[off + i] ?? 0);
  }
  for (let i = versionLen; i < versionPaddedLen; i++) {
    if ((bytes[off + i] ?? 0) !== 0) {
      throw new RangeError('SwarmSim.deserialize: non-zero simVersion padding byte');
    }
  }
  if (!isValidSemver(decodedVersion)) {
    throw new RangeError(`SwarmSim.deserialize: invalid SemVer simVersion "${decodedVersion}"`);
  }
  if (expectedSimVersion !== null && decodedVersion !== expectedSimVersion) {
    throw new Error(
      `SwarmSim.deserialize: simVersion mismatch "${decodedVersion}" !== "${expectedSimVersion}"`,
    );
  }
  off += versionPaddedLen;

  const readU32 = (): number => {
    const val = view.getUint32(off, true);
    off += 4;
    return val;
  };
  const readI32 = (): number => {
    const val = view.getInt32(off, true);
    off += 4;
    return val;
  };

  // Static header section: seed(4) + terrainVersion(4) + SwarmSimConfig(100) + Core static(12) + portalCount(4) = 124 B
  const seed = readU32();
  const terrainVersion = readU32();
  const config = readSwarmConfigLE(bytes, off);
  off += SWARM_CONFIG_BYTE_LENGTH;
  const coreTileX = readI32();
  const coreTileY = readI32();
  const coreMaxHp = readI32();
  const serializedPortalCount = readU32();

  // Mutable header section: 25 x 32-bit state words = 100 B
  const tick = readU32();
  const branchId = readU32();
  const worldVersion = readU32();
  const coreHp = readI32();
  const credits = readI32();
  const incomeAccumTicks = readI32();
  const wave = readU32();
  const nextWaveBurstIndex = readU32();
  const matchStatus = decodeMatchStatus(readU32());
  const matchEndTick = readU32();
  const totalSpawned = readU32();
  const totalKilled = readU32();
  const buildingsBuilt = readU32();
  const buildingsDestroyed = readU32();
  const wallsBuilt = readU32();
  const wallsDestroyed = readU32();
  const peakIncomePerSec = readI32();
  const coreDamageTaken = readU32();
  const pylonsLost = readU32();
  const serializedTurretCount = readU32();
  const active = readU32();
  const s0 = readU32();
  const s1 = readU32();
  const s2 = readU32();
  const s3 = readU32();

  const half = config.coreHalfExtent;
  if (
    coreTileX - half < 0 ||
    coreTileX + half >= config.width ||
    coreTileY - half < 0 ||
    coreTileY + half >= config.height
  ) {
    throw new RangeError(
      `SwarmSim.deserialize: coreTile (${coreTileX},${coreTileY}) with halfExtent=${half} out of bounds (${config.width}x${config.height})`,
    );
  }
  if (coreMaxHp < 1 || coreHp < 0 || coreHp > coreMaxHp) {
    throw new RangeError(
      `SwarmSim.deserialize: invalid coreHp (${coreHp}) / coreMaxHp (${coreMaxHp})`,
    );
  }
  if (incomeAccumTicks < 0 || incomeAccumTicks >= SIM_TICK_HZ) {
    throw new RangeError(
      `SwarmSim.deserialize: invalid incomeAccumTicks (${incomeAccumTicks})`,
    );
  }

  if (nextWaveBurstIndex > WAVE_SPAWN_BURSTS.length) {
    throw new Error(
      `SwarmSim.deserialize: nextWaveBurstIndex (${nextWaveBurstIndex}) exceeds burst count (${WAVE_SPAWN_BURSTS.length})`,
    );
  }

  if (active > config.maxUnits) {
    throw new Error(
      `SwarmSim.deserialize: activeUnits (${active}) exceeds maxUnits (${config.maxUnits})`,
    );
  }

  const mapSize = config.width * config.height;
  if (serializedTurretCount > mapSize) {
    throw new Error(
      `SwarmSim.deserialize: turretCount (${serializedTurretCount}) exceeds mapSize (${mapSize})`,
    );
  }

  if (serializedPortalCount > mapSize) {
    throw new Error(
      `SwarmSim.deserialize: portalCount (${serializedPortalCount}) exceeds mapSize (${mapSize})`,
    );
  }

  if (((s0 | s1 | s2 | s3) >>> 0) === 0) {
    throw new RangeError(
      'SwarmSim.deserialize: all-zero PRNG state is invalid for xoshiro128**',
    );
  }

  const expectedByteLength =
    headerBytes +
    mapSize * SNAPSHOT_WORLD_BYTES_PER_CELL +
    serializedPortalCount * SNAPSHOT_PORTAL_BYTES +
    serializedTurretCount +
    active * SNAPSHOT_UNIT_BYTES;
  if (bytes.byteLength !== expectedByteLength) {
    throw new Error(
      `SwarmSim.deserialize: payload length mismatch (${bytes.byteLength} !== ${expectedByteLength})`,
    );
  }

  return {
    magic,
    formatVersion,
    payloadFlags,
    simVersion: decodedVersion,
    headerByteLength: headerBytes,
    expectedByteLength,
    seed,
    tick,
    branchId,
    worldVersion,
    terrainVersion,
    config,
    matchStatus,
    turretCount: serializedTurretCount,
    activeUnits: active,
    portalCount: serializedPortalCount,
    coreTileX,
    coreTileY,
    coreHp,
    coreMaxHp,
    credits,
    incomeAccumTicks,
    wave,
    nextWaveBurstIndex,
    matchEndTick,
    totalSpawned,
    totalKilled,
    buildingsBuilt,
    buildingsDestroyed,
    wallsBuilt,
    wallsDestroyed,
    s0,
    s1,
    s2,
    s3,
    peakIncomePerSec,
    coreDamageTaken,
    pylonsLost,
  };
}

/**
 * Pure 0-sim Snapshot v7 header validator & inspector for RoomDO upload and replay export checks.
 * Validates magic, formatVersion, payloadFlags/reserved words, simVersion, seed, tick,
 * canonical 100-byte SwarmSimConfig, Core bounds/HP, PRNG non-zero state, and exact expectedByteLength
 * without allocating SwarmState.
 */
export function inspectSnapshotHeader(
  bytes: Uint8Array,
  expectedSimVersion: string | null = SIM_VERSION,
): SnapshotHeaderInfo {
  const parsed = parseSnapshotHeaderInternal(bytes, expectedSimVersion);
  return {
    magic: parsed.magic,
    formatVersion: parsed.formatVersion,
    payloadFlags: parsed.payloadFlags,
    simVersion: parsed.simVersion,
    headerByteLength: parsed.headerByteLength,
    expectedByteLength: parsed.expectedByteLength,
    seed: parsed.seed,
    tick: parsed.tick,
    branchId: parsed.branchId,
    worldVersion: parsed.worldVersion,
    terrainVersion: parsed.terrainVersion,
    config: parsed.config,
    matchStatus: parsed.matchStatus,
    turretCount: parsed.turretCount,
    activeUnits: parsed.activeUnits,
    portalCount: parsed.portalCount,
  };
}

/**
 * Serialize authoritative `SwarmState` into a flat little-endian Snapshot v7 binary buffer:
 * - Header (`244` bytes on `'0.3.0'`): 12-byte prefix + aligned `simVersion` + static config/map words + mutable tick/PRNG words.
 * - Static body section: `tiles` (`mapSize` bytes) first immediately after header, then `portalCoords` + `portalFrontMask`.
 * - Mutable body section: `buildings`, `buildingHp`, `buildingMaxHp`, `buildingCapacitor`, `turretCooldowns`, and `activeUnits` SoA.
 */
export function serializeSwarmState(
  state: SwarmState,
  simVersion: string = SIM_VERSION,
): Uint8Array {
  const versionLen = simVersion.length;
  if (versionLen === 0 || versionLen > SNAPSHOT_MAX_VERSION_LEN || !isValidSemver(simVersion)) {
    throw new RangeError(`SwarmSim.serialize: invalid SemVer simVersion "${simVersion}"`);
  }
  const versionPaddedLen = align4(versionLen);
  const headerBytes =
    SNAPSHOT_FIXED_PREFIX_BYTES + versionPaddedLen + SNAPSHOT_SCALAR_I32_COUNT * 4;

  const mapSize = state.mapSize;
  const turretCount = state.turretCount;
  const active = state.activeUnits;
  const portalCount = state.portalCount;
  const staticBodyBytes =
    mapSize * SNAPSHOT_STATIC_TILE_BYTES_PER_CELL + portalCount * SNAPSHOT_PORTAL_BYTES;
  const mutableBodyBytes =
    mapSize * SNAPSHOT_MUTABLE_BUILDING_BYTES_PER_CELL +
    turretCount +
    active * SNAPSHOT_UNIT_BYTES;
  const totalBytes = headerBytes + staticBodyBytes + mutableBodyBytes;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  // Fixed 12-byte prefix + 4-byte aligned simVersion
  view.setUint32(off, SNAPSHOT_MAGIC, true);
  off += 4;
  view.setUint16(off, SNAPSHOT_FORMAT_VERSION, true);
  off += 2;
  view.setUint16(off, versionLen, true);
  off += 2;
  view.setUint16(off, SNAPSHOT_PAYLOAD_FLAG_RAW_FULL, true);
  off += 2;
  view.setUint16(off, 0, true);
  off += 2;
  for (let i = 0; i < versionLen; i++) {
    out[off + i] = simVersion.charCodeAt(i) & 0xff;
  }
  off += versionPaddedLen;

  const writeU32 = (val: number): void => {
    view.setUint32(off, val >>> 0, true);
    off += 4;
  };
  const writeI32 = (val: number): void => {
    view.setInt32(off, val | 0, true);
    off += 4;
  };

  // Static header section (124 B)
  writeU32(state.seed);
  writeU32(state.terrainVersion);
  writeSwarmConfigLE(state.config, out, off);
  off += SWARM_CONFIG_BYTE_LENGTH;
  writeI32(state.coreTileX);
  writeI32(state.coreTileY);
  writeI32(state.coreMaxHp);
  writeU32(portalCount);

  // Mutable header section (100 B)
  const prngState = state.prng.getState();
  writeU32(state.tick);
  writeU32(state.branchId);
  writeU32(state.worldVersion);
  writeI32(state.coreHp);
  writeI32(state.credits);
  writeI32(state.incomeAccumTicks);
  writeU32(state.wave);
  writeU32(state.nextWaveBurstIndex);
  writeU32(state.matchStatus);
  writeU32(state.matchEndTick);
  writeU32(state.totalSpawned);
  writeU32(state.totalKilled);
  writeU32(state.buildingsBuilt);
  writeU32(state.buildingsDestroyed);
  writeU32(state.wallsBuilt);
  writeU32(state.wallsDestroyed);
  writeI32(state.peakIncomePerSec);
  writeU32(state.coreDamageTaken);
  writeU32(state.pylonsLost);
  writeU32(turretCount);
  writeU32(active);
  writeU32(prngState[0]);
  writeU32(prngState[1]);
  writeU32(prngState[2]);
  writeU32(prngState[3]);

  // Static body section: static `tiles` first immediately after header, then static portals
  out.set(state.tiles, off);
  off += mapSize;
  if (portalCount > 0) {
    off = writeI32SliceLE(out, view, off, state.portalCoords, portalCount * 2);
    out.set(state.portalFrontMask.subarray(0, portalCount), off);
    off += portalCount;
  }

  // Mutable body section: buildings, HP/MaxHP/Capacitor slices, turret cooldowns, active unit SoA
  out.set(state.buildings, off);
  off += mapSize;
  off = writeU16SliceLE(out, view, off, state.buildingHp, mapSize);
  off = writeU16SliceLE(out, view, off, state.buildingMaxHp, mapSize);
  off = writeU16SliceLE(out, view, off, state.buildingCapacitor, mapSize);

  for (let i = 0; i < turretCount; i++) {
    const cell = state.turretCells[i] ?? 0;
    out[off + i] = state.buildingCooldown[cell] ?? 0;
  }
  off += turretCount;

  if (active > 0) {
    off = writeI32SliceLE(out, view, off, state.prevX, active);
    off = writeI32SliceLE(out, view, off, state.prevY, active);
    off = writeI32SliceLE(out, view, off, state.currX, active);
    off = writeI32SliceLE(out, view, off, state.currY, active);
    off = writeI32SliceLE(out, view, off, state.vx, active);
    off = writeI32SliceLE(out, view, off, state.vy, active);
    off = writeU16SliceLE(out, view, off, state.hp, active);
    off = writeU16SliceLE(out, view, off, state.maxHp, active);
    out.set(state.kind.subarray(0, active), off);
    off += active;
    out.set(state.flags.subarray(0, active), off);
    off += active;
    out.set(state.attackCooldown.subarray(0, active), off);
    off += active;
    out.set(state.slowTicks.subarray(0, active), off);
    off += active;
  }

  if (off !== totalBytes) {
    throw new Error(`SwarmSim.serialize size mismatch: wrote ${off}, expected ${totalBytes}`);
  }

  return out;
}

/**
 * Validate and deserialize a Snapshot v7 binary buffer into `existingState` (reusing typed arrays
 * when dimensions & `maxUnits` match, or allocating fresh state otherwise).
 * Pre-validates every tile, portal, building, HP invariant, and active unit before mutating `existingState`.
 */
export function deserializeSwarmState(
  bytes: Uint8Array,
  existingState: SwarmState | null,
  expectedSimVersion: string | null = SIM_VERSION,
): SwarmState {
  const parsed = parseSnapshotHeaderInternal(bytes, expectedSimVersion);
  const {
    config,
    seed,
    tick,
    branchId,
    worldVersion,
    terrainVersion,
    coreTileX,
    coreTileY,
    coreHp,
    coreMaxHp,
    credits,
    incomeAccumTicks,
    wave,
    nextWaveBurstIndex,
    matchStatus,
    matchEndTick,
    totalSpawned,
    totalKilled,
    buildingsBuilt,
    buildingsDestroyed,
    wallsBuilt,
    wallsDestroyed,
    turretCount: serializedTurretCount,
    activeUnits: active,
    s0,
    s1,
    s2,
    s3,
    peakIncomePerSec,
    coreDamageTaken,
    pylonsLost,
    portalCount: serializedPortalCount,
  } = parsed;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mapSize = config.width * config.height;

  const tilesOff = parsed.headerByteLength;
  const portalCoordsOff = tilesOff + mapSize;
  const portalMaskOff = portalCoordsOff + serializedPortalCount * 8;
  const buildingsOff = portalMaskOff + serializedPortalCount;
  const buildingHpOff = buildingsOff + mapSize;
  const buildingMaxHpOff = buildingHpOff + mapSize * 2;
  const buildingCapacitorOff = buildingMaxHpOff + mapSize * 2;
  const turretCooldownOff = buildingCapacitorOff + mapSize * 2;
  const unitsOff = turretCooldownOff + serializedTurretCount;

  // Pre-validate portal coordinates & portalFrontMask bitmasks
  const validFrontBits = SPAWN_FRONT_PORTAL_MASKS[SPAWN_FRONT_ALL];
  for (let p = 0; p < serializedPortalCount; p++) {
    const px = view.getInt32(portalCoordsOff + p * 8, true);
    const py = view.getInt32(portalCoordsOff + p * 8 + 4, true);
    if (px < 0 || px >= config.width || py < 0 || py >= config.height) {
      throw new RangeError(
        `SwarmSim.deserialize: portal #${p} (${px},${py}) out of bounds (${config.width}x${config.height})`,
      );
    }
    const frontMask = bytes[portalMaskOff + p] ?? 0;
    if (frontMask === 0 || (frontMask & ~validFrontBits) !== 0) {
      throw new RangeError(
        `SwarmSim.deserialize: invalid portalFrontMask 0x${frontMask.toString(16)} at portal #${p}`,
      );
    }
  }

  // Pre-validate world tile/building IDs, building HP invariants, Core center cell, and turret count
  const tileIdLimit = TILE_DEF_BY_ID.length;
  const buildingIdLimit = BUILDING_DEF_BY_ID.length;
  let countedTurrets = 0;

  for (let cell = 0; cell < mapSize; cell++) {
    const t = bytes[tilesOff + cell] ?? 0xff;
    if (t >= tileIdLimit) {
      throw new RangeError(
        `SwarmSim.deserialize: invalid tileId ${t} at cell ${cell}`,
      );
    }
    const b = bytes[buildingsOff + cell] ?? 0xff;
    if (b >= buildingIdLimit) {
      throw new RangeError(
        `SwarmSim.deserialize: invalid buildingId ${b} at cell ${cell}`,
      );
    }
    const bhp = view.getUint16(buildingHpOff + cell * 2, true);
    const bmax = view.getUint16(buildingMaxHpOff + cell * 2, true);
    if (b === BUILDING_NONE) {
      if (bhp !== 0 || bmax !== 0) {
        throw new RangeError(
          `SwarmSim.deserialize: non-zero HP (${bhp}/${bmax}) on empty cell ${cell}`,
        );
      }
    } else {
      if (bhp < 1 || bmax < bhp) {
        throw new RangeError(
          `SwarmSim.deserialize: invalid building HP (${bhp}/${bmax}) at cell ${cell}`,
        );
      }
      if (getBuildingDef(b).isTurret) {
        countedTurrets++;
      }
    }
  }

  const coreCenterCell = coreTileY * config.width + coreTileX;
  if ((bytes[buildingsOff + coreCenterCell] ?? BUILDING_NONE) !== BUILDING_CORE) {
    throw new Error(
      `SwarmSim.deserialize: core center cell (${coreTileX},${coreTileY}) does not hold BUILDING_CORE`,
    );
  }

  if (countedTurrets !== serializedTurretCount) {
    throw new Error(
      `SwarmSim.deserialize: turretCount mismatch (${countedTurrets} !== ${serializedTurretCount})`,
    );
  }

  // Pre-validate active unit SoA slices (coordinates, hp[i] >= 1 blocking 0-HP zombies, kind, flags)
  if (active > 0) {
    const maxWorldX = (config.width << Q10_SHIFT) - 1;
    const maxWorldY = (config.height << Q10_SHIFT) - 1;
    const prevXOff = unitsOff;
    const prevYOff = unitsOff + active * 4;
    const currXOff = unitsOff + active * 8;
    const currYOff = unitsOff + active * 12;
    const hpOff = unitsOff + active * 24;
    const maxHpOff = unitsOff + active * 26;
    const kindOff = unitsOff + active * 28;
    const flagsOff = unitsOff + active * 29;

    for (let i = 0; i < active; i++) {
      const px = view.getInt32(prevXOff + i * 4, true);
      const py = view.getInt32(prevYOff + i * 4, true);
      const cx = view.getInt32(currXOff + i * 4, true);
      const cy = view.getInt32(currYOff + i * 4, true);
      if (
        px < 0 ||
        px > maxWorldX ||
        cx < 0 ||
        cx > maxWorldX ||
        py < 0 ||
        py > maxWorldY ||
        cy < 0 ||
        cy > maxWorldY
      ) {
        throw new RangeError(
          `SwarmSim.deserialize: unit #${i} coordinates out of Q10 bounds`,
        );
      }

      const unitHp = view.getUint16(hpOff + i * 2, true);
      const unitMaxHp = view.getUint16(maxHpOff + i * 2, true);
      if (unitHp < 1 || unitMaxHp < unitHp) {
        throw new RangeError(
          `SwarmSim.deserialize: invalid active unit #${i} hp (${unitHp}/${unitMaxHp})`,
        );
      }

      const unitKind = bytes[kindOff + i] ?? 0xff;
      if (unitKind >= UNIT_KIND_COUNT) {
        throw new RangeError(
          `SwarmSim.deserialize: invalid unit kind ${unitKind} at unit #${i}`,
        );
      }

      const unitFlags = bytes[flagsOff + i] ?? 0xff;
      if ((unitFlags & ~KNOWN_UNIT_FLAGS_MASK) !== 0) {
        throw new RangeError(
          `SwarmSim.deserialize: invalid unit flags 0x${unitFlags.toString(16)} at unit #${i}`,
        );
      }
    }
  }

  const state =
    existingState === null ||
    existingState.width !== config.width ||
    existingState.height !== config.height ||
    existingState.maxUnits !== config.maxUnits
      ? createSwarmState(seed, config)
      : existingState;
  if (state === existingState) {
    state.config = { ...config };
  }

  state.seed = seed;
  state.tick = tick;
  state.branchId = branchId;
  state.worldVersion = worldVersion;
  state.terrainVersion = terrainVersion;
  state.hasStructuralWorldChange = true;
  state.coreTileX = coreTileX;
  state.coreTileY = coreTileY;
  state.coreHp = coreHp;
  state.coreMaxHp = coreMaxHp;
  state.credits = credits;
  state.incomeAccumTicks = incomeAccumTicks;
  state.wave = wave;
  state.nextWaveBurstIndex = nextWaveBurstIndex;
  state.matchStatus = matchStatus;
  state.matchEndTick = matchEndTick;
  state.totalSpawned = totalSpawned;
  state.totalKilled = totalKilled;
  state.buildingsBuilt = buildingsBuilt;
  state.buildingsDestroyed = buildingsDestroyed;
  state.wallsBuilt = wallsBuilt;
  state.wallsDestroyed = wallsDestroyed;
  state.peakIncomePerSec = peakIncomePerSec;
  state.coreDamageTaken = coreDamageTaken;
  state.pylonsLost = pylonsLost;
  state.activeUnits = active;
  resetTickFx(state);
  state.prng.setState(s0, s1, s2, s3);

  // Restore static body section: tiles + variable-length portal arrays
  let off = parsed.headerByteLength;
  state.tiles.set(bytes.subarray(off, off + mapSize));
  off += mapSize;

  state.portalCount = serializedPortalCount;
  if (serializedPortalCount > 0) {
    if (state.portalCoords.length < serializedPortalCount * 2) {
      state.portalCoords = new Int32Array(serializedPortalCount * 2);
    }
    if (state.portalFrontMask.length < serializedPortalCount) {
      state.portalFrontMask = new Uint8Array(serializedPortalCount);
    }
    off = readI32SliceLE(bytes, view, off, state.portalCoords, serializedPortalCount * 2);
    state.portalFrontMask.set(bytes.subarray(off, off + serializedPortalCount));
    off += serializedPortalCount;
  }

  // Restore mutable body section: buildings, HP/MaxHP/Capacitor, turret cooldowns, active unit SoA
  state.buildings.set(bytes.subarray(off, off + mapSize));
  off += mapSize;
  off = readU16SliceLE(bytes, view, off, state.buildingHp, mapSize);
  off = readU16SliceLE(bytes, view, off, state.buildingMaxHp, mapSize);
  off = readU16SliceLE(bytes, view, off, state.buildingCapacitor, mapSize);

  off += serializedTurretCount;

  if (active > 0) {
    off = readI32SliceLE(bytes, view, off, state.prevX, active);
    off = readI32SliceLE(bytes, view, off, state.prevY, active);
    off = readI32SliceLE(bytes, view, off, state.currX, active);
    off = readI32SliceLE(bytes, view, off, state.currY, active);
    off = readI32SliceLE(bytes, view, off, state.vx, active);
    off = readI32SliceLE(bytes, view, off, state.vy, active);
    off = readU16SliceLE(bytes, view, off, state.hp, active);
    off = readU16SliceLE(bytes, view, off, state.maxHp, active);
    state.kind.set(bytes.subarray(off, off + active));
    off += active;
    state.flags.set(bytes.subarray(off, off + active));
    off += active;
    state.attackCooldown.set(bytes.subarray(off, off + active));
    off += active;
    state.slowTicks.set(bytes.subarray(off, off + active));
    off += active;
  }

  if (off !== parsed.expectedByteLength) {
    throw new Error(
      `SwarmSim.deserialize read offset mismatch: read ${off}, expected ${parsed.expectedByteLength}`,
    );
  }

  // Recompute derived flow fields, BFS power network, and canonical turretCells order
  state.buildingCooldown.fill(0);
  rebuildTopology(state);

  if (state.turretCount !== serializedTurretCount) {
    throw new Error(
      `SwarmSim.deserialize: turretCount mismatch (${state.turretCount} !== ${serializedTurretCount})`,
    );
  }
  for (let i = 0; i < serializedTurretCount; i++) {
    const cell = state.turretCells[i] ?? 0;
    state.buildingCooldown[cell] = bytes[turretCooldownOff + i] ?? 0;
  }

  return state;
}
