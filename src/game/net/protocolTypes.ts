import type { SubsystemHashes } from '../../engine/sim/types.ts';
import type { SwarmCommandPacket } from '../sim/codec.ts';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
} from '../sim/config.ts';
import type { MatchStatus, SwarmCommand, SwarmSimConfig } from '../sim/config.ts';

export const WS_KEEPALIVE_PING = 'pf:ping' as const;
export const WS_KEEPALIVE_PONG = 'pf:pong' as const;
export const WS_SUBPROTOCOL_V1 = 'pylonfall.v1' as const;
export const WS_TOKEN_PROTOCOL_PREFIX = 'token.' as const;
export const CLOSE_REASON_SUPERSEDED = 'Superseded by reconnect' as const;

export const MAX_ROOM_ID_LEN = 32 as const;
export const MAX_DISPLAY_NAME_LEN = 32 as const;
export const MAX_DISPLAY_NAME_BYTES = 128 as const;

export const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/;

export const NET_TUNING = {
  jitterBufferTicks: 2,
  pendingBlueprintTtlTicks: 18,
  heartbeatIntervalTicks: 40,
  snapshotUploadIntervalTicks: 300,
  metaPersistIntervalTicks: 200,
  maxRetainedSnapshots: 6,
  maxSafeSpots: 32,
  maxCommandPacketBytes: 65536,
  maxSnapshotBytes: 4 * 1024 * 1024,
  maxErrorMessageBytes: 256,
  maxSafeSpotReasonBytes: 128,
} as const;

export const WS_C2S_COMMANDS = 0x01 as const;
export const WS_C2S_HEARTBEAT = 0x02 as const;
export const WS_C2S_SNAPSHOT_UPLOAD = 0x03 as const;
export const WS_C2S_PAUSE = 0x04 as const;
export const WS_C2S_REWIND_VOTE = 0x05 as const;
export const WS_C2S_CONTINUE_SANDBOX = 0x06 as const;
export const WS_C2S_REWIND_CANCEL = 0x07 as const;
export const WS_C2S_DISMISS_SAFE_SPOT = 0x08 as const;
export const WS_C2S_HOST_RESET = 0x09 as const;
export const WS_C2S_CURSOR = 0x0a as const;

export const WS_S2C_TICK = 0x11 as const;
export const WS_S2C_WELCOME = 0x12 as const;
export const WS_S2C_PAUSE_STATE = 0x13 as const;
export const WS_S2C_REWIND_PROPOSAL = 0x14 as const;
export const WS_S2C_REMOTE_BRANCH = 0x15 as const;
export const WS_S2C_PEER_ROSTER = 0x16 as const;
export const WS_S2C_SAFE_SPOT = 0x17 as const;
export const WS_S2C_DESYNC_ALERT = 0x18 as const;
export const WS_S2C_ERROR = 0x19 as const;
export const WS_S2C_HASH_CHECK = 0x1a as const;
export const WS_S2C_PLAYER_DIRECTORY = 0x1b as const;
export const WS_S2C_PENDING_COMMANDS = 0x1c as const;
export const WS_S2C_PEER_CURSOR = 0x1d as const;
export const WS_S2C_SAFE_SPOT_DISMISSED = 0x1e as const;
export const WS_S2C_ROOM_RESET = 0x1f as const;

export const WS_ERR_BAD_FRAME = 1 as const;
export const WS_ERR_UNAUTHORIZED = 2 as const;
export const WS_ERR_DISALLOWED_CMD = 3 as const;
export const WS_ERR_INVALID_SNAPSHOT = 4 as const;
export const WS_ERR_INVALID_REWIND = 5 as const;

export type RoomRole = 'host' | 'guest' | 'spectator';
export type RewindProposalReason = 'manual' | 'safe_spot' | 'desync';
export type PeerCursorTool = 'inspect' | 'place' | 'remove';

export type DesyncSubsystemName =
  | 'units'
  | 'buildings'
  | 'economy'
  | 'rng'
  | 'flow'
  | 'root';

const PAUSE_FLAG_FALSE = 0 as const;
const PAUSE_FLAG_TRUE = 1 as const;
const PAUSE_FLAG_OMIT = 2 as const;

const REWIND_REASON_OMIT = 0 as const;
const REWIND_REASON_MANUAL = 1 as const;
const REWIND_REASON_SAFE_SPOT = 2 as const;
const REWIND_REASON_DESYNC = 3 as const;

const ROOM_ID_RE = /^[A-Za-z0-9_-]{3,32}$/;
const EVEN_HEX_RE = /^(?:[0-9a-f]{2})*$/;
const DISCONNECT_SAFE_SPOT_RE = /^disconnect:slot-(\d+)$/;

/** Shared UTF-8 codecs for sibling protocol modules (not re-exported on `protocol.ts`). */
export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface ClientHeartbeatPayload {
  readonly branchId: number;
  readonly tick: number;
  readonly matchStatus: MatchStatus;
  readonly hashes: SubsystemHashes;
}

export interface ClientSnapshotUploadPayload {
  readonly branchId: number;
  readonly tick: number;
  readonly rootHash: number;
  readonly stateBlob: Uint8Array;
}

export interface ClientHostResetPayload {
  readonly presetId: number;
  readonly mapLayoutId: number;
  readonly paused: boolean;
  readonly seed: number;
}

export interface ClientCursorPayload {
  readonly tool: PeerCursorTool;
  readonly buildingId: number;
  readonly tileX: number;
  readonly tileY: number;
}

export type ClientWsFrame =
  | {
      readonly type: 'commands';
      readonly packet: SwarmCommandPacket;
    }
  | ({
      readonly type: 'heartbeat';
    } & ClientHeartbeatPayload)
  | ({
      readonly type: 'snapshotUpload';
    } & ClientSnapshotUploadPayload)
  | {
      readonly type: 'pause';
      readonly branchId: number;
      readonly paused: boolean;
    }
  | {
      readonly type: 'rewindVote';
      readonly branchId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
      readonly reason?: RewindProposalReason;
    }
  | {
      readonly type: 'continueSandbox';
      readonly branchId: number;
    }
  | {
      readonly type: 'rewindCancel';
      readonly branchId: number;
    }
  | {
      readonly type: 'dismissSafeSpot';
      readonly branchId: number;
      readonly safeSpotId: number;
    }
  | ({
      readonly type: 'hostReset';
    } & ClientHostResetPayload)
  | ({
      readonly type: 'cursor';
    } & ClientCursorPayload);

export interface RoomPlayerProfile {
  readonly slot: number;
  readonly role: 'host' | 'guest';
  readonly displayName: string;
  readonly connected: boolean;
}

export interface ServerWelcomePayload {
  readonly slot: number;
  readonly role: RoomRole;
  readonly paused: boolean;
  readonly pausedBySlot?: number;
  readonly matchStatus: MatchStatus;
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly seed: number;
  readonly branchId: number;
  readonly currentTick: number;
  readonly config: SwarmSimConfig;
}

export interface ServerPauseStatePayload {
  readonly paused: boolean;
  readonly matchStatus: MatchStatus;
  readonly actorSlot: number;
  readonly branchId: number;
  readonly currentTick: number;
}

export interface ServerRewindProposalPayload {
  readonly proposerSlot: number;
  readonly votesRequired: number;
  readonly votedMask: number;
  readonly declinedMask?: number;
  readonly pause?: boolean;
  readonly reason?: RewindProposalReason;
  readonly cancelled?: boolean;
  readonly branchId: number;
  readonly targetTick: number;
}

export interface ServerRemoteBranchPayload {
  readonly paused: boolean;
  readonly actorSlot: number;
  readonly branchId: number;
  readonly targetTick: number;
}

export interface ServerPeerRosterPayload {
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly playerCount: number;
  readonly branchId: number;
  readonly currentTick: number;
}

export interface ServerSafeSpotPayload {
  readonly disconnectedSlot: number;
  readonly safeSpotId: number;
  readonly branchId: number;
  readonly tick: number;
}

export interface ServerDesyncAlertPayload {
  readonly slotA: number;
  readonly slotB: number;
  readonly subsystem: DesyncSubsystemName;
  readonly branchId: number;
  readonly tick: number;
  readonly hashA: number;
  readonly hashB: number;
}

export interface ServerPlayerDirectoryPayload {
  readonly branchId: number;
  readonly playerCount: number;
  readonly spectatorCount: number;
  readonly players: readonly RoomPlayerProfile[];
}

export interface ServerPendingCommandsPayload {
  readonly branchId: number;
  readonly tick: number;
  readonly commands: readonly SwarmCommand[];
}

export interface ServerPeerCursorPayload {
  readonly slot: number;
  readonly tool: PeerCursorTool;
  readonly buildingId: number;
  readonly tileX: number;
  readonly tileY: number;
}

export interface ServerSafeSpotDismissedPayload {
  readonly branchId: number;
  readonly safeSpotId: number;
}

export interface ServerRoomResetPayload {
  readonly actorSlot: number;
  readonly paused: boolean;
  readonly seed: number;
  readonly branchId: number;
  readonly config: SwarmSimConfig;
}

export type ServerWsFrame =
  | {
      readonly type: 'tick';
      readonly branchId: number;
      readonly tick: number;
      readonly commands: readonly SwarmCommand[];
    }
  | ({
      readonly type: 'welcome';
    } & ServerWelcomePayload)
  | ({
      readonly type: 'pauseState';
    } & ServerPauseStatePayload)
  | ({
      readonly type: 'rewindProposal';
    } & ServerRewindProposalPayload)
  | ({
      readonly type: 'remoteBranch';
    } & ServerRemoteBranchPayload)
  | ({
      readonly type: 'peerRoster';
    } & ServerPeerRosterPayload)
  | ({
      readonly type: 'safeSpot';
    } & ServerSafeSpotPayload)
  | ({
      readonly type: 'desyncAlert';
    } & ServerDesyncAlertPayload)
  | {
      readonly type: 'error';
      readonly errorCode: number;
      readonly message: string;
    }
  | {
      readonly type: 'hashCheck';
      readonly branchId: number;
      readonly tick: number;
    }
  | ({
      readonly type: 'playerDirectory';
    } & ServerPlayerDirectoryPayload)
  | ({
      readonly type: 'pendingCommands';
    } & ServerPendingCommandsPayload)
  | ({
      readonly type: 'peerCursor';
    } & ServerPeerCursorPayload)
  | ({
      readonly type: 'safeSpotDismissed';
    } & ServerSafeSpotDismissedPayload)
  | ({
      readonly type: 'roomReset';
    } & ServerRoomResetPayload);

export interface RoomSafeSpotRecord {
  readonly id: number;
  readonly branchId: number;
  readonly tick: number;
  readonly reason: string;
  readonly createdAt: number;
}

export interface RoomSnapshotRecord {
  readonly tick: number;
  readonly branchId: number;
  readonly rootHash: number;
  readonly stateBlob: Uint8Array;
}

export interface RoomTickCommandRow {
  readonly tick: number;
  readonly commandsBlob: Uint8Array;
}

export interface RoomCatchupRewindProposal {
  readonly proposerSlot: number;
  readonly votesRequired: number;
  readonly votedMask: number;
  readonly declinedMask: number;
  readonly pause?: boolean;
  readonly reason?: RewindProposalReason;
  readonly branchId: number;
  readonly targetTick: number;
}

export interface RoomCatchupBundle {
  readonly simVersion: string;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly pausedBySlot?: number;
  readonly matchStatus: MatchStatus;
  readonly snapshot: RoomSnapshotRecord | null;
  readonly tickCommands: readonly RoomTickCommandRow[];
  readonly safeSpots: readonly RoomSafeSpotRecord[];
  readonly rewindProposal?: RoomCatchupRewindProposal | null;
  readonly pendingCommands?: readonly SwarmCommand[];
  readonly players?: readonly RoomPlayerProfile[];
  readonly spectatorCount?: number;
}

export interface CatchupTickEntry {
  readonly tick: number;
  readonly commands: readonly SwarmCommand[];
}

export interface JoinRoomRequest {
  readonly sessionToken?: string;
  readonly seed?: number;
  readonly presetId?: number;
  readonly mapLayoutId?: number;
  readonly playerCount?: number;
  readonly allowDebugCommands?: boolean;
  readonly spectator?: boolean;
  readonly displayName?: string;
}

export interface JoinRoomResponse {
  readonly roomId: string;
  readonly slot: number;
  readonly playerUid: string;
  readonly sessionToken: string;
  readonly role: RoomRole;
  readonly simVersion: string;
  readonly seed: number;
  readonly configHex: string;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: MatchStatus;
}

export interface RoomDesyncRecord {
  readonly branchId: number;
  readonly tick: number;
  readonly slotA: number;
  readonly slotB: number;
  readonly subsystem: DesyncSubsystemName;
  readonly hashesA: SubsystemHashes;
  readonly hashesB: SubsystemHashes;
}

export interface RoomBugBundle {
  readonly roomId: string;
  readonly simVersion: string;
  readonly seed: number;
  readonly configHex: string;
  readonly branchId: number;
  readonly currentTick: number;
  readonly replayStreamHex: string;
  readonly desync: RoomDesyncRecord | null;
  readonly safeSpots: readonly RoomSafeSpotRecord[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function countMaskBits(mask: number): number {
  let m = mask >>> 0;
  let count = 0;
  while (m !== 0) {
    count += m & 1;
    m >>>= 1;
  }
  return count;
}

export function hasSlotInMask(mask: number, slot: number): boolean {
  if (!Number.isInteger(slot) || slot < 1 || slot > 32) {
    return false;
  }
  return ((mask >>> 0) & (1 << (slot - 1))) !== 0;
}

export function formatDisconnectSafeSpotReason(slot: number): string {
  return `disconnect:slot-${slot}`;
}

export function parseDisconnectSafeSpotSlot(reason: string): number | null {
  const match = DISCONNECT_SAFE_SPOT_RE.exec(reason);
  if (match === null) {
    return null;
  }
  const slot = Number.parseInt(match[1] ?? '0', 10);
  return Number.isInteger(slot) && slot >= 1 ? slot : null;
}

export function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

export function assertByteRange(
  value: number,
  min: number,
  max: number,
  label: string,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

export function decodeMatchStatusChecked(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_ACTIVE) return MATCH_STATUS_ACTIVE;
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  throw new RangeError(`Invalid wire matchStatus: ${raw}`);
}

export function sanitizeDisplayName(raw: string): string | null {
  let stripped = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      stripped += raw[i] ?? '';
    }
  }
  const cleaned = stripped.trim();
  if (cleaned.length === 0 || cleaned.length > MAX_DISPLAY_NAME_LEN) {
    return null;
  }
  return cleaned;
}

export function formatDefaultPlayerName(slot: number): string {
  return slot >= 1 ? `Player ${slot}` : 'System';
}

export function encodePauseFlagCode(pause: boolean | undefined): number {
  if (pause === undefined) return PAUSE_FLAG_OMIT;
  return pause ? PAUSE_FLAG_TRUE : PAUSE_FLAG_FALSE;
}

export function decodePauseFlagCode(
  pauseCode: number,
  label: string,
): boolean | undefined {
  if (pauseCode === PAUSE_FLAG_OMIT) return undefined;
  if (pauseCode === PAUSE_FLAG_TRUE) return true;
  if (pauseCode === PAUSE_FLAG_FALSE) return false;
  throw new RangeError(`Invalid ${label} pauseCode: ${pauseCode}`);
}

export function encodeRewindReasonCode(
  reason: RewindProposalReason | undefined,
): number {
  if (reason === undefined) return REWIND_REASON_OMIT;
  switch (reason) {
    case 'manual':
      return REWIND_REASON_MANUAL;
    case 'safe_spot':
      return REWIND_REASON_SAFE_SPOT;
    case 'desync':
      return REWIND_REASON_DESYNC;
  }
}

export function decodeRewindReasonCode(
  code: number,
  label = 'rewindReason',
): RewindProposalReason | undefined {
  switch (code) {
    case REWIND_REASON_OMIT:
      return undefined;
    case REWIND_REASON_MANUAL:
      return 'manual';
    case REWIND_REASON_SAFE_SPOT:
      return 'safe_spot';
    case REWIND_REASON_DESYNC:
      return 'desync';
    default:
      throw new RangeError(`Invalid ${label} code: ${code}`);
  }
}

export function encodePlayerDirectoryRecords(
  players: readonly RoomPlayerProfile[],
): { readonly encodedNames: readonly Uint8Array[]; readonly byteLength: number } {
  if (players.length > MAX_PLAYER_COUNT) {
    throw new RangeError(`Too many player directory entries: ${players.length}`);
  }
  const encodedNames: Uint8Array[] = [];
  let byteLength = 0;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (p === undefined) {
      throw new RangeError(`Undefined player profile at index ${i}`);
    }
    assertByteRange(p.slot, 1, MAX_PLAYER_COUNT, 'playerProfile.slot');
    const cleanName = sanitizeDisplayName(p.displayName) ?? formatDefaultPlayerName(p.slot);
    const nameBytes = UTF8_ENCODER.encode(cleanName).subarray(0, MAX_DISPLAY_NAME_BYTES);
    encodedNames.push(nameBytes);
    byteLength += 3 + nameBytes.byteLength;
  }
  return { encodedNames, byteLength };
}

export function writePlayerDirectoryRecords(
  out: Uint8Array,
  startOffset: number,
  players: readonly RoomPlayerProfile[],
  encodedNames: readonly Uint8Array[],
): number {
  let off = startOffset;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (p === undefined) continue;
    const nameBytes = encodedNames[i] ?? new Uint8Array(0);
    out[off] = p.slot & 0xff;
    out[off + 1] = (p.connected ? 1 : 0) | (p.role === 'host' ? 2 : 0);
    out[off + 2] = nameBytes.byteLength & 0xff;
    off += 3;
    out.set(nameBytes, off);
    off += nameBytes.byteLength;
  }
  return off;
}

export function readPlayerDirectoryRecords(
  bytes: Uint8Array,
  startOffset: number,
  count: number,
): { readonly players: RoomPlayerProfile[]; readonly nextOffset: number } {
  if (count > MAX_PLAYER_COUNT) {
    throw new RangeError(`Invalid playerDirectory count: ${count}`);
  }
  const players: RoomPlayerProfile[] = [];
  let off = startOffset;
  for (let i = 0; i < count; i++) {
    if (off + 3 > bytes.byteLength) {
      throw new RangeError('Truncated playerDirectory entry header');
    }
    const slot = bytes[off] ?? 0;
    assertByteRange(slot, 1, MAX_PLAYER_COUNT, 'playerProfile.slot');
    const flags = bytes[off + 1] ?? 0;
    if ((flags & 0xfc) !== 0) {
      throw new RangeError(`Invalid playerDirectory entry flags: ${flags}`);
    }
    const nameLen = bytes[off + 2] ?? 0;
    off += 3;
    if (nameLen > MAX_DISPLAY_NAME_BYTES || off + nameLen > bytes.byteLength) {
      throw new RangeError(`Invalid playerDirectory nameLen: ${nameLen}`);
    }
    const rawName = UTF8_DECODER.decode(bytes.subarray(off, off + nameLen));
    off += nameLen;
    players.push({
      slot,
      role: (flags & 2) !== 0 ? 'host' : 'guest',
      connected: (flags & 1) !== 0,
      displayName: sanitizeDisplayName(rawName) ?? formatDefaultPlayerName(slot),
    });
  }
  return { players, nextOffset: off };
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_RE.test(roomId);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.toLowerCase();
  if (!EVEN_HEX_RE.test(normalized)) {
    throw new RangeError('Invalid hex string');
  }
  const out = new Uint8Array(normalized.length >>> 1);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function isCrossRealmArrayBuffer(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === '[object ArrayBuffer]'
  );
}

export function coerceBinaryPayload(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (isCrossRealmArrayBuffer(value)) {
    return new Uint8Array(value);
  }
  return null;
}

export function toUint8Array(raw: ArrayBuffer | Uint8Array): Uint8Array {
  return coerceBinaryPayload(raw) ?? new Uint8Array(raw);
}

export function buildClientWsProtocols(sessionToken: string): string[] {
  const normalized = sessionToken.toLowerCase();
  if (!HEX_TOKEN_RE.test(normalized)) {
    throw new RangeError('Invalid WebSocket session token format');
  }
  return [WS_SUBPROTOCOL_V1, `${WS_TOKEN_PROTOCOL_PREFIX}${normalized}`];
}

export function extractWsSessionToken(protocolHeader: string | null): string | null {
  if (protocolHeader === null || protocolHeader.length === 0) {
    return null;
  }
  const parts = protocolHeader.split(',');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]?.trim() ?? '';
    if (part.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) {
      const candidate = part.slice(WS_TOKEN_PROTOCOL_PREFIX.length).toLowerCase();
      if (HEX_TOKEN_RE.test(candidate)) {
        return candidate;
      }
      return null;
    }
  }
  return null;
}

export function findFirstDivergingSubsystem(
  a: SubsystemHashes,
  b: SubsystemHashes,
): {
  readonly name: DesyncSubsystemName;
  readonly code: number;
  readonly hashA: number;
  readonly hashB: number;
} | null {
  if ((a.units >>> 0) !== (b.units >>> 0)) {
    return { name: 'units', code: 1, hashA: a.units >>> 0, hashB: b.units >>> 0 };
  }
  if ((a.buildings >>> 0) !== (b.buildings >>> 0)) {
    return {
      name: 'buildings',
      code: 2,
      hashA: a.buildings >>> 0,
      hashB: b.buildings >>> 0,
    };
  }
  if ((a.economy >>> 0) !== (b.economy >>> 0)) {
    return { name: 'economy', code: 3, hashA: a.economy >>> 0, hashB: b.economy >>> 0 };
  }
  if ((a.rng >>> 0) !== (b.rng >>> 0)) {
    return { name: 'rng', code: 4, hashA: a.rng >>> 0, hashB: b.rng >>> 0 };
  }
  if ((a.flow >>> 0) !== (b.flow >>> 0)) {
    return { name: 'flow', code: 5, hashA: a.flow >>> 0, hashB: b.flow >>> 0 };
  }
  if ((a.root >>> 0) !== (b.root >>> 0)) {
    return { name: 'root', code: 6, hashA: a.root >>> 0, hashB: b.root >>> 0 };
  }
  return null;
}
