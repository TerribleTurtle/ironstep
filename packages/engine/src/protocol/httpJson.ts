import type { StateDigest } from '../sim/types.ts';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
  NET_TUNING,
  isPlainRecord,
  isU8MatchStatus,
  sanitizeDisplayName,
} from './types.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  JoinRoomResponse,
  RoomBugBundle,
  RoomDesyncRecord,
  RoomSafeSpotRecord,
  SnapshotCompression,
} from './types.ts';

export function parseBaseJoinRoomRequest(raw: unknown): BaseJoinRoomRequest {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const sessionToken =
    typeof raw['sessionToken'] === 'string' && raw['sessionToken'].length > 0
      ? raw['sessionToken']
      : undefined;
  const seed =
    typeof raw['seed'] === 'number' && Number.isInteger(raw['seed'])
      ? raw['seed'] >>> 0
      : undefined;
  const playerCount =
    typeof raw['playerCount'] === 'number' && Number.isInteger(raw['playerCount'])
      ? raw['playerCount']
      : undefined;
  const spectator =
    typeof raw['spectator'] === 'boolean' ? raw['spectator'] : undefined;
  const displayName =
    typeof raw['displayName'] === 'string'
      ? (sanitizeDisplayName(raw['displayName']) ?? undefined)
      : undefined;
  const waitingRoom =
    typeof raw['waitingRoom'] === 'boolean' ? raw['waitingRoom'] : undefined;

  return {
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(playerCount !== undefined ? { playerCount } : {}),
    ...(spectator !== undefined ? { spectator } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(waitingRoom !== undefined ? { waitingRoom } : {}),
  };
}

export function parseJoinRoomResponse(raw: unknown): JoinRoomResponse<number>;
export function parseJoinRoomResponse<TMatchStatus extends number>(
  raw: unknown,
  isValidMatchStatus: (code: number) => code is TMatchStatus,
): JoinRoomResponse<TMatchStatus>;
export function parseJoinRoomResponse(
  raw: unknown,
  isValidMatchStatus: (code: number) => boolean = isU8MatchStatus,
): JoinRoomResponse<number> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid JoinRoomResponse: expected object');
  }
  const roomId = raw['roomId'];
  const slot = raw['slot'];
  const playerUid = raw['playerUid'];
  const sessionToken = raw['sessionToken'];
  const role = raw['role'];
  const simVersion = raw['simVersion'];
  const seed = raw['seed'];
  const configHex = raw['configHex'];
  const branchId = raw['branchId'];
  const currentTick = raw['currentTick'];
  const paused = raw['paused'];
  const matchStatus = raw['matchStatus'];
  const inLobby = raw['inLobby'];
  const rawUploadCompressions = raw['snapshotUploadCompressions'];
  const rawMaxSnapshotBytes = raw['maxSnapshotBytes'];
  const rawSnapshotUploadChunkBytes = raw['snapshotUploadChunkBytes'];

  if (
    typeof roomId !== 'string' ||
    typeof slot !== 'number' ||
    typeof playerUid !== 'string' ||
    typeof sessionToken !== 'string' ||
    (role !== 'host' && role !== 'guest' && role !== 'spectator') ||
    typeof simVersion !== 'string' ||
    typeof seed !== 'number' ||
    typeof configHex !== 'string' ||
    typeof branchId !== 'number' ||
    typeof currentTick !== 'number' ||
    typeof paused !== 'boolean' ||
    typeof matchStatus !== 'number' ||
    (inLobby !== undefined && typeof inLobby !== 'boolean') ||
    (rawUploadCompressions !== undefined && !Array.isArray(rawUploadCompressions)) ||
    (rawMaxSnapshotBytes !== undefined &&
      (typeof rawMaxSnapshotBytes !== 'number' ||
        !Number.isInteger(rawMaxSnapshotBytes) ||
        rawMaxSnapshotBytes < 1 ||
        rawMaxSnapshotBytes > NET_TUNING.maxChunkedSnapshotBytes)) ||
    (rawSnapshotUploadChunkBytes !== undefined &&
      (typeof rawSnapshotUploadChunkBytes !== 'number' ||
        !Number.isInteger(rawSnapshotUploadChunkBytes) ||
        rawSnapshotUploadChunkBytes < 1024 ||
        rawSnapshotUploadChunkBytes > NET_TUNING.maxSnapshotBytes))
  ) {
    throw new TypeError('Invalid JoinRoomResponse field types');
  }

  let snapshotUploadCompressions: SnapshotCompression[] | undefined;
  if (rawUploadCompressions !== undefined) {
    snapshotUploadCompressions = [];
    for (let i = 0; i < rawUploadCompressions.length; i += 1) {
      const item: unknown = rawUploadCompressions[i];
      if (
        (item === 'none' || item === 'lz4') &&
        !snapshotUploadCompressions.includes(item)
      ) {
        snapshotUploadCompressions.push(item);
      }
    }
  }

  if (!isValidMatchStatus(matchStatus)) {
    throw new RangeError(`Invalid wire matchStatus: ${matchStatus}`);
  }

  return {
    roomId,
    slot,
    playerUid,
    sessionToken,
    role,
    simVersion,
    seed: seed >>> 0,
    configHex,
    branchId: branchId >>> 0,
    currentTick: currentTick >>> 0,
    paused,
    matchStatus,
    ...(inLobby !== undefined ? { inLobby } : {}),
    ...(snapshotUploadCompressions !== undefined
      ? { snapshotUploadCompressions }
      : {}),
    ...(rawMaxSnapshotBytes !== undefined
      ? { maxSnapshotBytes: rawMaxSnapshotBytes }
      : {}),
    ...(rawSnapshotUploadChunkBytes !== undefined
      ? { snapshotUploadChunkBytes: rawSnapshotUploadChunkBytes }
      : {}),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseStateDigestField(
  raw: unknown,
  legacySlotKeys?: readonly [string, string, string, string, string],
): StateDigest | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rawRoot = raw['root'];
  if (!isFiniteNumber(rawRoot)) {
    return null;
  }
  if ('slots' in raw && raw['slots'] !== undefined) {
    const rawSlots = raw['slots'];
    if (!Array.isArray(rawSlots) || rawSlots.length !== 5) {
      return null;
    }
    const s0: unknown = rawSlots[0];
    const s1: unknown = rawSlots[1];
    const s2: unknown = rawSlots[2];
    const s3: unknown = rawSlots[3];
    const s4: unknown = rawSlots[4];
    if (
      !isFiniteNumber(s0) ||
      !isFiniteNumber(s1) ||
      !isFiniteNumber(s2) ||
      !isFiniteNumber(s3) ||
      !isFiniteNumber(s4)
    ) {
      return null;
    }
    return {
      root: rawRoot >>> 0,
      slots: [s0 >>> 0, s1 >>> 0, s2 >>> 0, s3 >>> 0, s4 >>> 0],
    };
  }
  const keys = legacySlotKeys ?? DEFAULT_DIGEST_SLOT_LABELS;
  const k0: unknown = raw[keys[0]];
  const k1: unknown = raw[keys[1]];
  const k2: unknown = raw[keys[2]];
  const k3: unknown = raw[keys[3]];
  const k4: unknown = raw[keys[4]];
  if (
    !isFiniteNumber(k0) ||
    !isFiniteNumber(k1) ||
    !isFiniteNumber(k2) ||
    !isFiniteNumber(k3) ||
    !isFiniteNumber(k4)
  ) {
    return null;
  }
  return {
    root: rawRoot >>> 0,
    slots: [k0 >>> 0, k1 >>> 0, k2 >>> 0, k3 >>> 0, k4 >>> 0],
  };
}

function matchSubsystemLabel<TSlotLabel extends string>(
  raw: unknown,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): DigestSubsystemName<TSlotLabel> | null {
  if (raw === 'root') {
    return 'root';
  }
  if (typeof raw !== 'string') {
    return null;
  }
  for (let i = 0; i < 5; i++) {
    const label = slotLabels[i];
    if (label === raw) {
      return label;
    }
  }
  return null;
}

export function parseRoomBugBundle(
  raw: unknown,
): RoomBugBundle<DefaultDigestSlotLabel>;
export function parseRoomBugBundle<TSlotLabel extends string>(
  raw: unknown,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): RoomBugBundle<TSlotLabel>;
export function parseRoomBugBundle(
  raw: unknown,
  slotLabels: DigestSlotLabelsTuple<string> = DEFAULT_DIGEST_SLOT_LABELS,
): RoomBugBundle<string> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid RoomBugBundle response');
  }
  const roomId = typeof raw['roomId'] === 'string' ? raw['roomId'] : '';
  const simVersion = typeof raw['simVersion'] === 'string' ? raw['simVersion'] : '';
  const seed = typeof raw['seed'] === 'number' ? raw['seed'] >>> 0 : 0;
  const configHex = typeof raw['configHex'] === 'string' ? raw['configHex'] : '';
  const branchId = typeof raw['branchId'] === 'number' ? raw['branchId'] >>> 0 : 0;
  const currentTick =
    typeof raw['currentTick'] === 'number' ? raw['currentTick'] >>> 0 : 0;
  const replayStreamHex =
    typeof raw['replayStreamHex'] === 'string' ? raw['replayStreamHex'] : '';

  let desync: RoomDesyncRecord<string> | null = null;
  const rawDesync = raw['desync'];
  if (isPlainRecord(rawDesync)) {
    const matchedSub = matchSubsystemLabel(rawDesync['subsystem'], slotLabels);
    const parsedA = parseStateDigestField(rawDesync['hashesA'], slotLabels);
    const parsedB = parseStateDigestField(rawDesync['hashesB'], slotLabels);
    if (matchedSub !== null && parsedA !== null && parsedB !== null) {
      desync = {
        branchId:
          typeof rawDesync['branchId'] === 'number'
            ? rawDesync['branchId'] >>> 0
            : 0,
        tick: typeof rawDesync['tick'] === 'number' ? rawDesync['tick'] >>> 0 : 0,
        slotA: typeof rawDesync['slotA'] === 'number' ? rawDesync['slotA'] : 0,
        slotB: typeof rawDesync['slotB'] === 'number' ? rawDesync['slotB'] : 0,
        subsystem: matchedSub,
        hashesA: parsedA,
        hashesB: parsedB,
      };
    }
  }

  const safeSpots: RoomSafeSpotRecord[] = [];
  if (Array.isArray(raw['safeSpots'])) {
    for (let i = 0; i < raw['safeSpots'].length; i++) {
      const item: unknown = raw['safeSpots'][i];
      if (!isPlainRecord(item)) continue;
      if (
        typeof item['id'] === 'number' &&
        typeof item['branchId'] === 'number' &&
        typeof item['tick'] === 'number' &&
        typeof item['reason'] === 'string' &&
        typeof item['createdAt'] === 'number'
      ) {
        safeSpots.push({
          id: item['id'] >>> 0,
          branchId: item['branchId'] >>> 0,
          tick: item['tick'] >>> 0,
          reason: item['reason'],
          createdAt: item['createdAt'],
        });
      }
    }
  }

  return {
    roomId,
    simVersion,
    seed,
    configHex,
    branchId,
    currentTick,
    replayStreamHex,
    desync,
    safeSpots,
  };
}
