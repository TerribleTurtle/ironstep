import type { StateDigest } from '../sim/types.ts';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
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

  return {
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(playerCount !== undefined ? { playerCount } : {}),
    ...(spectator !== undefined ? { spectator } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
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
    typeof matchStatus !== 'number'
  ) {
    throw new TypeError('Invalid JoinRoomResponse field types');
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
  };
}

function parseStateDigestField(
  raw: unknown,
  legacySlotKeys?: readonly [string, string, string, string, string],
): StateDigest | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rawSlots = raw['slots'];
  if (Array.isArray(rawSlots) && rawSlots.length === 5) {
    return {
      root: typeof raw['root'] === 'number' ? raw['root'] >>> 0 : 0,
      slots: [
        typeof rawSlots[0] === 'number' ? rawSlots[0] >>> 0 : 0,
        typeof rawSlots[1] === 'number' ? rawSlots[1] >>> 0 : 0,
        typeof rawSlots[2] === 'number' ? rawSlots[2] >>> 0 : 0,
        typeof rawSlots[3] === 'number' ? rawSlots[3] >>> 0 : 0,
        typeof rawSlots[4] === 'number' ? rawSlots[4] >>> 0 : 0,
      ],
    };
  }
  const keys = legacySlotKeys ?? DEFAULT_DIGEST_SLOT_LABELS;
  const readKey = (k: string): number =>
    typeof raw[k] === 'number' ? raw[k] >>> 0 : 0;
  return {
    root: typeof raw['root'] === 'number' ? raw['root'] >>> 0 : 0,
    slots: [
      readKey(keys[0]),
      readKey(keys[1]),
      readKey(keys[2]),
      readKey(keys[3]),
      readKey(keys[4]),
    ],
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

export function parseRoomBugBundle<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  raw: unknown,
  slotLabels?: DigestSlotLabelsTuple<TSlotLabel>,
): RoomBugBundle<TSlotLabel> {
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

  let desync: RoomDesyncRecord<TSlotLabel> | null = null;
  const rawDesync = raw['desync'];
  if (isPlainRecord(rawDesync) && slotLabels !== undefined) {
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
  } else if (isPlainRecord(rawDesync) && rawDesync['subsystem'] === 'root') {
    const parsedA = parseStateDigestField(rawDesync['hashesA']);
    const parsedB = parseStateDigestField(rawDesync['hashesB']);
    if (parsedA !== null && parsedB !== null) {
      desync = {
        branchId:
          typeof rawDesync['branchId'] === 'number'
            ? rawDesync['branchId'] >>> 0
            : 0,
        tick: typeof rawDesync['tick'] === 'number' ? rawDesync['tick'] >>> 0 : 0,
        slotA: typeof rawDesync['slotA'] === 'number' ? rawDesync['slotA'] : 0,
        slotB: typeof rawDesync['slotB'] === 'number' ? rawDesync['slotB'] : 0,
        subsystem: 'root',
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
