import {
  DIR8_DX,
  DIR8_DY,
  DIR8_VX_Q10,
  DIR8_VY_Q10,
  DIR_NONE,
  clampInt,
  distSq,
  isqrt,
  mulQ10,
  tileCenterQ10,
} from '../../engine/sim/fixed.ts';
import {
  FNV1A_OFFSET_BASIS,
  combineSubsystemHashes,
  fnv1aBytes,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU16Array,
  fnv1aU32,
} from '../../engine/sim/hash.ts';
import { compareCommands } from '../../engine/sim/timeline.ts';
import {
  FX_STRIDE_I32,
  Q10_SCALE,
  Q10_SHIFT,
  SIM_TICK_HZ,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../../engine/sim/types.ts';
import type {
  PackedFrameMeta,
  SimModule,
  SubsystemHashes,
} from '../../engine/sim/types.ts';
import {
  BUILDING_CORE,
  BUILDING_DEF_BY_ID,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_WALL,
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  COMBAT_TUNING,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_KILL_POP,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  KNOWN_UNIT_FLAGS_MASK,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SIM_TUNING,
  SIM_VERSION,
  SPAWN_CONFIG,
  SPAWN_FRONT_ALL,
  SPAWN_FRONT_EDGES,
  SPAWN_FRONT_PORTAL_MASKS,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEF_BY_ID,
  UNIT_FLAG_ATTACKING,
  UNIT_FLAG_BLOCKED,
  UNIT_FLAG_NONE,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_COUNT,
  UNIT_KIND_SWARMER,
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  computeTurretHitDamage,
  computeUnitMeleeDamage,
  getBuildingBuildCost,
  getBuildingDef,
  getBuildingMaxHp,
  getBuildingRefundCredits,
  getNextWavePhaseStartTick,
  getTileDef,
  getTurretDef,
  getUnitAttackCooldownTicks,
  getUnitAttackDamage,
  getUnitDef,
  getUnitMaxHp,
  getUnitSpeedQ10,
  getWavePhaseForTick,
  isCommandAllowedInConfig,
  scaleWaveGroupCount,
  validateSwarmConfig,
} from './config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  SpawnFrontId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
  TurretDef,
  TurretTargetPriority,
} from './config.ts';
import { generateDeterministicMap } from './mapGen.ts';
import { validateBuildingPlacement } from './placement.ts';
import {
  createSwarmState,
  inMapBounds,
  isSolidCell,
  pushFxEvent,
  rebuildTopology,
  refreshPowerCounters,
  removeUnitSwap,
  resetTickFx,
  spawnUnit,
} from './state.ts';
import type { SwarmState } from './state.ts';

/** Snapshot magic "PFSS" (Pylon Fall Sim Snapshot) in little-endian u32. */
export const SNAPSHOT_MAGIC = 0x53534650 as const;
export const SNAPSHOT_FORMAT_VERSION = 6 as const;

/** Number of 32-bit scalar header fields after the aligned version prefix. */
export const SNAPSHOT_SCALAR_I32_COUNT = 56 as const;
const SNAPSHOT_MAX_VERSION_LEN = 64 as const;
const SNAPSHOT_WORLD_BYTES_PER_CELL = 8 as const;
const SNAPSHOT_UNIT_BYTES = 32 as const;
/** Bytes per serialized portal: 2 x Int32 coords (8) + 1 x Uint8 frontMask (1). */
const SNAPSHOT_PORTAL_BYTES = 9 as const;

export interface SnapshotHeaderInfo {
  readonly magic: number;
  readonly formatVersion: number;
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

function packFxParam(splashRadiusQ10: number, durationTicks: number): number {
  return ((splashRadiusQ10 & 0xffff) | ((durationTicks & 0xff) << 16)) | 0;
}

function getBuildingDamageTier(hp: number, maxHp: number): number {
  if (maxHp <= 0 || hp <= 0) return 0;
  const pct100 = hp * 100;
  if (pct100 < maxHp * SIM_TUNING.damageCriticalRatioPct) return 1;
  if (pct100 < maxHp * SIM_TUNING.damageMidRatioPct) return 2;
  return 3;
}

function isCoreCritical(coreHp: number, coreMaxHp: number): boolean {
  if (coreMaxHp <= 0) return false;
  return coreHp * 100 <= coreMaxHp * SIM_TUNING.coreCriticalRatioPct;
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

function decodeMapLayoutId(raw: number): MapLayoutId {
  if (raw === MAP_LAYOUT_CANYON) return MAP_LAYOUT_CANYON;
  if (raw === MAP_LAYOUT_OPEN) return MAP_LAYOUT_OPEN;
  throw new Error(`SwarmSim.deserialize: invalid mapLayoutId ${raw}`);
}

function decodeWaveDirectorFlag(raw: number): boolean {
  if (raw === 0) return false;
  if (raw === 1) return true;
  throw new RangeError(`SwarmSim.deserialize: invalid waveDirectorEnabled flag ${raw}`);
}

function parseSnapshotHeaderInternal(
  bytes: Uint8Array,
  expectedSimVersion: string | null,
): ParsedSnapshotHeader {
  if (bytes.byteLength < 8) {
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
  const versionPaddedLen = align4(versionLen);
  const headerBytes = 8 + versionPaddedLen + SNAPSHOT_SCALAR_I32_COUNT * 4;
  if (bytes.byteLength < headerBytes) {
    throw new Error(
      `SwarmSim.deserialize: truncated header (${bytes.byteLength} < ${headerBytes} bytes)`,
    );
  }

  let decodedVersion = '';
  for (let i = 0; i < versionLen; i++) {
    decodedVersion += String.fromCharCode(bytes[off + i] ?? 0);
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

  const seed = readU32();
  const tick = readU32();
  const branchId = readU32();
  const worldVersion = readU32();
  const terrainVersion = readU32();

  const rawConfig = {
    width: readI32(),
    height: readI32(),
    maxUnits: readI32(),
    presetId: readI32(),
    coreHalfExtent: readI32(),
    startingCredits: readI32(),
    wallBuildCost: readI32(),
    wallRefundCredits: readI32(),
    wallMaxHp: readI32(),
    coreMaxHp: readI32(),
    passiveIncomePerSec: readI32(),
    unitSpeedQ10: readI32(),
    unitMaxHp: readI32(),
    unitAttackDamage: readI32(),
    unitAttackCooldownTicks: readI32(),
    steeringKeepQ10: readI32(),
    separationRadiusQ10: readI32(),
    separationWeightQ10: readI32(),
    separationMaxNeighbors: readI32(),
    unitCollisionRadiusQ10: readI32(),
    initialSwarmCount: readI32(),
    waveDirectorEnabled: decodeWaveDirectorFlag(readI32()),
  };

  const coreTileX = readI32();
  const coreTileY = readI32();
  const coreHp = readI32();
  const coreMaxHp = readI32();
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
  const serializedTurretCount = readU32();
  const active = readU32();
  const s0 = readU32();
  const s1 = readU32();
  const s2 = readU32();
  const s3 = readU32();
  const mapLayoutId = decodeMapLayoutId(readI32());
  const peakIncomePerSec = readI32();
  const coreDamageTaken = readU32();
  const pylonsLost = readU32();
  const serializedPortalCount = readU32();
  const rulesFlags = readU32();
  const playerCount = readI32();

  const config: SwarmSimConfig = Object.freeze({
    ...rawConfig,
    mapLayoutId,
    rulesFlags,
    playerCount,
  });
  validateSwarmConfig(config);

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
    serializedTurretCount +
    active * SNAPSHOT_UNIT_BYTES +
    serializedPortalCount * SNAPSHOT_PORTAL_BYTES;
  if (bytes.byteLength !== expectedByteLength) {
    throw new Error(
      `SwarmSim.deserialize: payload length mismatch (${bytes.byteLength} !== ${expectedByteLength})`,
    );
  }

  return {
    magic,
    formatVersion,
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
 * Pure 0-sim Snapshot v6 header validator & inspector for RoomDO upload checks.
 * Validates magic, formatVersion, simVersion, seed, tick, full 25-field SwarmSimConfig,
 * Core bounds/HP, PRNG non-zero state, and exact expectedByteLength without allocating SwarmState.
 */
export function inspectSnapshotHeader(
  bytes: Uint8Array,
  expectedSimVersion: string | null = SIM_VERSION,
): SnapshotHeaderInfo {
  const parsed = parseSnapshotHeaderInternal(bytes, expectedSimVersion);
  return {
    magic: parsed.magic,
    formatVersion: parsed.formatVersion,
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

function countMatchingPortals(state: SwarmState, frontMask: number): number {
  let count = 0;
  for (let p = 0; p < state.portalCount; p++) {
    if (((state.portalFrontMask[p] ?? 0) & frontMask) !== 0) {
      count++;
    }
  }
  return count;
}

function pickMatchingPortalIndex(
  state: SwarmState,
  frontMask: number,
  matchCount: number,
  pick: number,
): number {
  if (matchCount <= 0) {
    return pick % state.portalCount;
  }
  let remaining = pick % matchCount;
  for (let p = 0; p < state.portalCount; p++) {
    if (((state.portalFrontMask[p] ?? 0) & frontMask) !== 0) {
      if (remaining === 0) return p;
      remaining--;
    }
  }
  return 0;
}

/**
 * Walk each active Spawn Portal along `state.flowField.flowDir` for up to
 * `TELEGRAPH_CONFIG.portalPathWaypoints` waypoints (striding `portalPathStepStride`
 * cells per recorded point). Unused trailing slots are padded with `-1, -1`.
 */
function buildPortalPaths(state: SwarmState): Int32Array {
  const { width, height, portalCount, portalCoords, buildings } = state;
  const flowDir = state.flowField.flowDir;
  const waypoints = TELEGRAPH_CONFIG.portalPathWaypoints;
  const stride = TELEGRAPH_CONFIG.portalPathStepStride;
  const out = new Int32Array(portalCount * waypoints * 2);
  out.fill(-1);

  for (let p = 0; p < portalCount; p++) {
    let tx = portalCoords[p * 2] ?? -1;
    let ty = portalCoords[p * 2 + 1] ?? -1;
    if (tx < 0 || tx >= width || ty < 0 || ty >= height) {
      continue;
    }

    const base = p * waypoints * 2;
    out[base] = tx;
    out[base + 1] = ty;

    let stopped = false;
    for (let w = 1; w < waypoints && !stopped; w++) {
      let moved = false;
      for (let s = 0; s < stride; s++) {
        const cell = ty * width + tx;
        const b = buildings[cell] ?? BUILDING_NONE;
        if (b !== BUILDING_NONE && getBuildingDef(b).isPowerSource) {
          stopped = true;
          break;
        }
        const dir = flowDir[cell] ?? DIR_NONE;
        if (dir === DIR_NONE) {
          stopped = true;
          break;
        }
        const nx = tx + (DIR8_DX[dir] ?? 0);
        const ny = ty + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
          stopped = true;
          break;
        }
        tx = nx;
        ty = ny;
        moved = true;
      }

      if (moved) {
        out[base + w * 2] = tx;
        out[base + w * 2 + 1] = ty;
      }
    }
  }

  return out;
}

function findEdgeFallbackTile(
  state: SwarmState,
  edge: number,
): { readonly tx: number; readonly ty: number } | null {
  const { width, height } = state;
  if (edge === 0) {
    for (let tx = 1; tx < width - 1; tx++) {
      if (!isSolidCell(state, width + tx)) return { tx, ty: 1 };
    }
  } else if (edge === 1) {
    const tx = width - 2;
    for (let ty = 1; ty < height - 1; ty++) {
      if (!isSolidCell(state, ty * width + tx)) return { tx, ty };
    }
  } else if (edge === 2) {
    const ty = height - 2;
    for (let tx = 1; tx < width - 1; tx++) {
      if (!isSolidCell(state, ty * width + tx)) return { tx, ty };
    }
  } else {
    for (let ty = 1; ty < height - 1; ty++) {
      if (!isSolidCell(state, ty * width + 1)) return { tx: 1, ty };
    }
  }
  return null;
}

function spawnSwarmBatch(
  state: SwarmState,
  tileX: number,
  tileY: number,
  requestedCount: number,
  rawUnitKind: number,
  spawnFront: SpawnFrontId = SPAWN_FRONT_ALL,
): number {
  const remaining = state.maxUnits - state.activeUnits;
  const count = requestedCount < remaining ? requestedCount : remaining;
  if (count <= 0) {
    return 0;
  }

  const { width, height, prng, config, portalCount, portalCoords } = state;
  const unitDef = getUnitDef(rawUnitKind);
  const unitKind = unitDef.id;
  const unitHp = getUnitMaxHp(config, unitKind);
  const perimeterMode = tileX < 0 || tileY < 0;
  const usePortals = perimeterMode && portalCount > 0;
  const frontMask = SPAWN_FRONT_PORTAL_MASKS[spawnFront];
  const matchingPortalCount = usePortals ? countMatchingPortals(state, frontMask) : 0;
  const portalSpread =
    count >= SPAWN_CONFIG.portalLargeBatchThreshold
      ? SPAWN_CONFIG.portalLargeBatchSpreadTiles
      : SPAWN_CONFIG.portalSpawnSpreadTiles;
  const frontEdges = SPAWN_FRONT_EDGES[spawnFront];
  const frontEdgeCount = frontEdges.length;
  let spawned = 0;

  for (let n = 0; n < count; n++) {
    let chosenTx = -1;
    let chosenTy = -1;
    let lastEdge = frontEdges[0] ?? 0;
    let lastPortalIdx = 0;

    for (let attempt = 0; attempt < SPAWN_CONFIG.placementAttempts; attempt++) {
      let tx: number;
      let ty: number;

      if (usePortals) {
        const poolCount = matchingPortalCount > 0 ? matchingPortalCount : portalCount;
        const pick = poolCount === 1 ? 0 : prng.nextInt(poolCount);
        const portalIdx = pickMatchingPortalIndex(
          state,
          frontMask,
          matchingPortalCount,
          pick,
        );
        lastPortalIdx = portalIdx;
        const px = portalCoords[portalIdx * 2] ?? 1;
        const py = portalCoords[portalIdx * 2 + 1] ?? 1;
        tx = clampInt(px + prng.nextRange(-portalSpread, portalSpread), 1, width - 2);
        ty = clampInt(py + prng.nextRange(-portalSpread, portalSpread), 1, height - 2);
      } else if (perimeterMode) {
        const edge =
          frontEdgeCount === 1
            ? (frontEdges[0] ?? 0)
            : (frontEdges[prng.nextInt(frontEdgeCount)] ?? 0);
        lastEdge = edge;
        const depth = prng.nextRange(
          SPAWN_CONFIG.perimeterDepthMin,
          SPAWN_CONFIG.perimeterDepthMax,
        );
        const margin = SPAWN_CONFIG.perimeterEdgeMargin;
        if (edge === 0) {
          tx = prng.nextRange(margin, width - 1 - margin);
          ty = depth;
        } else if (edge === 1) {
          tx = width - 1 - depth;
          ty = prng.nextRange(margin, height - 1 - margin);
        } else if (edge === 2) {
          tx = prng.nextRange(margin, width - 1 - margin);
          ty = height - 1 - depth;
        } else {
          tx = depth;
          ty = prng.nextRange(margin, height - 1 - margin);
        }
      } else {
        const spread = SPAWN_CONFIG.clusterSpreadTiles;
        tx = clampInt(tileX + prng.nextRange(-spread, spread), 1, width - 2);
        ty = clampInt(tileY + prng.nextRange(-spread, spread), 1, height - 2);
      }

      const cell = ty * width + tx;
      if (!isSolidCell(state, cell)) {
        chosenTx = tx;
        chosenTy = ty;
        break;
      }
    }

    if (chosenTx === -1) {
      if (portalCount > 0) {
        const fallbackIdx = usePortals ? lastPortalIdx : 0;
        const px = portalCoords[fallbackIdx * 2] ?? -1;
        const py = portalCoords[fallbackIdx * 2 + 1] ?? -1;
        if (inMapBounds(state, px, py) && !isSolidCell(state, py * width + px)) {
          chosenTx = px;
          chosenTy = py;
        }
      }
      if (chosenTx === -1) {
        const edgeFallback = perimeterMode
          ? findEdgeFallbackTile(state, lastEdge)
          : null;
        if (edgeFallback !== null) {
          chosenTx = edgeFallback.tx;
          chosenTy = edgeFallback.ty;
        } else {
          // Deterministic fallback along top perimeter row
          for (let tx = 1; tx < width - 1; tx++) {
            if (!isSolidCell(state, width + tx)) {
              chosenTx = tx;
              chosenTy = 1;
              break;
            }
          }
        }
      }
    }

    if (chosenTx === -1 || chosenTy === -1) {
      break;
    }

    const jitterX = prng.nextRange(
      SPAWN_CONFIG.tileJitterMinQ10,
      SPAWN_CONFIG.tileJitterMaxQ10,
    );
    const jitterY = prng.nextRange(
      SPAWN_CONFIG.tileJitterMinQ10,
      SPAWN_CONFIG.tileJitterMaxQ10,
    );
    const xQ10 = (tileCenterQ10(chosenTx) + jitterX) | 0;
    const yQ10 = (tileCenterQ10(chosenTy) + jitterY) | 0;

    if (spawnUnit(state, xQ10, yQ10, unitKind, unitHp) !== -1) {
      spawned++;
    }
  }

  return spawned;
}

/**
 * Deterministic 5-minute Wave Director driven strictly by WAVE_PHASE_DEFS / WAVE_SPAWN_BURSTS.
 * Advances `state.wave` and spawns scheduled perimeter bursts in canonical order with 0 allocations.
 */
function stepWaveDirector(state: SwarmState): void {
  if (!state.config.waveDirectorEnabled || state.matchStatus !== MATCH_STATUS_ACTIVE) {
    return;
  }

  const tick = state.tick;
  state.wave = getWavePhaseForTick(tick).id;

  const burstCount = WAVE_SPAWN_BURSTS.length;
  while (state.nextWaveBurstIndex < burstCount) {
    const burst = WAVE_SPAWN_BURSTS[state.nextWaveBurstIndex];
    if (burst === undefined || burst.triggerTick > tick) {
      break;
    }

    const groups = burst.groups;
    const playerCount = state.config.playerCount;
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      if (group !== undefined && group.count > 0) {
        const scaledCount = scaleWaveGroupCount(group.count, playerCount);
        if (scaledCount > 0) {
          spawnSwarmBatch(state, -1, -1, scaledCount, group.unitKind, burst.front);
        }
      }
    }

    // Emit expanding shockwave FX at each spawning portal for this wave burst
    if (state.portalCount > 0) {
      const frontMask = SPAWN_FRONT_PORTAL_MASKS[burst.front];
      const matchCount = countMatchingPortals(state, frontMask);
      const paramWord = packFxParam(burst.phaseId, COMBAT_TUNING.waveBurstFxDurationTicks);
      for (let p = 0; p < state.portalCount; p++) {
        if (matchCount > 0 && ((state.portalFrontMask[p] ?? 0) & frontMask) === 0) {
          continue;
        }
        const px = state.portalCoords[p * 2] ?? -1;
        const py = state.portalCoords[p * 2 + 1] ?? -1;
        if (px >= 0 && py >= 0) {
          const cxQ10 = tileCenterQ10(px);
          const cyQ10 = tileCenterQ10(py);
          pushFxEvent(state, FX_KIND_WAVE_BURST, cxQ10, cyQ10, cxQ10, cyQ10, paramWord);
        }
      }
    }

    state.nextWaveBurstIndex++;
  }
}

/** Evaluate deterministic victory (hold Core to 5:00) and defeat (Core HP reaches 0). */
function stepMatchOutcome(state: SwarmState): void {
  if (state.matchStatus !== MATCH_STATUS_ACTIVE) {
    return;
  }

  if (state.coreHp <= 0) {
    state.matchStatus = MATCH_STATUS_DEFEAT;
    state.matchEndTick = state.tick;
    return;
  }

  if (state.config.waveDirectorEnabled && state.tick >= MATCH_CONFIG.durationTicks) {
    state.matchStatus = MATCH_STATUS_VICTORY;
    state.matchEndTick = state.tick;
  }
}

function areCommandsSorted(commands: readonly SwarmCommand[]): boolean {
  for (let i = 1; i < commands.length; i++) {
    const prev = commands[i - 1];
    const curr = commands[i];
    if (prev !== undefined && curr !== undefined && compareCommands(prev, curr) > 0) {
      return false;
    }
  }
  return true;
}

function applyCommand(state: SwarmState, cmd: SwarmCommand): void {
  const {
    width,
    config,
    tiles,
    buildings,
    buildingHp,
    buildingMaxHp,
    buildingCapacitor,
    buildingCooldown,
  } = state;

  if (!isCommandAllowedInConfig(config, cmd)) {
    return;
  }

  switch (cmd.kind) {
    case CMD_PLACE_BUILDING: {
      const requestedId = cmd.arg0 === BUILDING_NONE ? BUILDING_WALL : cmd.arg0;
      const def = getBuildingDef(requestedId);
      const reject = validateBuildingPlacement(
        tiles,
        buildings,
        width,
        state.height,
        state.credits,
        config,
        cmd.tileX,
        cmd.tileY,
        def.id,
      );
      if (reject !== 'none') return;

      const cell = cmd.tileY * width + cmd.tileX;
      const cost = getBuildingBuildCost(config, def.id);
      const rawMaxHp = getBuildingMaxHp(config, def.id);
      const clampedHp = rawMaxHp > 0xffff ? 0xffff : rawMaxHp < 1 ? 1 : rawMaxHp;

      state.credits = (state.credits - cost) | 0;
      buildings[cell] = def.id;
      buildingHp[cell] = clampedHp;
      buildingMaxHp[cell] = clampedHp;
      buildingCapacitor[cell] = 0;
      buildingCooldown[cell] = 0;

      state.buildingsBuilt = (state.buildingsBuilt + 1) >>> 0;
      if (def.id === BUILDING_WALL) {
        state.wallsBuilt = (state.wallsBuilt + 1) >>> 0;
      }
      state.topologyDirty = true;
      state.hasStructuralWorldChange = true;
      state.worldVersion = (state.worldVersion + 1) >>> 0;
      return;
    }

    case CMD_REMOVE_BUILDING: {
      if (!inMapBounds(state, cmd.tileX, cmd.tileY)) return;
      const cell = cmd.tileY * width + cmd.tileX;
      const existing = buildings[cell] ?? BUILDING_NONE;
      const def = getBuildingDef(existing);
      if (!def.removable) return;

      buildings[cell] = BUILDING_NONE;
      buildingHp[cell] = 0;
      buildingMaxHp[cell] = 0;
      buildingCapacitor[cell] = 0;
      buildingCooldown[cell] = 0;
      state.credits = (state.credits + getBuildingRefundCredits(config, def.id)) | 0;
      state.topologyDirty = true;
      state.hasStructuralWorldChange = true;
      state.worldVersion = (state.worldVersion + 1) >>> 0;
      return;
    }

    case CMD_SPAWN_SWARM: {
      const count = cmd.arg0 > 0 ? cmd.arg0 : 0;
      const kind = cmd.arg1 >= 0 ? cmd.arg1 : UNIT_KIND_SWARMER;
      spawnSwarmBatch(state, cmd.tileX, cmd.tileY, count, kind);
      return;
    }

    case CMD_CLEAR_UNITS: {
      state.activeUnits = 0;
      return;
    }

    default:
      return;
  }
}

function stepPowerAndEconomy(state: SwarmState): void {
  const {
    buildings,
    buildingConnected,
    buildingCapacitor,
    buildingPowerState,
    powerNodeCells,
    powerNodeCount,
  } = state;

  let powerStateTransitioned = false;
  let visualCapacitorStep = false;
  const stepInterval = SIM_TUNING.capacitorVisualStepTicks;

  for (let i = 0; i < powerNodeCount; i++) {
    const cell = powerNodeCells[i] ?? 0;
    const def = getBuildingDef(buildings[cell] ?? BUILDING_NONE);
    if (def.capacitorTicks <= 0) {
      continue;
    }

    if ((buildingConnected[cell] ?? 0) !== 0) {
      buildingCapacitor[cell] = def.capacitorTicks;
      if ((buildingPowerState[cell] ?? POWER_STATE_UNPOWERED) !== POWER_STATE_POWERED) {
        buildingPowerState[cell] = POWER_STATE_POWERED;
        powerStateTransitioned = true;
      }
    } else {
      const prevCap = buildingCapacitor[cell] ?? 0;
      if (prevCap > 0) {
        const nextCap = prevCap - 1;
        buildingCapacitor[cell] = nextCap;
        if (nextCap === 0) {
          buildingPowerState[cell] = POWER_STATE_UNPOWERED;
          powerStateTransitioned = true;
        } else {
          buildingPowerState[cell] = POWER_STATE_DRAINING;
          if (stepInterval > 0 && nextCap % stepInterval === 0) {
            visualCapacitorStep = true;
          }
        }
      }
    }
  }

  if (powerStateTransitioned) {
    refreshPowerCounters(state);
    state.hasStructuralWorldChange = true;
    state.worldVersion = (state.worldVersion + 1) >>> 0;
  } else if (visualCapacitorStep) {
    state.worldVersion = (state.worldVersion + 1) >>> 0;
  }

  // Passive + active Ore Extractor economy income (every SIM_TICK_HZ = 20 ticks)
  state.incomeAccumTicks = (state.incomeAccumTicks + 1) | 0;
  if (state.incomeAccumTicks >= SIM_TICK_HZ) {
    state.incomeAccumTicks = 0;
    state.credits = (state.credits + state.incomePerSec) | 0;
  }
}

/**
 * 0-GC spatial-grid target selection for a turret.
 * Deterministic tie-breaking: highest priorityScore, smallest distSq, lowest unit index.
 */
function findTurretTarget(
  state: SwarmState,
  centerX: number,
  centerY: number,
  rangeQ10: number,
  priority: TurretTargetPriority,
): number {
  const { spatialGrid, currX, currY, hp, kind, slowTicks } = state;
  const shift = spatialGrid.cellShift;
  const gridW = spatialGrid.width;
  const minCx = clampInt((centerX - rangeQ10) >> shift, 0, gridW - 1);
  const maxCx = clampInt((centerX + rangeQ10) >> shift, 0, gridW - 1);
  const minCy = clampInt((centerY - rangeQ10) >> shift, 0, spatialGrid.height - 1);
  const maxCy = clampInt((centerY + rangeQ10) >> shift, 0, spatialGrid.height - 1);

  const rangeSq = rangeQ10 * rangeQ10;
  const cellStart = spatialGrid.cellStart;
  const sortedUnitIds = spatialGrid.sortedUnitIds;

  let bestId = -1;
  let bestScore = -1;
  let bestDistSq = rangeSq;

  for (let cy = minCy; cy <= maxCy; cy++) {
    const rowOffset = cy * gridW;
    for (let cx = minCx; cx <= maxCx; cx++) {
      const cell = rowOffset + cx;
      const start = cellStart[cell] ?? 0;
      const end = cellStart[cell + 1] ?? 0;
      for (let k = start; k < end; k++) {
        const uid = sortedUnitIds[k] ?? 0;
        if ((hp[uid] ?? 0) === 0) continue;

        const dx = (currX[uid] ?? 0) - centerX;
        const dy = (currY[uid] ?? 0) - centerY;
        const dSq = distSq(dx, dy);
        if (dSq > rangeSq) continue;

        let score = 0;
        if (priority === 'armored') {
          score = getUnitDef(kind[uid] ?? 0).armor;
        } else if (priority === 'unslowed') {
          score = (slowTicks[uid] ?? 0) === 0 ? 1 : 0;
        }

        if (
          bestId === -1 ||
          score > bestScore ||
          (score === bestScore &&
            (dSq < bestDistSq || (dSq === bestDistSq && uid < bestId)))
        ) {
          bestId = uid;
          bestScore = score;
          bestDistSq = dSq;
        }
      }
    }
  }

  return bestId;
}

/**
 * 0-GC spatial-grid next chain-lightning hop target for Arc turrets.
 * Skips already-visited unit IDs in `chainVisitedIds[0..visitedCount-1]`.
 */
function findChainTarget(
  state: SwarmState,
  centerX: number,
  centerY: number,
  radiusQ10: number,
  visitedIds: Int32Array,
  visitedCount: number,
): number {
  const { spatialGrid, currX, currY, hp, slowTicks } = state;
  const shift = spatialGrid.cellShift;
  const gridW = spatialGrid.width;
  const minCx = clampInt((centerX - radiusQ10) >> shift, 0, gridW - 1);
  const maxCx = clampInt((centerX + radiusQ10) >> shift, 0, gridW - 1);
  const minCy = clampInt((centerY - radiusQ10) >> shift, 0, spatialGrid.height - 1);
  const maxCy = clampInt((centerY + radiusQ10) >> shift, 0, spatialGrid.height - 1);

  const radiusSq = radiusQ10 * radiusQ10;
  const cellStart = spatialGrid.cellStart;
  const sortedUnitIds = spatialGrid.sortedUnitIds;

  let bestId = -1;
  let bestUnslowed = -1;
  let bestDistSq = radiusSq;

  for (let cy = minCy; cy <= maxCy; cy++) {
    const rowOffset = cy * gridW;
    for (let cx = minCx; cx <= maxCx; cx++) {
      const cell = rowOffset + cx;
      const start = cellStart[cell] ?? 0;
      const end = cellStart[cell + 1] ?? 0;
      for (let k = start; k < end; k++) {
        const uid = sortedUnitIds[k] ?? 0;
        if ((hp[uid] ?? 0) === 0) continue;

        let alreadyVisited = false;
        for (let v = 0; v < visitedCount; v++) {
          if ((visitedIds[v] ?? -1) === uid) {
            alreadyVisited = true;
            break;
          }
        }
        if (alreadyVisited) continue;

        const dx = (currX[uid] ?? 0) - centerX;
        const dy = (currY[uid] ?? 0) - centerY;
        const dSq = distSq(dx, dy);
        if (dSq > radiusSq) continue;

        const unslowed = (slowTicks[uid] ?? 0) === 0 ? 1 : 0;
        if (
          bestId === -1 ||
          unslowed > bestUnslowed ||
          (unslowed === bestUnslowed &&
            (dSq < bestDistSq || (dSq === bestDistSq && uid < bestId)))
        ) {
          bestId = uid;
          bestUnslowed = unslowed;
          bestDistSq = dSq;
        }
      }
    }
  }

  return bestId;
}

/** Apply turret damage, armor reduction, slow debuff, and kill bounty to a single live unit. */
function applyTurretHit(state: SwarmState, uid: number, turretDef: TurretDef): boolean {
  const prevHp = state.hp[uid] ?? 0;
  if (prevHp === 0) {
    return false;
  }

  const unitDef = getUnitDef(state.kind[uid] ?? 0);
  const dmg = computeTurretHitDamage(
    turretDef.damage,
    turretDef.armorPierce,
    unitDef.armor,
  );

  if (turretDef.slowDurationTicks > 0) {
    const prevSlow = state.slowTicks[uid] ?? 0;
    if (turretDef.slowDurationTicks > prevSlow) {
      state.slowTicks[uid] = turretDef.slowDurationTicks;
    }
    state.flags[uid] = (state.flags[uid] ?? 0) | UNIT_FLAG_SLOWED;
  }

  if (prevHp > dmg) {
    state.hp[uid] = prevHp - dmg;
    return false;
  }

  state.hp[uid] = 0;
  state.credits = (state.credits + unitDef.killBountyCredits) | 0;
  const deathX = state.currX[uid] ?? 0;
  const deathY = state.currY[uid] ?? 0;
  pushFxEvent(
    state,
    FX_KIND_KILL_POP,
    deathX,
    deathY,
    deathX,
    deathY,
    packFxParam(unitDef.id, COMBAT_TUNING.killPopFxDurationTicks),
  );
  return true;
}

/**
 * Deterministic 0-GC turret targeting & weapon firing pass.
 * Gated by BFS Relay Pylon power or local capacitor drain buffer.
 * Defers swap-remove death compaction until after all turrets fire so
 * spatialGrid indices stay exact across splash/chain/multi-turret hits.
 */
function stepTurrets(state: SwarmState): void {
  const {
    width,
    buildings,
    buildingPowerState,
    buildingCooldown,
    turretCells,
    turretCount,
    currX,
    currY,
    spatialGrid,
    splashScratchIds,
    chainVisitedIds,
  } = state;

  if (turretCount <= 0) {
    return;
  }

  const hasUnits = state.activeUnits > 0;
  if (hasUnits) {
    spatialGrid.rebuild(currX, currY, state.activeUnits);
  }

  let killedAny = false;

  for (let ti = 0; ti < turretCount; ti++) {
    const cell = turretCells[ti] ?? 0;
    const turretDef = getTurretDef(buildings[cell] ?? BUILDING_NONE);
    if (turretDef === null) continue;

    let cd = buildingCooldown[cell] ?? 0;
    if (cd > 0) {
      cd--;
      buildingCooldown[cell] = cd;
    }

    const pState = buildingPowerState[cell] ?? POWER_STATE_UNPOWERED;
    if (pState !== POWER_STATE_POWERED && pState !== POWER_STATE_DRAINING) {
      continue;
    }
    if (cd > 0 || !hasUnits) {
      continue;
    }

    const tx = cell % width;
    const ty = Math.trunc(cell / width);
    const srcX = tileCenterQ10(tx);
    const srcY = tileCenterQ10(ty);

    const primaryUid = findTurretTarget(
      state,
      srcX,
      srcY,
      turretDef.rangeQ10,
      turretDef.targetPriority,
    );
    if (primaryUid === -1) {
      continue;
    }

    buildingCooldown[cell] = turretDef.fireIntervalTicks;
    const tgtX = currX[primaryUid] ?? 0;
    const tgtY = currY[primaryUid] ?? 0;

    pushFxEvent(
      state,
      turretDef.fxKind,
      srcX,
      srcY,
      tgtX,
      tgtY,
      packFxParam(turretDef.splashRadiusQ10, turretDef.fxDurationTicks),
    );

    if (applyTurretHit(state, primaryUid, turretDef)) {
      killedAny = true;
    }

    // AoE splash detonation (Mortar)
    if (turretDef.splashRadiusQ10 > 0 && turretDef.splashMaxTargets > 1) {
      const candidates = spatialGrid.queryRadius(
        tgtX,
        tgtY,
        turretDef.splashRadiusQ10,
        currX,
        currY,
        splashScratchIds,
        splashScratchIds.length,
        primaryUid,
      );
      let extraHits = 0;
      const maxExtra = turretDef.splashMaxTargets - 1;
      for (let s = 0; s < candidates && extraHits < maxExtra; s++) {
        const splashUid = splashScratchIds[s] ?? -1;
        if (splashUid < 0 || (state.hp[splashUid] ?? 0) === 0) continue;
        if (applyTurretHit(state, splashUid, turretDef)) {
          killedAny = true;
        }
        extraHits++;
      }
    }

    // Chain lightning bounces (Arc/Slow)
    if (turretDef.chainCount > 0 && turretDef.chainRadiusQ10 > 0) {
      const maxVisited = chainVisitedIds.length;
      chainVisitedIds[0] = primaryUid;
      let visitedCount = 1;
      let hopX = tgtX;
      let hopY = tgtY;

      for (let hop = 0; hop < turretDef.chainCount && visitedCount < maxVisited; hop++) {
        const nextUid = findChainTarget(
          state,
          hopX,
          hopY,
          turretDef.chainRadiusQ10,
          chainVisitedIds,
          visitedCount,
        );
        if (nextUid === -1) {
          break;
        }
        chainVisitedIds[visitedCount] = nextUid;
        visitedCount++;

        const nextX = currX[nextUid] ?? 0;
        const nextY = currY[nextUid] ?? 0;
        pushFxEvent(
          state,
          turretDef.fxKind,
          hopX,
          hopY,
          nextX,
          nextY,
          packFxParam(0, turretDef.fxDurationTicks),
        );
        if (applyTurretHit(state, nextUid, turretDef)) {
          killedAny = true;
        }
        hopX = nextX;
        hopY = nextY;
      }
    }
  }

  // Deterministic reverse-index compaction preserves prev/curr pairing with zero ghosts
  if (killedAny) {
    for (let i = state.activeUnits - 1; i >= 0; i--) {
      if ((state.hp[i] ?? 0) === 0) {
        removeUnitSwap(state, i);
      }
    }
  }
}

/**
 * Deterministic headless Swarm Sandbox simulation implementing SimModule.
 * Pure integer Q10 math, 0-GC spatial separation & turret combat, breachable
 * Core + Relay Pylon flow fields, BFS power logistics, and canonical binary snapshots.
 */
export class SwarmSim
  implements SimModule<SwarmSimConfig, SwarmCommand, SwarmWorldDelta, SwarmHudTelemetry>
{
  public readonly simVersion: string = SIM_VERSION;
  private state: SwarmState | null = null;

  public init(seed: number, config: SwarmSimConfig): void {
    const nextState = createSwarmState(seed, config);
    generateDeterministicMap(nextState);
    if (nextState.config.initialSwarmCount > 0) {
      spawnSwarmBatch(
        nextState,
        -1,
        -1,
        nextState.config.initialSwarmCount,
        UNIT_KIND_SWARMER,
      );
    }
    this.state = nextState;
  }

  public getState(): SwarmState {
    if (this.state === null) {
      throw new Error('SwarmSim has not been initialized. Call init() or deserialize() first.');
    }
    return this.state;
  }

  public getTick(): number {
    return this.getState().tick;
  }

  public getActiveUnits(): number {
    return this.getState().activeUnits;
  }

  public getBranchId(): number {
    return this.getState().branchId;
  }

  public setBranchId(branchId: number): void {
    this.getState().branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly SwarmCommand[]): void {
    const state = this.getState();
    state.tick = tick >>> 0;
    resetTickFx(state);

    // 1. Snapshot prevX/prevY for all currently active units (zero allocations)
    const initialCount = state.activeUnits;
    const prevX = state.prevX;
    const prevY = state.prevY;
    const currX = state.currX;
    const currY = state.currY;
    for (let i = 0; i < initialCount; i++) {
      prevX[i] = currX[i] ?? 0;
      prevY[i] = currY[i] ?? 0;
    }

    // 2. Apply commands in canonical (tick, seq, playerId) order
    const cmdCount = commands.length;
    if (cmdCount === 1) {
      const only = commands[0];
      if (only !== undefined) {
        applyCommand(state, only);
      }
    } else if (cmdCount > 1) {
      const ordered = areCommandsSorted(commands)
        ? commands
        : commands.slice().sort(compareCommands);
      for (let i = 0; i < ordered.length; i++) {
        const cmd = ordered[i];
        if (cmd !== undefined) {
          applyCommand(state, cmd);
        }
      }
    }

    // 3. Recompute flow fields & BFS power graph if commands altered topology
    if (state.topologyDirty) {
      rebuildTopology(state);
    }

    // 4. Advance power capacitor buffers & passive/extractor income
    stepPowerAndEconomy(state);

    // 5. Run deterministic 5-minute Wave Director spawns
    stepWaveDirector(state);

    // 6. Rebuild 0-GC spatial grid and run unit steering + slow + wall sliding + building breaching
    const activeCount = state.activeUnits;
    if (activeCount > 0) {
      this.stepUnits(state, activeCount);
    }

    // 7. Flush topology rebuild before turret fire if melee combat destroyed any building/pylon/Core
    //    so power starvation and destroyed turrets take effect immediately.
    if (state.topologyDirty) {
      rebuildTopology(state);
    }

    // 8. Run 0-GC spatial-grid turret targeting, armor/splash/chain/slow combat & death compaction
    if (state.turretCount > 0) {
      stepTurrets(state);
    }

    // 9. Evaluate deterministic victory (hold Core to 5:00) and defeat (Core HP <= 0)
    stepMatchOutcome(state);
  }

  private stepUnits(state: SwarmState, activeCount: number): void {
    const {
      width,
      height,
      config,
      currX,
      currY,
      vx: vxArr,
      vy: vyArr,
      kind: kindArr,
      flags: flagsArr,
      attackCooldown: cdArr,
      slowTicks: slowArr,
      tiles,
      buildings,
      buildingHp,
      buildingMaxHp,
      buildingCapacitor,
      buildingCooldown,
      spatialGrid,
      sepForceScratch,
      hasPylonFlowField,
    } = state;

    const coreFlowDir = state.flowField.flowDir;
    const pylonFlowDir = state.pylonFlowField.flowDir;
    spatialGrid.rebuild(currX, currY, activeCount);

    const maxTx = width - 1;
    const maxTy = height - 1;
    const colRadius = config.unitCollisionRadiusQ10;
    const minCoord = colRadius;
    const maxCoordX = ((width << Q10_SHIFT) - 1 - colRadius) | 0;
    const maxCoordY = ((height << Q10_SHIFT) - 1 - colRadius) | 0;

    const keepQ10 = config.steeringKeepQ10;
    const blendQ10 = (Q10_SCALE - keepQ10) | 0;
    const sepRadiusQ10 = config.separationRadiusQ10;
    const sepWeightQ10 = config.separationWeightQ10;
    const sepMaxNeighbors = config.separationMaxNeighbors;

    let visualDamageTierChanged = false;

    for (let i = 0; i < activeCount; i++) {
      const x = currX[i] ?? 0;
      const y = currY[i] ?? 0;
      const tx = clampInt(x >> Q10_SHIFT, 0, maxTx);
      const ty = clampInt(y >> Q10_SHIFT, 0, maxTy);
      const cell = ty * width + tx;

      const unitKind = kindArr[i] ?? UNIT_KIND_SWARMER;
      const unitDef = getUnitDef(unitKind);

      const startTileDef = getTileDef(tiles[cell] ?? TILE_CLIFF);
      let slow = slowArr[i] ?? 0;
      let speedQ10 = getUnitSpeedQ10(config, unitKind);
      if (
        startTileDef.moveSpeedScaleQ10 !== Q10_SCALE &&
        startTileDef.moveSpeedScaleQ10 > 0
      ) {
        speedQ10 = mulQ10(speedQ10, startTileDef.moveSpeedScaleQ10);
      }
      let isSlowed = false;
      if (slow > 0) {
        isSlowed = true;
        speedQ10 = mulQ10(speedQ10, COMBAT_TUNING.slowSpeedScaleQ10);
        slow--;
        slowArr[i] = slow;
      }

      // Sample flow direction: Runners flank exposed Relay Pylons whenever any exist
      let dir: number;
      if (unitDef.targetsPylons && hasPylonFlowField) {
        const pylonDir = pylonFlowDir[cell] ?? DIR_NONE;
        dir = pylonDir <= 7 ? pylonDir : (coreFlowDir[cell] ?? DIR_NONE);
      } else {
        dir = coreFlowDir[cell] ?? DIR_NONE;
      }

      let desiredVx = 0;
      let desiredVy = 0;
      if (dir <= 7) {
        desiredVx = mulQ10(DIR8_VX_Q10[dir] ?? 0, speedQ10);
        desiredVy = mulQ10(DIR8_VY_Q10[dir] ?? 0, speedQ10);
      }

      // Add 0-GC spatial separation steering
      spatialGrid.computeSeparationQ10(
        i,
        currX,
        currY,
        sepRadiusQ10,
        sepMaxNeighbors,
        sepForceScratch,
        0,
      );
      const sepFx = sepForceScratch[0] ?? 0;
      const sepFy = sepForceScratch[1] ?? 0;
      if (sepFx !== 0 || sepFy !== 0) {
        const sepWeightSpeedQ10 = mulQ10(speedQ10, sepWeightQ10);
        desiredVx = (desiredVx + mulQ10(sepFx, sepWeightSpeedQ10)) | 0;
        desiredVy = (desiredVy + mulQ10(sepFy, sepWeightSpeedQ10)) | 0;
      }

      // Cap combined desired velocity to prevent extreme separation launch spikes
      const maxSpeedQ10 = mulQ10(speedQ10, SIM_TUNING.maxSpeedScaleQ10);
      const maxSpeedSq = maxSpeedQ10 * maxSpeedQ10;
      const desiredSq = desiredVx * desiredVx + desiredVy * desiredVy;
      if (desiredSq > maxSpeedSq) {
        const len = isqrt(desiredSq);
        if (len > 0) {
          desiredVx = Math.trunc((desiredVx * maxSpeedQ10) / len) | 0;
          desiredVy = Math.trunc((desiredVy * maxSpeedQ10) / len) | 0;
        }
      }

      // Low-pass integer velocity blend (anti-jitter on tile boundaries)
      let nvx = (mulQ10(vxArr[i] ?? 0, keepQ10) + mulQ10(desiredVx, blendQ10)) | 0;
      let nvy = (mulQ10(vyArr[i] ?? 0, keepQ10) + mulQ10(desiredVy, blendQ10)) | 0;

      const startDef = getBuildingDef(buildings[cell] ?? BUILDING_NONE);
      const startInSolid = startTileDef.blocksMovement || startDef.blocksMovement;

      let blockedBuildingCell = -1;
      let blockedX = false;
      let blockedY = false;

      // Axis-separated collision: X axis first
      let nextX = clampInt((x + nvx) | 0, minCoord, maxCoordX);
      if (nvx !== 0) {
        const probeX =
          nvx > 0
            ? clampInt((nextX + colRadius) | 0, minCoord, maxCoordX)
            : clampInt((nextX - colRadius) | 0, minCoord, maxCoordX);
        const ptx = probeX >> Q10_SHIFT;
        if (ptx !== tx || !startInSolid) {
          const pCell = ty * width + ptx;
          const pTileDef = getTileDef(tiles[pCell] ?? TILE_CLIFF);
          const pDef = getBuildingDef(buildings[pCell] ?? BUILDING_NONE);
          if (pTileDef.blocksMovement || pDef.blocksMovement) {
            nextX = x;
            nvx = 0;
            blockedX = true;
            if (pDef.attackable && pDef.blocksMovement) {
              blockedBuildingCell = pCell;
            }
          }
        }
      }

      // Axis-separated collision: Y axis second (using resolved nextX)
      const resolvedTx = clampInt(nextX >> Q10_SHIFT, 0, maxTx);
      let nextY = clampInt((y + nvy) | 0, minCoord, maxCoordY);
      if (nvy !== 0) {
        const probeY =
          nvy > 0
            ? clampInt((nextY + colRadius) | 0, minCoord, maxCoordY)
            : clampInt((nextY - colRadius) | 0, minCoord, maxCoordY);
        const pty = probeY >> Q10_SHIFT;
        if (pty !== ty || !startInSolid) {
          const pCell = pty * width + resolvedTx;
          const pTileDef = getTileDef(tiles[pCell] ?? TILE_CLIFF);
          const pDef = getBuildingDef(buildings[pCell] ?? BUILDING_NONE);
          if (pTileDef.blocksMovement || pDef.blocksMovement) {
            nextY = y;
            nvy = 0;
            blockedY = true;
            if (blockedBuildingCell === -1 && pDef.attackable && pDef.blocksMovement) {
              blockedBuildingCell = pCell;
            }
          }
        }
      }

      const resolvedTy = clampInt(nextY >> Q10_SHIFT, 0, maxTy);
      const resolvedCell = resolvedTy * width + resolvedTx;

      // If blocked while the flow field points into an adjacent attackable building, breach it
      if (blockedBuildingCell === -1 && (blockedX || blockedY) && dir <= 7) {
        const ftx = resolvedTx + (DIR8_DX[dir] ?? 0);
        const fty = resolvedTy + (DIR8_DY[dir] ?? 0);
        if (ftx >= 0 && ftx < width && fty >= 0 && fty < height) {
          const fCell = fty * width + ftx;
          const fDef = getBuildingDef(buildings[fCell] ?? BUILDING_NONE);
          if (fDef.attackable && fDef.blocksMovement) {
            blockedBuildingCell = fCell;
          }
        }
      }

      let cd = cdArr[i] ?? 0;
      if (cd > 0) {
        cd--;
      }

      let uFlags: number = UNIT_FLAG_NONE;
      if (isSlowed) {
        uFlags |= UNIT_FLAG_SLOWED;
      }
      if (blockedX && blockedY) {
        uFlags |= UNIT_FLAG_BLOCKED;
      }

      const baseAttackDmg = getUnitAttackDamage(config, unitKind);
      const attackCd = getUnitAttackCooldownTicks(config, unitKind);

      if (blockedBuildingCell !== -1) {
        uFlags |= UNIT_FLAG_ATTACKING;
        if (cd === 0) {
          cd = attackCd;
          const targetId = buildings[blockedBuildingCell] ?? BUILDING_NONE;
          const targetDef = getBuildingDef(targetId);
          const attackDmg = computeUnitMeleeDamage(baseAttackDmg, unitDef, targetDef);
          const prevHp = buildingHp[blockedBuildingCell] ?? 0;
          const maxHp = buildingMaxHp[blockedBuildingCell] ?? 0;
          const btx = blockedBuildingCell % width;
          const bty = Math.trunc(blockedBuildingCell / width);
          const bCenterX = tileCenterQ10(btx);
          const bCenterY = tileCenterQ10(bty);
          if (prevHp > attackDmg) {
            const nextHp = prevHp - attackDmg;
            buildingHp[blockedBuildingCell] = nextHp;
            pushFxEvent(
              state,
              FX_KIND_BUILDING_HIT,
              nextX,
              nextY,
              bCenterX,
              bCenterY,
              packFxParam(targetId, COMBAT_TUNING.buildingHitFxDurationTicks),
            );
            if (
              getBuildingDamageTier(prevHp, maxHp) !==
              getBuildingDamageTier(nextHp, maxHp)
            ) {
              visualDamageTierChanged = true;
            }
          } else if (prevHp > 0) {
            buildingHp[blockedBuildingCell] = 0;
            buildingMaxHp[blockedBuildingCell] = 0;
            buildingCapacitor[blockedBuildingCell] = 0;
            buildingCooldown[blockedBuildingCell] = 0;
            buildings[blockedBuildingCell] = BUILDING_NONE;
            state.buildingsDestroyed = (state.buildingsDestroyed + 1) >>> 0;
            if (targetId === BUILDING_WALL) {
              state.wallsDestroyed = (state.wallsDestroyed + 1) >>> 0;
            }
            if (targetId === BUILDING_PYLON) {
              state.pylonsLost = (state.pylonsLost + 1) >>> 0;
              pushFxEvent(
                state,
                FX_KIND_PYLON_SEVERED,
                bCenterX,
                bCenterY,
                bCenterX,
                bCenterY,
                packFxParam(targetId, COMBAT_TUNING.pylonSeveredFxDurationTicks),
              );
            } else {
              pushFxEvent(
                state,
                FX_KIND_BUILDING_DESTROYED,
                bCenterX,
                bCenterY,
                bCenterX,
                bCenterY,
                packFxParam(targetId, COMBAT_TUNING.buildingDestroyedFxDurationTicks),
              );
            }
            state.topologyDirty = true;
            state.hasStructuralWorldChange = true;
            state.worldVersion = (state.worldVersion + 1) >>> 0;
          }
        }
      } else {
        const standingDef = getBuildingDef(buildings[resolvedCell] ?? BUILDING_NONE);
        if (standingDef.isPowerSource && standingDef.attackable) {
          uFlags |= UNIT_FLAG_ATTACKING;
          if (cd === 0 && state.coreHp > 0) {
            cd = attackCd;
            const attackDmg = computeUnitMeleeDamage(baseAttackDmg, unitDef, standingDef);
            const prevCoreHp = state.coreHp;
            const nextCoreHp = prevCoreHp > attackDmg ? prevCoreHp - attackDmg : 0;
            const actualDmg = prevCoreHp - nextCoreHp;
            state.coreHp = nextCoreHp;
            state.coreDamageTaken = (state.coreDamageTaken + actualDmg) >>> 0;
            pushFxEvent(
              state,
              FX_KIND_CORE_HIT,
              nextX,
              nextY,
              tileCenterQ10(state.coreTileX),
              tileCenterQ10(state.coreTileY),
              packFxParam(actualDmg, COMBAT_TUNING.coreHitFxDurationTicks),
            );
            if (nextCoreHp === 0) {
              state.topologyDirty = true;
              state.hasStructuralWorldChange = true;
              state.worldVersion = (state.worldVersion + 1) >>> 0;
            } else if (
              isCoreCritical(prevCoreHp, state.coreMaxHp) !==
              isCoreCritical(nextCoreHp, state.coreMaxHp)
            ) {
              visualDamageTierChanged = true;
            }
          }
        }
      }

      currX[i] = nextX;
      currY[i] = nextY;
      vxArr[i] = nvx;
      vyArr[i] = nvy;
      flagsArr[i] = uFlags;
      cdArr[i] = cd;
    }

    if (visualDamageTierChanged) {
      state.worldVersion = (state.worldVersion + 1) >>> 0;
    }
  }

  public hash(): SubsystemHashes {
    const state = this.getState();
    const count = state.activeUnits;

    let unitsHash: number = FNV1A_OFFSET_BASIS;
    unitsHash = fnv1aU32(unitsHash, count);
    unitsHash = fnv1aI32Array(state.prevX, count, unitsHash);
    unitsHash = fnv1aI32Array(state.prevY, count, unitsHash);
    unitsHash = fnv1aI32Array(state.currX, count, unitsHash);
    unitsHash = fnv1aI32Array(state.currY, count, unitsHash);
    unitsHash = fnv1aI32Array(state.vx, count, unitsHash);
    unitsHash = fnv1aI32Array(state.vy, count, unitsHash);
    unitsHash = fnv1aU16Array(state.hp, count, unitsHash);
    unitsHash = fnv1aU16Array(state.maxHp, count, unitsHash);
    unitsHash = fnv1aBytes(state.kind, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.flags, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.attackCooldown, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.slowTicks, 0, count, unitsHash);

    let buildingsHash: number = FNV1A_OFFSET_BASIS;
    buildingsHash = fnv1aU32(buildingsHash, state.width);
    buildingsHash = fnv1aU32(buildingsHash, state.height);
    buildingsHash = fnv1aI32(buildingsHash, state.coreTileX);
    buildingsHash = fnv1aI32(buildingsHash, state.coreTileY);
    buildingsHash = fnv1aI32(buildingsHash, state.coreHp);
    buildingsHash = fnv1aI32(buildingsHash, state.coreMaxHp);
    buildingsHash = fnv1aBytes(state.tiles, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildings, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingHp, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingMaxHp, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingCapacitor, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingCooldown, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingConnected, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingPowerState, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU32(buildingsHash, state.powerLinkCount);
    buildingsHash = fnv1aI32Array(state.powerLinks, state.powerLinkCount * 2, buildingsHash);
    buildingsHash = fnv1aU32(buildingsHash, state.turretCount);
    buildingsHash = fnv1aU32(buildingsHash, state.portalCount);
    if (state.portalCount > 0) {
      buildingsHash = fnv1aI32Array(
        state.portalCoords,
        state.portalCount * 2,
        buildingsHash,
      );
      buildingsHash = fnv1aBytes(
        state.portalFrontMask,
        0,
        state.portalCount,
        buildingsHash,
      );
    }

    const c = state.config;
    let economyHash: number = FNV1A_OFFSET_BASIS;
    economyHash = fnv1aU32(economyHash, state.seed);
    economyHash = fnv1aI32(economyHash, c.width);
    economyHash = fnv1aI32(economyHash, c.height);
    economyHash = fnv1aI32(economyHash, c.maxUnits);
    economyHash = fnv1aI32(economyHash, c.presetId);
    economyHash = fnv1aI32(economyHash, c.coreHalfExtent);
    economyHash = fnv1aI32(economyHash, c.startingCredits);
    economyHash = fnv1aI32(economyHash, c.wallBuildCost);
    economyHash = fnv1aI32(economyHash, c.wallRefundCredits);
    economyHash = fnv1aI32(economyHash, c.wallMaxHp);
    economyHash = fnv1aI32(economyHash, c.coreMaxHp);
    economyHash = fnv1aI32(economyHash, c.passiveIncomePerSec);
    economyHash = fnv1aI32(economyHash, c.unitSpeedQ10);
    economyHash = fnv1aI32(economyHash, c.unitMaxHp);
    economyHash = fnv1aI32(economyHash, c.unitAttackDamage);
    economyHash = fnv1aI32(economyHash, c.unitAttackCooldownTicks);
    economyHash = fnv1aI32(economyHash, c.steeringKeepQ10);
    economyHash = fnv1aI32(economyHash, c.separationRadiusQ10);
    economyHash = fnv1aI32(economyHash, c.separationWeightQ10);
    economyHash = fnv1aI32(economyHash, c.separationMaxNeighbors);
    economyHash = fnv1aI32(economyHash, c.unitCollisionRadiusQ10);
    economyHash = fnv1aI32(economyHash, c.initialSwarmCount);
    economyHash = fnv1aU32(economyHash, c.waveDirectorEnabled ? 1 : 0);
    economyHash = fnv1aI32(economyHash, c.mapLayoutId);
    economyHash = fnv1aU32(economyHash, c.rulesFlags);
    economyHash = fnv1aI32(economyHash, c.playerCount);
    economyHash = fnv1aU32(economyHash, state.tick);
    economyHash = fnv1aI32(economyHash, state.credits);
    economyHash = fnv1aI32(economyHash, state.incomeAccumTicks);
    economyHash = fnv1aI32(economyHash, state.incomePerSec);
    economyHash = fnv1aU32(economyHash, state.wave);
    economyHash = fnv1aU32(economyHash, state.nextWaveBurstIndex);
    economyHash = fnv1aU32(economyHash, state.matchStatus);
    economyHash = fnv1aU32(economyHash, state.matchEndTick);
    economyHash = fnv1aU32(economyHash, state.totalSpawned);
    economyHash = fnv1aU32(economyHash, state.totalKilled);
    economyHash = fnv1aU32(economyHash, state.buildingsBuilt);
    economyHash = fnv1aU32(economyHash, state.buildingsDestroyed);
    economyHash = fnv1aU32(economyHash, state.wallsBuilt);
    economyHash = fnv1aU32(economyHash, state.wallsDestroyed);
    economyHash = fnv1aI32(economyHash, state.peakIncomePerSec);
    economyHash = fnv1aU32(economyHash, state.coreDamageTaken);
    economyHash = fnv1aU32(economyHash, state.pylonsLost);

    const rngHash = state.prng.hash();
    let flowHash = state.flowField.hash();
    flowHash = fnv1aU32(flowHash, state.hasPylonFlowField ? 1 : 0);
    if (state.hasPylonFlowField) {
      flowHash = fnv1aU32(flowHash, state.pylonFlowField.hash());
    }

    return combineSubsystemHashes({
      units: unitsHash,
      buildings: buildingsHash,
      economy: economyHash,
      rng: rngHash,
      flow: flowHash,
    });
  }

  public serialize(): Uint8Array {
    const state = this.getState();
    const versionLen = this.simVersion.length;
    const versionPaddedLen = align4(versionLen);
    const prefixBytes = 8 + versionPaddedLen; // magic(4) + formatVersion(2) + versionLen(2) + version bytes
    const headerBytes = prefixBytes + SNAPSHOT_SCALAR_I32_COUNT * 4;

    const mapSize = state.mapSize;
    const turretCount = state.turretCount;
    const active = state.activeUnits;
    const portalCount = state.portalCount;
    const worldBytes = mapSize * SNAPSHOT_WORLD_BYTES_PER_CELL + turretCount;
    const unitBytes = active * SNAPSHOT_UNIT_BYTES;
    const portalBytes = portalCount * SNAPSHOT_PORTAL_BYTES;
    const totalBytes = headerBytes + worldBytes + unitBytes + portalBytes;

    const out = new Uint8Array(totalBytes);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let off = 0;

    view.setUint32(off, SNAPSHOT_MAGIC, true);
    off += 4;
    view.setUint16(off, SNAPSHOT_FORMAT_VERSION, true);
    off += 2;
    view.setUint16(off, versionLen, true);
    off += 2;
    for (let i = 0; i < versionLen; i++) {
      out[off + i] = this.simVersion.charCodeAt(i) & 0xff;
    }
    off += versionPaddedLen;

    const c = state.config;
    const prngState = state.prng.getState();
    const scalars: readonly number[] = [
      state.seed >>> 0,
      state.tick >>> 0,
      state.branchId >>> 0,
      state.worldVersion >>> 0,
      state.terrainVersion >>> 0,
      c.width | 0,
      c.height | 0,
      c.maxUnits | 0,
      c.presetId | 0,
      c.coreHalfExtent | 0,
      c.startingCredits | 0,
      c.wallBuildCost | 0,
      c.wallRefundCredits | 0,
      c.wallMaxHp | 0,
      c.coreMaxHp | 0,
      c.passiveIncomePerSec | 0,
      c.unitSpeedQ10 | 0,
      c.unitMaxHp | 0,
      c.unitAttackDamage | 0,
      c.unitAttackCooldownTicks | 0,
      c.steeringKeepQ10 | 0,
      c.separationRadiusQ10 | 0,
      c.separationWeightQ10 | 0,
      c.separationMaxNeighbors | 0,
      c.unitCollisionRadiusQ10 | 0,
      c.initialSwarmCount | 0,
      c.waveDirectorEnabled ? 1 : 0,
      state.coreTileX | 0,
      state.coreTileY | 0,
      state.coreHp | 0,
      state.coreMaxHp | 0,
      state.credits | 0,
      state.incomeAccumTicks | 0,
      state.wave >>> 0,
      state.nextWaveBurstIndex >>> 0,
      state.matchStatus >>> 0,
      state.matchEndTick >>> 0,
      state.totalSpawned >>> 0,
      state.totalKilled >>> 0,
      state.buildingsBuilt >>> 0,
      state.buildingsDestroyed >>> 0,
      state.wallsBuilt >>> 0,
      state.wallsDestroyed >>> 0,
      turretCount >>> 0,
      active >>> 0,
      prngState[0] >>> 0,
      prngState[1] >>> 0,
      prngState[2] >>> 0,
      prngState[3] >>> 0,
      c.mapLayoutId | 0,
      state.peakIncomePerSec | 0,
      state.coreDamageTaken >>> 0,
      state.pylonsLost >>> 0,
      portalCount >>> 0,
      c.rulesFlags >>> 0,
      c.playerCount | 0,
    ];

    for (let i = 0; i < scalars.length; i++) {
      view.setInt32(off, (scalars[i] ?? 0) | 0, true);
      off += 4;
    }

    // World arrays
    out.set(state.tiles, off);
    off += mapSize;
    out.set(state.buildings, off);
    off += mapSize;
    off = writeU16SliceLE(out, view, off, state.buildingHp, mapSize);
    off = writeU16SliceLE(out, view, off, state.buildingMaxHp, mapSize);
    off = writeU16SliceLE(out, view, off, state.buildingCapacitor, mapSize);

    // Compact per-turret cooldowns in canonical ascending turretCells order
    for (let i = 0; i < turretCount; i++) {
      const cell = state.turretCells[i] ?? 0;
      out[off + i] = state.buildingCooldown[cell] ?? 0;
    }
    off += turretCount;

    // Active unit SoA slices [0 .. active - 1]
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

    // Variable-length portal arrays
    if (portalCount > 0) {
      off = writeI32SliceLE(out, view, off, state.portalCoords, portalCount * 2);
      out.set(state.portalFrontMask.subarray(0, portalCount), off);
      off += portalCount;
    }

    if (off !== totalBytes) {
      throw new Error(`SwarmSim.serialize size mismatch: wrote ${off}, expected ${totalBytes}`);
    }

    return out;
  }

  public deserialize(bytes: Uint8Array): void {
    const parsed = parseSnapshotHeaderInternal(bytes, this.simVersion);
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
    let off = parsed.headerByteLength;
    const mapSize = config.width * config.height;

    // Pre-validate world tile/building IDs, building HP invariants, Core center cell, and turret count
    const tilesOff = off;
    const buildingsOff = tilesOff + mapSize;
    const buildingHpOff = buildingsOff + mapSize;
    const buildingMaxHpOff = buildingHpOff + mapSize * 2;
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
    const unitsOff = off + mapSize * SNAPSHOT_WORLD_BYTES_PER_CELL + serializedTurretCount;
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

    // Pre-validate portal coordinates & portalFrontMask bitmasks
    const portalOff = unitsOff + active * SNAPSHOT_UNIT_BYTES;
    const portalMaskOff = portalOff + serializedPortalCount * 8;
    const validFrontBits = SPAWN_FRONT_PORTAL_MASKS[SPAWN_FRONT_ALL];
    for (let p = 0; p < serializedPortalCount; p++) {
      const px = view.getInt32(portalOff + p * 8, true);
      const py = view.getInt32(portalOff + p * 8 + 4, true);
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

    let state = this.state;
    if (
      state === null ||
      state.width !== config.width ||
      state.height !== config.height ||
      state.maxUnits !== config.maxUnits
    ) {
      state = createSwarmState(seed, config);
      this.state = state;
    } else {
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

    // Restore world layers
    state.tiles.set(bytes.subarray(off, off + mapSize));
    off += mapSize;
    state.buildings.set(bytes.subarray(off, off + mapSize));
    off += mapSize;
    off = readU16SliceLE(bytes, view, off, state.buildingHp, mapSize);
    off = readU16SliceLE(bytes, view, off, state.buildingMaxHp, mapSize);
    off = readU16SliceLE(bytes, view, off, state.buildingCapacitor, mapSize);

    const turretCooldownOff = off;
    off += serializedTurretCount;

    // Restore active unit SoA slices [0 .. active - 1]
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

    // Restore variable-length portal arrays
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
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion?: number,
  ): PackedFrameMeta<SwarmWorldDelta, SwarmHudTelemetry> {
    const state = this.getState();
    const activeUnits = state.activeUnits;
    const requiredBytes = activeUnits * UNIT_STRIDE_BYTES;
    if (unitBuf.byteLength < requiredBytes) {
      throw new RangeError(
        `packRenderFrame buffer too small: need ${requiredBytes} bytes for ${activeUnits} units, got ${unitBuf.byteLength}`,
      );
    }

    if (activeUnits > 0) {
      const view = new Int32Array(unitBuf, 0, activeUnits * UNIT_STRIDE_I32);
      const prevX = state.prevX;
      const prevY = state.prevY;
      const currX = state.currX;
      const currY = state.currY;
      const kind = state.kind;
      const flags = state.flags;
      const hp = state.hp;
      const maxHp = state.maxHp;

      for (let i = 0; i < activeUnits; i++) {
        const base = i * UNIT_STRIDE_I32;
        view[base] = prevX[i] ?? 0;
        view[base + 1] = prevY[i] ?? 0;
        view[base + 2] = currX[i] ?? 0;
        view[base + 3] = currY[i] ?? 0;
        view[base + 4] = ((kind[i] ?? 0) & 0xff) | (((flags[i] ?? 0) & 0xff) << 8);
        view[base + 5] = ((hp[i] ?? 0) & 0xffff) | (((maxHp[i] ?? 0) & 0xffff) << 16);
      }
    }

    const worldDirty = lastWorldVersion !== state.worldVersion;
    const terrainDirty =
      lastTerrainVersion !== undefined
        ? lastTerrainVersion !== state.terrainVersion
        : worldDirty;
    const shouldEmitDelta = worldDirty || terrainDirty;

    let worldDelta: SwarmWorldDelta | null = null;
    if (shouldEmitDelta) {
      const hasStructuralChange =
        state.hasStructuralWorldChange || terrainDirty || lastWorldVersion <= 0;
      worldDelta = {
        width: state.width,
        height: state.height,
        worldVersion: state.worldVersion,
        terrainVersion: state.terrainVersion,
        hasStructuralChange,
        tiles: terrainDirty ? state.tiles.slice() : null,
        buildings: state.buildings.slice(),
        buildingHp: state.buildingHp.slice(),
        buildingMaxHp: state.buildingMaxHp.slice(),
        buildingPowerState: state.buildingPowerState.slice(),
        buildingCapacitor: state.buildingCapacitor.slice(),
        powerLinks: state.powerLinks.slice(0, state.powerLinkCount * 2),
        portalCoords: state.portalCoords.slice(0, state.portalCount * 2),
        portalFrontMask: state.portalFrontMask.slice(0, state.portalCount),
        portalPaths:
          hasStructuralChange && state.portalCount > 0
            ? buildPortalPaths(state)
            : null,
        coreHp: state.coreHp,
        coreMaxHp: state.coreMaxHp,
      };
      state.hasStructuralWorldChange = false;
    }

    const fxEvents =
      state.fxCount > 0 ? state.fxBuffer.slice(0, state.fxCount * FX_STRIDE_I32) : null;

    const hasNextBurst =
      state.config.waveDirectorEnabled &&
      state.matchStatus === MATCH_STATUS_ACTIVE &&
      state.nextWaveBurstIndex < WAVE_SPAWN_BURSTS.length;
    const nextBurstIndex = hasNextBurst ? state.nextWaveBurstIndex : -1;
    const nextBurstTick = hasNextBurst
      ? (WAVE_SPAWN_BURSTS[state.nextWaveBurstIndex]?.triggerTick ?? 0)
      : 0;

    const hud: SwarmHudTelemetry = {
      credits: state.credits,
      incomePerSec: state.incomePerSec,
      coreHp: state.coreHp,
      coreMaxHp: state.coreMaxHp,
      poweredBuildings: state.poweredBuildings,
      drainingBuildings: state.drainingBuildings,
      unpoweredBuildings: state.unpoweredBuildings,
      activeExtractors: state.activeExtractors,
      wave: state.wave,
      waveCount: WAVE_PHASE_COUNT,
      matchStatus: state.matchStatus,
      matchEndTick: state.matchEndTick,
      matchDurationTicks: MATCH_CONFIG.durationTicks,
      nextWaveTick: getNextWavePhaseStartTick(state.tick),
      nextBurstTick,
      nextBurstIndex,
      totalSpawned: state.totalSpawned,
      totalKilled: state.totalKilled,
      buildingsBuilt: state.buildingsBuilt,
      buildingsDestroyed: state.buildingsDestroyed,
      wallsBuilt: state.wallsBuilt,
      wallsDestroyed: state.wallsDestroyed,
      peakIncomePerSec: state.peakIncomePerSec,
      coreDamageTaken: state.coreDamageTaken,
      pylonsLost: state.pylonsLost,
    };

    return {
      tick: state.tick,
      branchId: state.branchId,
      activeUnits,
      worldVersion: state.worldVersion,
      terrainVersion: state.terrainVersion,
      worldDelta,
      hud,
      fxEvents,
      hashes: this.hash(),
    };
  }
}

export function createSwarmSim(): SwarmSim {
  return new SwarmSim();
}
